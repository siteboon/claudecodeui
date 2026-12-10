import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import { useProjectsState } from '@/modules/project-workspace/hooks/useProjectsState';
import type { Project, ProjectSession } from '@/shared/types';

const mocks = vi.hoisted(() => ({ projects: vi.fn(), projectSessions: vi.fn(), rename: vi.fn() }));
vi.mock('@/shared/api', () => ({ api: {
  projects: mocks.projects, projectSessions: mocks.projectSessions, renameSession: mocks.rename,
  projectTaskmaster: () => Promise.resolve({ ok: false }), sessionDetails: () => Promise.resolve({ ok: false }),
} }));

const root: ProjectSession = { id: 'root', summary: 'Original', provider: 'claude', forkedFromSessionId: null };
const middle: ProjectSession = { id: 'middle', summary: 'Middle', provider: 'claude', forkedFromSessionId: 'root' };
const leaf: ProjectSession = { id: 'leaf', summary: 'Leaf', provider: 'claude', forkedFromSessionId: 'middle', forkAncestors: [middle, root] };
const project: Project = { projectId: 'project', displayName: 'Project', path: '/repo', fullPath: '/repo', sessions: [leaf], sessionMeta: { total: 3, hasMore: true } };
const listeners = new Set<(event: never) => void>();
const subscribe = (listener: (event: never) => void) => { listeners.add(listener); return () => listeners.delete(listener); };
const emit = (event: unknown) => listeners.forEach((listener) => listener(event as never));

const start = async () => {
  const hook = renderHook(() => useProjectsState({
    sessionId: undefined, navigate: vi.fn(), subscribe, isMobile: false, isSessionProcessing: () => false,
  }));
  await waitFor(() => assert.equal(hook.result.current.projects.length, 1));
  return hook.result;
};

beforeEach(() => {
  localStorage.clear(); listeners.clear(); vi.clearAllMocks();
  mocks.projects.mockResolvedValue({ ok: true, json: async () => [project] });
  mocks.rename.mockResolvedValue({ ok: true });
});

test('renaming an off-page ancestor updates its visible context without a refetch', async () => {
  const result = await start();
  await act(async () => { assert.equal(await result.current.renameSession('root', 'Renamed source'), true); });
  assert.equal(result.current.projects[0].sessions?.[0].forkAncestors?.find((ancestor) => ancestor.id === 'root')?.summary, 'Renamed source');
  assert.equal(result.current.projects[0].sessions?.length, 1);
  assert.equal(mocks.projects.mock.calls.length, 1);
});

test('removing an ancestor never resurrects it from another fork snapshot or removes independent forks', async () => {
  const result = await start();
  act(() => result.current.handleSessionDelete('middle'));
  assert.deepEqual(result.current.projects[0].sessions?.map((session) => session.id), ['leaf']);
  assert.deepEqual(result.current.projects[0].sessionMeta, { total: 3, hasMore: true });
  assert.equal(result.current.projects[0].sessions?.[0].forkAncestors?.some((ancestor) => ancestor.id === 'middle'), false);
});

test('an upsert for a known ancestor adds its current row without counting it as a new session', async () => {
  const result = await start();
  act(() => emit({
    kind: 'session_upserted', sessionId: 'root', providerSessionId: 'native-root', provider: 'claude',
    session: { ...root, summary: 'Fresh source' },
    project: { projectId: 'project', path: '/repo', fullPath: '/repo', displayName: 'Project', isStarred: false },
  }));
  assert.equal(result.current.projects[0].sessionMeta?.total, 3);
  assert.equal(result.current.projects[0].sessions?.find((session) => session.id === 'root')?.summary, 'Fresh source');
  assert.deepEqual(result.current.projects[0].sessions?.map((session) => session.id), ['root', 'leaf']);
});

test('loading subsequent pages excludes ancestor context from the offset and deduplicates the tree', async () => {
  const result = await start();
  mocks.projectSessions.mockResolvedValueOnce({ ok: true, json: async () => ({
    sessions: [{ ...middle, forkAncestors: [root] }], sessionMeta: { total: 3, hasMore: true },
  }) });
  await act(async () => { await result.current.loadMoreProjectSessions('project'); });
  assert.deepEqual(mocks.projectSessions.mock.calls[0], ['project', { limit: 20, offset: 1 }]);
  assert.deepEqual(result.current.projects[0].sessions?.map((session) => session.id).sort(), ['leaf', 'middle']);
  mocks.projectSessions.mockResolvedValueOnce({ ok: true, json: async () => ({
    sessions: [root], sessionMeta: { total: 3, hasMore: false },
  }) });
  await act(async () => { await result.current.loadMoreProjectSessions('project'); });
  assert.deepEqual(mocks.projectSessions.mock.calls[1], ['project', { limit: 20, offset: 2 }]);
  assert.equal(result.current.projects[0].sessions?.length, 3);
  assert.equal(result.current.projects[0].sessionMeta?.hasMore, false);
});

test('removing an active off-page session updates its owning project total', async () => {
  const result = await start();
  mocks.projects.mockResolvedValue({ ok: true, json: async () => [{ ...project, sessionMeta: { total: 2, hasMore: true } }] });
  await act(async () => result.current.handleSessionDelete('off-page-fork', 'project'));
  assert.deepEqual(result.current.projects[0].sessions?.map((session) => session.id), ['leaf']);
  assert.deepEqual(result.current.projects[0].sessionMeta, { total: 2, hasMore: true });
});


for (const refreshFirst of [false, true]) {
  test(`off-page delete reconciles a server refresh with refreshFirst=${refreshFirst}`, async () => {
    const result = await start();
    const refreshed = { ...project, sessionMeta: { total: 2, hasMore: true } };
    mocks.projects.mockResolvedValue({ ok: true, json: async () => [refreshed] });
    if (refreshFirst) await act(async () => result.current.fetchProjects());
    await act(async () => result.current.handleSessionDelete('off-page-fork', 'project'));
    if (!refreshFirst) await act(async () => result.current.fetchProjects());
    await waitFor(() => assert.equal(result.current.projects[0].sessionMeta?.total, 2));
    assert.equal(result.current.projects[0].sessionMeta?.hasMore, true);
  });
}

test('an off-page deletion preserves an already refreshed count when the next refresh fails', async () => {
  const result = await start();
  mocks.projects.mockResolvedValueOnce({ ok: true, json: async () => [{ ...project, sessionMeta: { total: 2, hasMore: true } }] });
  await act(async () => result.current.fetchProjects());
  mocks.projects.mockResolvedValue({ ok: false });
  await act(async () => result.current.handleSessionDelete('off-page-fork', 'project'));
  assert.deepEqual(result.current.projects[0].sessionMeta, { total: 2, hasMore: true });
  mocks.projectSessions.mockResolvedValueOnce({ ok: true, json: async () => ({
    sessions: [root], sessionMeta: { total: 2, hasMore: false },
  }) });
  await act(async () => result.current.loadMoreProjectSessions('project'));
  assert.equal(mocks.projectSessions.mock.calls.length, 1);
});

test('an ancestor-only match preserves refreshed totals when reconciliation fails', async () => {
  const result = await start();
  mocks.projects.mockResolvedValueOnce({ ok: true, json: async () => [{ ...project, sessionMeta: { total: 2, hasMore: true } }] });
  await act(async () => result.current.fetchProjects());
  mocks.projects.mockResolvedValue({ ok: false });
  await act(async () => result.current.handleSessionDelete('middle', 'project'));
  assert.equal(result.current.projects[0].sessionMeta?.total, 2);
  assert.equal(result.current.projects[0].sessionMeta?.hasMore, true);
  assert.equal(result.current.projects[0].sessions?.[0].forkAncestors?.some((ancestor) => ancestor.id === 'middle'), false);
});


test('removing a stale loaded row preserves the refreshed total if reconciliation fails', async () => {
  const result = await start();
  mocks.projectSessions.mockResolvedValueOnce({ ok: true, json: async () => ({
    sessions: [middle], sessionMeta: { total: 3, hasMore: true },
  }) });
  await act(async () => { await result.current.loadMoreProjectSessions('project'); });
  mocks.projects.mockResolvedValueOnce({ ok: true, json: async () => [{ ...project, sessionMeta: { total: 2, hasMore: true } }] });
  await act(async () => result.current.fetchProjects());
  assert.equal(result.current.projects[0].sessions?.some((session) => session.id === 'middle'), true);
  mocks.projects.mockResolvedValueOnce({ ok: false });
  await act(async () => result.current.handleSessionDelete('middle', 'project'));
  assert.deepEqual(result.current.projects[0].sessions?.map((session) => session.id), ['leaf']);
  assert.deepEqual(result.current.projects[0].sessionMeta, { total: 2, hasMore: true });
});


test('a confirmed removal from a fully loaded first page keeps pagination closed when refresh fails', async () => {
  const complete = { ...project, sessions: [root, middle, leaf], sessionMeta: { total: 3, hasMore: false } };
  mocks.projects.mockResolvedValueOnce({ ok: true, json: async () => [complete] });
  const result = await start();
  mocks.projects.mockResolvedValueOnce({ ok: false });
  await act(async () => result.current.handleSessionDelete('middle', 'project'));
  assert.deepEqual(result.current.projects[0].sessionMeta, { total: 2, hasMore: false });
});


test('removal reverses a local optimistic count when refresh fails', async () => {
  const complete = { ...project, sessions: [root], sessionMeta: { total: 1, hasMore: false } };
  mocks.projects.mockResolvedValueOnce({ ok: true, json: async () => [complete] });
  const result = await start();
  act(() => result.current.registerOptimisticSession({
    sessionId: 'created-locally', provider: 'claude', project: complete, summary: 'New session',
  }));
  assert.equal(result.current.projects[0].sessionMeta?.total, 2);
  mocks.projects.mockResolvedValueOnce({ ok: false });
  await act(async () => result.current.handleSessionDelete('created-locally', 'project'));
  assert.deepEqual(result.current.projects[0].sessionMeta, { total: 1, hasMore: false });
});


test('removal reverses a websocket count once when refresh fails', async () => {
  const complete = { ...project, sessions: [root], sessionMeta: { total: 1, hasMore: false } };
  mocks.projects.mockResolvedValueOnce({ ok: true, json: async () => [complete] });
  const result = await start();
  const upsert = {
    kind: 'session_upserted', sessionId: 'new-native', providerSessionId: 'native', provider: 'claude',
    session: { ...root, id: 'new-native' },
    project: { projectId: 'project', path: '/repo', fullPath: '/repo', displayName: 'Project', isStarred: false },
  };
  act(() => { emit(upsert); emit(upsert); });
  assert.deepEqual(result.current.projects[0].sessionMeta, { total: 2, hasMore: false });
  mocks.projects.mockResolvedValue({ ok: false });
  await act(async () => {
    result.current.handleSessionDelete('new-native', 'project');
    result.current.handleSessionDelete('new-native', 'project');
  });
  assert.deepEqual(result.current.projects[0].sessions?.map((session) => session.id), ['root']);
  assert.deepEqual(result.current.projects[0].sessionMeta, { total: 1, hasMore: false });
});

test('a confirmed removal from an accepted next page reconciles its count', async () => {
  const result = await start();
  mocks.projectSessions.mockResolvedValueOnce({ ok: true, json: async () => ({
    sessions: [middle, root], sessionMeta: { total: 3, hasMore: false },
  }) });
  await act(async () => result.current.loadMoreProjectSessions('project'));
  mocks.projects.mockResolvedValueOnce({ ok: false });
  await act(async () => result.current.handleSessionDelete('middle', 'project'));
  assert.deepEqual(result.current.projects[0].sessionMeta, { total: 2, hasMore: false });
});


for (const refreshSucceeds of [true, false]) {
  test(`pending pagination uses the applied snapshot when the refresh succeeds=${refreshSucceeds}`, async () => {
    const result = await start();
    let resolvePage!: (value: unknown) => void;
    mocks.projectSessions.mockReturnValueOnce(new Promise((resolve) => { resolvePage = resolve; }));
    let page!: Promise<void>;
    act(() => { page = result.current.loadMoreProjectSessions('project'); });
    const fresh = { ...project, sessionMeta: { total: 2, hasMore: true } };
    mocks.projects.mockResolvedValueOnce(refreshSucceeds
      ? { ok: true, json: async () => [fresh] }
      : { ok: false, json: async () => { throw new Error('transient refresh failure'); } });
    await act(async () => result.current.fetchProjects());
    await act(async () => {
      resolvePage({ ok: true, json: async () => ({
        sessions: [middle], sessionMeta: { total: 3, hasMore: true },
      }) });
      await page;
    });
    assert.deepEqual(result.current.projects[0].sessions?.some((session) => session.id === 'middle'), !refreshSucceeds);
    assert.equal(result.current.projects[0].sessionMeta?.total, refreshSucceeds ? 2 : 3);
  });
}
