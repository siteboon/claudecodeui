import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { useSidebarController } from '@/modules/sidebar/hooks/useSidebarController';
import { SessionRemovalDialog } from '@/modules/sidebar/modals/SessionRemovalDialog';
import type * as ApiModule from '@/shared/api';
import type { SessionRemovalPreview } from '@/shared/types';

const { deleteSession, sessionRemovalPreview, getArchivedSessions } = vi.hoisted(() => ({
  deleteSession: vi.fn(),
  sessionRemovalPreview: vi.fn(),
  getArchivedSessions: vi.fn(),
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return {
    ...actual,
    api: {
      ...actual.api,
      deleteSession,
      sessionRemovalPreview,
      getArchivedSessions,
      archivedProjects: async () => json({ projects: [] }),
    },
  };
});

const t = ((key: string, options?: { count?: number }) =>
  options?.count === undefined ? key : `${key} ${options.count}`) as TFunction;
const preview: SessionRemovalPreview = {
  sessionCount: 3, archivedDescendantCount: 0, scope: 'branch-scope', singleBlockers: [], branchBlockers: [],
};
const emptyIds = new Set<string>();
const noop = () => {};
const args = {
  projects: [],
  selectedProject: null,
  selectedSession: null,
  activeSessions: emptyIds,
  backgroundSessionIds: emptyIds,
  isLoading: false,
  isMobile: false,
  t,
  onRefresh: noop,
  onProjectSelect: noop,
  onSessionSelect: noop,
  setCurrentProject: noop,
  setSidebarVisible: noop,
  sidebarVisible: true,
};

function json(data: unknown) {
  return Response.json({ success: true, data });
}

beforeEach(() => {
  localStorage.clear();
  vi.resetAllMocks();
  getArchivedSessions.mockImplementation(async () => json({ sessions: [] }));
  sessionRemovalPreview.mockImplementation(async () => json(preview));
  deleteSession.mockImplementation(async () => json({ sessionIds: ['parent', 'child', 'grandchild'], activeSessionIds: ['parent', 'child', 'grandchild'], projectId: 'project' }));
});

afterEach(cleanup);

test('archive offers a branch scope and removes every returned session from the sidebar', async () => {
  const onSessionDelete = vi.fn();
  const { result } = renderHook(() => useSidebarController({ ...args, onSessionDelete }));
  await act(async () => result.current.archiveSession('parent', 'Parent'));
  assert.equal(result.current.pendingDeletion?.kind, 'session');
  assert.equal(deleteSession.mock.calls.length, 0);
  assert.deepEqual(sessionRemovalPreview.mock.calls[0].slice(0, 2), ['parent', false]);

  await act(async () => result.current.confirmSessionRemoval(true));
  assert.deepEqual(deleteSession.mock.calls, [['parent', false, 'branch-scope']]);
  assert.deepEqual(onSessionDelete.mock.calls, [['parent', 'project'], ['child', 'project'], ['grandchild', 'project']]);
  assert.equal(result.current.pendingDeletion, null);
});

test('a single-session archive stays one click', async () => {
  sessionRemovalPreview.mockImplementation(async () => json({ ...preview, sessionCount: 1 }));
  deleteSession.mockImplementation(async () => json({ sessionIds: ['parent'], activeSessionIds: ['parent'], projectId: 'project' }));
  const { result } = renderHook(() => useSidebarController(args));
  await act(async () => result.current.archiveSession('parent', 'Parent'));
  assert.deepEqual(deleteSession.mock.calls, [['parent', false, undefined]]);
  assert.equal(result.current.pendingDeletion, null);
});

test('a changed scope reopens the updated preview without resubmitting the delete', async () => {
  sessionRemovalPreview
    .mockImplementationOnce(async () => json(preview))
    .mockImplementationOnce(async () => json({ ...preview, sessionCount: 4, scope: 'updated-branch' }));
  deleteSession.mockImplementation(async () => Response.json({
    success: false,
    error: { code: 'SESSION_REMOVAL_SCOPE_CHANGED', message: 'The fork branch changed' },
  }, { status: 409 }));
  const { result } = renderHook(() => useSidebarController(args));
  await act(async () => result.current.showDeleteSessionConfirmation('parent', 'Parent'));
  await act(async () => result.current.confirmSessionRemoval(true));

  const removal = result.current.pendingDeletion;
  assert.equal(removal?.kind, 'session');
  assert.equal(removal.preview?.sessionCount, 4);
  assert.deepEqual(deleteSession.mock.calls, [['parent', true, 'branch-scope']]);
});

test('delete initially focuses Cancel and disables the choice that would break retained Codex history', async () => {
  const onConfirm = vi.fn();
  render(<SessionRemovalDialog
    removal={{
      kind: 'session', sessionId: 'parent', sessionTitle: 'Parent', hardDelete: true, status: 'ready',
      preview: { ...preview, singleBlockers: [{ sessionId: 'child', title: 'Referenced child' }] },
    }}
    onClose={noop} onConfirm={onConfirm} onRetry={noop} t={t}
  />);
  const cancel = screen.getByRole('button', { name: 'actions.cancel' });
  await waitFor(() => assert.ok(document.activeElement === cancel));
  const single = screen.getByRole<HTMLButtonElement>('button', { name: 'deleteConfirmation.deleteThisSession' });
  const branch = screen.getByRole('button', { name: 'deleteConfirmation.deleteBranch 3' });
  assert.deepEqual(screen.getAllByRole('button'), [single, branch, cancel]);
  assert.equal(single.disabled, true);
  fireEvent.click(single);
  assert.equal(onConfirm.mock.calls.length, 0);
  fireEvent.click(branch);
  assert.deepEqual(onConfirm.mock.calls, [[true]]);
});

test('archive initially focuses the single-session action', async () => {
  const onConfirm = vi.fn();
  render(<SessionRemovalDialog
    removal={{ kind: 'session', sessionId: 'parent', sessionTitle: 'Parent', hardDelete: false, status: 'ready', preview }}
    onClose={noop} onConfirm={onConfirm} onRetry={noop} t={t}
  />);
  const single = screen.getByRole('button', { name: 'deleteConfirmation.archiveThisSession' });
  await waitFor(() => assert.ok(document.activeElement === single));
  assert.deepEqual(screen.getAllByRole('button'), [
    single,
    screen.getByRole('button', { name: 'deleteConfirmation.archiveBranch 3' }),
    screen.getByRole('button', { name: 'actions.cancel' }),
  ]);
  fireEvent.click(single);
  assert.deepEqual(onConfirm.mock.calls, [[false]]);
});
