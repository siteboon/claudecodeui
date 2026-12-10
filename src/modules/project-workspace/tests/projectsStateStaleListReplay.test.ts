import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { Project, ProjectSession } from '@/shared/types';

/**
 * A project list (or session page) requested before a `session_upserted` and
 * answered after it must not put back the state the upsert replaced (#1641).
 */

const projectsResponse = vi.fn();
const projectSessionsResponse = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    projects: () => projectsResponse(),
    projectTaskmaster: () => Promise.resolve({ ok: false }),
    sessionDetails: () => Promise.resolve({ ok: false }),
    projectSessions: () => projectSessionsResponse(),
    renameSession: () => Promise.resolve({ ok: true }),
  },
}));

const buildProject = (summary: string, hasMore = false): Project => ({
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'Repo',
  isStarred: false,
  sessions: [{ id: 'session-1', summary, __provider: 'claude' } as ProjectSession],
  sessionMeta: { hasMore, total: hasMore ? 2 : 1 },
});

const respond = (body: unknown) => ({ ok: true, json: async () => body });

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

type ServerEventListener = (event: Record<string, unknown>) => void;
const listeners = new Set<ServerEventListener>();
const emit = (event: Record<string, unknown>) => {
  for (const listener of listeners) listener(event);
};

const renamedUpsert = {
  kind: 'session_upserted',
  sessionId: 'session-1',
  provider: 'claude',
  session: { id: 'session-1', summary: 'Renamed' },
  project: { projectId: 'project-1', path: '/repo', fullPath: '/repo', displayName: 'Repo', isStarred: false },
};

const summaryOf = (projects: Project[]) =>
  projects[0]?.sessions?.find((session) => session.id === 'session-1')?.summary;

const renderLoaded = async (initial: Project) => {
  projectsResponse.mockResolvedValueOnce(respond([initial]));
  const { useProjectsState } = await import('@/modules/project-workspace/hooks/useProjectsState');
  const hook = renderHook(() =>
    useProjectsState({
      sessionId: undefined,
      navigate: vi.fn() as never,
      subscribe: (listener: ServerEventListener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      isMobile: false,
      isSessionProcessing: () => false,
    }),
  );
  await waitFor(() => assert.equal(summaryOf(hook.result.current.projects), 'Original'));
  return hook;
};

beforeEach(() => {
  localStorage.clear();
  projectsResponse.mockReset();
  projectSessionsResponse.mockReset();
  listeners.clear();
});

afterEach(() => {
  vi.resetModules();
});

test('a reconnect re-sync answered after an upsert keeps the upsert', async () => {
  const { result } = await renderLoaded(buildProject('Original'));
  const slow = deferred<unknown>();
  projectsResponse.mockReturnValueOnce(slow.promise);

  act(() => emit({ kind: 'websocket_reconnected' }));
  act(() => emit(renamedUpsert));
  assert.equal(summaryOf(result.current.projects), 'Renamed');

  await act(async () => {
    slow.resolve(respond([buildProject('Original')]));
  });
  assert.equal(summaryOf(result.current.projects), 'Renamed');
});

test('a sidebar refresh answered after an upsert keeps the upsert', async () => {
  const { result } = await renderLoaded(buildProject('Original'));
  const slow = deferred<unknown>();
  projectsResponse.mockReturnValueOnce(slow.promise);

  let refresh!: Promise<void>;
  act(() => {
    refresh = result.current.handleSidebarRefresh();
  });
  act(() => emit(renamedUpsert));

  await act(async () => {
    slow.resolve(respond([buildProject('Original')]));
    await refresh;
  });
  assert.equal(summaryOf(result.current.projects), 'Renamed');
});

test('a session page answered after an upsert keeps the upsert', async () => {
  const { result } = await renderLoaded(buildProject('Original', true));
  const slow = deferred<unknown>();
  projectSessionsResponse.mockReturnValueOnce(slow.promise);

  let loadMore!: Promise<void>;
  act(() => {
    loadMore = result.current.loadMoreProjectSessions('project-1');
  });
  act(() => emit(renamedUpsert));

  await act(async () => {
    slow.resolve(respond({
      sessions: [
        { id: 'session-1', summary: 'Original', __provider: 'claude' },
        { id: 'session-2', summary: 'Older', __provider: 'claude' },
      ],
      sessionMeta: { hasMore: false, total: 2 },
    }));
    await loadMore;
  });
  assert.equal(summaryOf(result.current.projects), 'Renamed');
});

test('a session deleted after its upsert is not put back by the late list', async () => {
  const { result } = await renderLoaded(buildProject('Original'));
  const slow = deferred<unknown>();
  projectsResponse.mockReturnValueOnce(slow.promise);

  act(() => emit({ kind: 'websocket_reconnected' }));
  act(() => emit(renamedUpsert));
  act(() => result.current.handleSessionDelete('session-1'));

  await act(async () => {
    slow.resolve(respond([{ ...buildProject('Original'), sessions: [], sessionMeta: { hasMore: false, total: 0 } }]));
  });
  assert.equal(summaryOf(result.current.projects), undefined);
});

// A fork upserted while a list is out logs its parent's snapshot; a local change to that parent must reach it.
const forkUpsert = {
  kind: 'session_upserted',
  sessionId: 'fork-1',
  provider: 'claude',
  session: {
    id: 'fork-1',
    summary: 'Fork',
    forkedFromSessionId: 'parent-1',
    forkAncestors: [{ id: 'parent-1', summary: 'Parent', __provider: 'claude' }],
  },
  project: { projectId: 'project-1', path: '/repo', fullPath: '/repo', displayName: 'Repo', isStarred: false },
};

const ancestorsOfFork = (projects: Project[]) =>
  projects[0]?.sessions?.find((session) => session.id === 'fork-1')?.forkAncestors;

test('a parent deleted while its fork upsert is logged does not come back with the replay', async () => {
  const { result } = await renderLoaded(buildProject('Original'));
  const slow = deferred<unknown>();
  projectsResponse.mockReturnValueOnce(slow.promise);

  act(() => emit({ kind: 'websocket_reconnected' }));
  act(() => emit(forkUpsert));
  act(() => result.current.handleSessionDelete('parent-1'));

  await act(async () => {
    slow.resolve(respond([buildProject('Original')]));
  });
  assert.deepEqual(ancestorsOfFork(result.current.projects), []);
});

test('a parent renamed while its fork upsert is logged keeps the new title after the replay', async () => {
  const { result } = await renderLoaded(buildProject('Original'));
  const slow = deferred<unknown>();
  projectsResponse.mockReturnValueOnce(slow.promise);

  act(() => emit({ kind: 'websocket_reconnected' }));
  act(() => emit(forkUpsert));
  await act(async () => {
    await result.current.renameSession('parent-1', 'Parent renamed');
  });

  await act(async () => {
    slow.resolve(respond([buildProject('Original')]));
  });
  assert.equal(ancestorsOfFork(result.current.projects)?.[0]?.summary, 'Parent renamed');
});

test('a sidebar refresh answered after an off-page session upsert does not count that session twice', async () => {
  const { result } = await renderLoaded(buildProject('Original', true));
  const slow = deferred<unknown>();
  projectsResponse.mockReturnValueOnce(slow.promise);

  let refresh!: Promise<void>;
  act(() => {
    refresh = result.current.handleSidebarRefresh();
  });
  act(() => emit({ ...renamedUpsert, sessionId: 'session-2', session: { id: 'session-2', summary: 'Off page' } }));

  await act(async () => {
    slow.resolve(respond([buildProject('Original', true)]));
    await refresh;
  });
  const project = result.current.projects[0];
  assert.equal(project?.sessions?.length, 2);
  assert.deepEqual(
    { total: project?.sessionMeta?.total, hasMore: project?.sessionMeta?.hasMore },
    { total: 2, hasMore: false },
  );
});
