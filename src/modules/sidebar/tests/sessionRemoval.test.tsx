import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { useState } from 'react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { useSidebarController } from '@/modules/sidebar/hooks/useSidebarController';
import { SessionRemovalDialog } from '@/modules/sidebar/modals/SessionRemovalDialog';
import type * as ApiModule from '@/shared/api';
import type { SessionRemovalPreview } from '@/shared/types';

const { deleteSession, sessionRemovalPreview, getArchivedSessions, recentConversations } = vi.hoisted(() => ({
  deleteSession: vi.fn(),
  sessionRemovalPreview: vi.fn(),
  getArchivedSessions: vi.fn(),
  recentConversations: vi.fn(),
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
      recentConversations,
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
  recentConversations.mockImplementation(async () => json({ conversations: [], total: 0, hasMore: false }));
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
  assert.deepEqual(deleteSession.mock.calls, [['parent', false, { expectedScope: 'branch-scope', includeDescendants: true }]]);
  assert.deepEqual(onSessionDelete.mock.calls, [['parent', 'project'], ['child', undefined], ['grandchild', undefined]]);
  assert.equal(result.current.pendingDeletion, null);
});

test('a single-session archive stays one click', async () => {
  sessionRemovalPreview.mockImplementation(async () => json({ ...preview, sessionCount: 1 }));
  deleteSession.mockImplementation(async () => json({ sessionIds: ['parent'], activeSessionIds: ['parent'], projectId: 'project' }));
  const { result } = renderHook(() => useSidebarController(args));
  await act(async () => result.current.archiveSession('parent', 'Parent'));
  assert.deepEqual(deleteSession.mock.calls, [['parent', false, { expectedScope: 'branch-scope', includeDescendants: false }]]);
  assert.equal(result.current.pendingDeletion, null);
});

for (const includeDescendants of [false, true]) {
  test(`a changed scope reopens the preview without resubmitting, includeDescendants=${includeDescendants}`, async () => {
    sessionRemovalPreview
      .mockImplementationOnce(async () => json(preview))
      .mockImplementationOnce(async () => json({ ...preview, sessionCount: 4, scope: 'updated-branch' }));
    deleteSession.mockImplementation(async () => Response.json({
      success: false,
      error: { code: 'SESSION_REMOVAL_SCOPE_CHANGED', message: 'The fork branch changed' },
    }, { status: 409 }));
    const { result } = renderHook(() => useSidebarController(args));
    await act(async () => result.current.showDeleteSessionConfirmation('parent', 'Parent'));
    await act(async () => result.current.confirmSessionRemoval(includeDescendants));

    const removal = result.current.pendingDeletion;
    assert.equal(removal?.kind, 'session');
    assert.equal(removal.preview?.sessionCount, 4);
    assert.deepEqual(deleteSession.mock.calls, [['parent', true, { expectedScope: 'branch-scope', includeDescendants }]]);
  });
}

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


test('bulk cleanup failures reconcile removed IDs instead of selecting deleted rows for retry', async () => {
  const onSessionDelete = vi.fn();
  vi.stubGlobal('alert', vi.fn());
  deleteSession.mockImplementation(async () => Response.json({ success: false, error: {
    code: 'SESSION_REMOVAL_CLEANUP_FAILED', message: 'cleanup pending',
    details: { sessionIds: ['parent'], activeSessionIds: ['parent'], projectId: 'project' },
  } }, { status: 500 }));
  const { result } = renderHook(() => useSidebarController({ ...args, onSessionDelete }));
  act(() => result.current.showDeleteSelectedSessionsConfirmation(['parent']));
  await act(async () => result.current.confirmDeleteSessions(true));
  assert.deepEqual(onSessionDelete.mock.calls, [['parent']]);
  assert.equal(result.current.sessionSelection, null);
  assert.equal(getArchivedSessions.mock.calls.length >= 1, true);
  vi.unstubAllGlobals();
});

for (const dismissal of ['Cancel', 'Escape'] as const) {
  test(`removal dialog restores its opener after ${dismissal} and guards submission`, async () => {
    function Example() {
      // Model real dismissal and submission by keeping the fixture's opener mounted.
      const [status, setStatus] = useState<'closed' | 'ready' | 'submitting'>('closed');
      return (
        <>
          <button type="button" onClick={() => setStatus('ready')}>Open removal</button>
          {status !== 'closed' && <SessionRemovalDialog
            removal={{ kind: 'session', sessionId: 'parent', sessionTitle: 'Parent', hardDelete: true, status, preview }}
            onClose={() => setStatus('closed')} onConfirm={() => setStatus('submitting')} onRetry={noop} t={t}
          />}
        </>
      );
    }
    render(<Example />);
    const opener = screen.getByRole('button', { name: 'Open removal' });
    opener.focus();
    fireEvent.click(opener);
    const cancel = screen.getByRole('button', { name: 'actions.cancel' });
    await waitFor(() => assert.ok(document.activeElement === cancel));
    if (dismissal === 'Cancel') fireEvent.click(cancel);
    else fireEvent.keyDown(cancel, { key: 'Escape' });
    assert.equal(screen.queryByRole('alertdialog'), null);
    assert.ok(document.activeElement === opener);

    fireEvent.click(opener);
    fireEvent.click(screen.getByRole('button', { name: 'deleteConfirmation.deleteThisSession' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    const submittingCancel = screen.getByRole<HTMLButtonElement>('button', { name: 'actions.cancel' });
    assert.equal(submittingCancel.disabled, true);
    assert.ok(screen.getByRole('alertdialog'));
  });
}

for (const code of ['SESSION_REMOVAL_SCOPE_CHANGED', 'SESSION_HISTORY_IN_USE']) {
  test(`automatic leaf archive shows the updated preview after ${code}`, async () => {
    sessionRemovalPreview.mockResolvedValueOnce(json({ ...preview, sessionCount: 1 }))
      .mockResolvedValueOnce(json({ ...preview, singleBlockers: [{ sessionId: 'retained', title: 'Retained' }] }));
    deleteSession.mockResolvedValue(Response.json({ success: false, error: { code, message: 'Recheck' } }, { status: 409 }));
    const { result } = renderHook(() => useSidebarController(args));
    await act(async () => result.current.archiveSession('parent', 'Parent'));
    assert.equal(deleteSession.mock.calls.length, 1);
    assert.equal(sessionRemovalPreview.mock.calls.length, 2);
    assert.equal(result.current.pendingDeletion?.kind, 'session');
    assert.equal(result.current.pendingDeletion?.status, 'ready');
    assert.equal(result.current.pendingDeletion?.preview?.singleBlockers[0].sessionId, 'retained');
  });
}


test('removal reconciles recents from the server and rejects an older page response', async () => {
  let release!: (response: Response) => void;
  recentConversations.mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve; }))
    .mockResolvedValue(json({ conversations: [], total: 40, hasMore: true }));
  const { result } = renderHook(() => useSidebarController(args));
  act(() => result.current.reloadRecentConversations());
  await act(async () => result.current.archiveSession('parent', 'Parent'));
  await act(async () => result.current.confirmSessionRemoval(true));
  assert.equal(recentConversations.mock.calls.length, 2);
  assert.equal(result.current.recentConversationsTotal, 40);
  await act(async () => release(json({ conversations: [{ sessionId: 'parent' }], total: 41, hasMore: true })));
  assert.equal(result.current.recentConversationsTotal, 40);
  assert.deepEqual(result.current.recentConversations, []);
  assert.equal(result.current.isRecentConversationsLoading, false);
  assert.equal(result.current.isLoadingMoreRecentConversations, false);
});
