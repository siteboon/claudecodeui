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
  localStorage.setItem('user-preferences', JSON.stringify({ uiPreferences: { sessionTabs: true } }));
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

test('switching the workspace tab, or going away and back, also counts as moving on', async () => {
  for (const moveAway of [
    (state: () => Awaited<ReturnType<typeof renderProjectsState>>['result']['current']) => {
      act(() => { state().setActiveTab('files'); });
    },
    (state: () => Awaited<ReturnType<typeof renderProjectsState>>['result']['current']) => {
      act(() => { state().handleSessionSelect(session('old')); });
      act(() => { state().handleProjectSelect(project); });
    },
  ]) {
    const answer = holdCreate();
    const navigate = vi.fn();
    const hook = await renderProjectsState(navigate);
    act(() => { hook.result.current.handleProjectSelect(project); });

    let pending!: Promise<void>;
    act(() => { pending = hook.result.current.handleCreateSession(project); });
    moveAway(() => hook.result.current);
    navigate.mockClear();
    await act(async () => { await waitFor(() => assert.equal(mocks.createSession.mock.calls.length, 1)); answer(); await pending; });

    assert.deepEqual(navigate.mock.calls, []);
    hook.unmount();
    mocks.createSession.mockReset();
  }
});

test('a create that never answers releases the lock and shows the blank view', async () => {
  mocks.createSession.mockReturnValue(new Promise(() => undefined));
  const navigate = vi.fn();
  const { result } = await renderProjectsState(navigate);
  vi.useFakeTimers();

  let pending!: Promise<void>;
  act(() => { pending = result.current.handleCreateSession(project); });
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000); await pending; });
  assert.deepEqual(navigate.mock.calls, [['/']]);
  // The request itself is cancelled, not only given up on.
  assert.equal((mocks.createSession.mock.calls[0][1] as { signal: AbortSignal }).signal.aborted, true);

  act(() => { void result.current.handleCreateSession(project); });
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  assert.equal(mocks.createSession.mock.calls.length, 2);
  vi.useRealTimers();
});

test('every deleted session is reported until the tab strip has handled it', async () => {
  const { result } = await renderProjectsState(vi.fn());

  act(() => {
    result.current.sidebarSharedProps.onSessionDelete('a');
    result.current.sidebarSharedProps.onSessionDelete('b');
  });
  assert.deepEqual(result.current.removedSessionIds, ['a', 'b']);

  act(() => { result.current.clearRemovedSessionIds(['a']); });
  assert.deepEqual(result.current.removedSessionIds, ['b']);
});

test('with session tabs off, a new conversation is the blank view and nothing is created yet', async () => {
  localStorage.clear();
  const navigate = vi.fn();
  const { result } = await renderProjectsState(navigate);

  await act(async () => { await result.current.handleCreateSession(project); });

  assert.equal(mocks.createSession.mock.calls.length, 0);
  assert.deepEqual(navigate.mock.calls, [['/']]);
});
