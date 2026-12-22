import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { Project, ProjectSession } from '@/shared/types';

const mocks = vi.hoisted(() => ({ projects: vi.fn(), createSession: vi.fn() }));
vi.mock('@/shared/api', () => ({
  api: {
    projects: mocks.projects,
    projectTaskmaster: () => Promise.resolve({ ok: false }),
    sessionDetails: () => Promise.resolve({ ok: false }),
    projectSessions: () => Promise.resolve({ ok: false }),
    providers: {
      createSession: mocks.createSession,
      projectSelection: () => Promise.resolve({ ok: false }),
    },
  },
}));

const session = (id: string): ProjectSession => ({ id, summary: id } as ProjectSession);
const project: Project = {
  projectId: 'p', path: '/p', fullPath: '/p', displayName: 'p', isStarred: false,
  sessions: [session('old')], sessionMeta: { hasMore: false, total: 1 },
};
const created = { ok: true, json: async () => ({ data: { sessionId: 'new', sessionName: 'Untitled Session' } }) };

const renderProjectsState = async (navigate: ReturnType<typeof vi.fn>) => {
  const { useProjectsState } = await import('@/modules/project-workspace/hooks/useProjectsState');
  const hook = renderHook(() => useProjectsState({
    sessionId: undefined as never,
    navigate: navigate as never,
    subscribe: () => () => undefined,
    isMobile: false,
    isSessionProcessing: () => false,
  }));
  await waitFor(() => assert.equal(hook.result.current.projects.length, 1));
  return hook;
};

/** A create request that stays unanswered until the test resolves it. */
const holdCreate = () => {
  let answer!: () => void;
  mocks.createSession.mockReturnValue(new Promise((resolve) => { answer = () => resolve(created); }));
  return () => answer();
};

beforeEach(() => {
  localStorage.clear();
  mocks.projects.mockReset().mockResolvedValue({ ok: true, json: async () => [project] });
  mocks.createSession.mockReset();
});
afterEach(() => { vi.resetModules(); });

test('a second create while one is in flight is ignored', async () => {
  const answer = holdCreate();
  const navigate = vi.fn();
  const { result } = await renderProjectsState(navigate);

  let first!: Promise<void>;
  let second!: Promise<void>;
  act(() => { first = result.current.handleCreateSession(project); second = result.current.handleCreateSession(project); });
  await act(async () => { await waitFor(() => assert.equal(mocks.createSession.mock.calls.length, 1)); answer(); await Promise.all([first, second]); });

  assert.equal(mocks.createSession.mock.calls.length, 1);
  assert.deepEqual(navigate.mock.calls, [['/session/new']]);
});

test('a create that answers after the user picked another session only lists the new one', async () => {
  const answer = holdCreate();
  const navigate = vi.fn();
  const { result } = await renderProjectsState(navigate);

  let pending!: Promise<void>;
  act(() => { pending = result.current.handleCreateSession(project); });
  act(() => { result.current.handleSessionSelect(session('old')); });
  navigate.mockClear();
  await act(async () => { await waitFor(() => assert.equal(mocks.createSession.mock.calls.length, 1)); answer(); await pending; });

  assert.equal(result.current.selectedSession?.id, 'old');
  assert.deepEqual(navigate.mock.calls, []);
  assert.ok(result.current.projects[0].sessions?.some((entry) => entry.id === 'new'));
});
