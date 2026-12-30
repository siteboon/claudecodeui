import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { Project, ProjectSession } from '@/shared/types';

/**
 * A session that is deleted must not leave its tab behind in the header: a
 * click on that tab would try to open a session that no longer exists. The same
 * holds for every tab of a project that is deleted.
 */

const projectsResponse = vi.fn();
vi.mock('@/shared/api', () => ({
  api: {
    projects: () => projectsResponse(),
    projectTaskmaster: () => Promise.resolve({ ok: false }),
    sessionDetails: () => Promise.resolve({ ok: false }),
    projectSessions: () => Promise.resolve({ ok: false }),
  },
}));

const session = (id: string): ProjectSession => ({ id, summary: id } as ProjectSession);
const project = (id: string, sessions: ProjectSession[]): Project => ({
  projectId: id, path: `/${id}`, fullPath: `/${id}`, displayName: id, isStarred: false,
  sessions, sessionMeta: { hasMore: false, total: sessions.length },
});

const openTabIds = () => (
  JSON.parse(localStorage.getItem('workspace-open-session-tabs') ?? '[]') as { id: string }[]
).map((tab) => tab.id);

const renderProjectsState = async () => {
  const { useProjectsState } = await import('@/modules/project-workspace/hooks/useProjectsState');
  const { openSessionTab } = await import('@/shared/hooks/useOpenSessionTabs');
  const rendered = renderHook(() => useProjectsState({
    sessionId: undefined as never,
    navigate: vi.fn() as never,
    subscribe: () => () => undefined,
    isMobile: false,
    isSessionProcessing: () => false,
  }));
  return { ...rendered, openSessionTab };
};

beforeEach(() => { localStorage.clear(); projectsResponse.mockReset(); });
afterEach(() => { vi.resetModules(); });

test('deleting a session closes its tab and leaves the other tabs open', async () => {
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [project('p', [session('a'), session('b')])] });
  const { result, openSessionTab } = await renderProjectsState();
  await waitFor(() => assert.equal(result.current.projects.length, 1));
  openSessionTab({ id: 'a', title: 'a', projectId: 'p' });
  openSessionTab({ id: 'b', title: 'b', projectId: 'p' });

  act(() => { result.current.sidebarSharedProps.onSessionDelete('a'); });

  assert.deepEqual(openTabIds(), ['b']);
});

test('deleting a project closes the tabs of its sessions and no others', async () => {
  projectsResponse.mockResolvedValue({
    ok: true,
    json: async () => [project('p1', [session('a'), session('b')]), project('p2', [session('c')])],
  });
  const { result, openSessionTab } = await renderProjectsState();
  await waitFor(() => assert.equal(result.current.projects.length, 2));
  openSessionTab({ id: 'a', title: 'a', projectId: 'p1' });
  openSessionTab({ id: 'c', title: 'c', projectId: 'p2' });
  openSessionTab({ id: 'b', title: 'b', projectId: 'p1' });

  act(() => { result.current.sidebarSharedProps.onProjectDelete('p1'); });

  assert.deepEqual(openTabIds(), ['c']);
});

/**
 * A header tab can stand for a session that is not on a loaded page of its project (only each
 * project's first page of sessions is loaded). Opening it must bring its own project into view:
 * the chat sends to the selected project's folder, and Files, Shell and Source Control show it.
 */
test('a session opened by its id alone comes into view together with the project it belongs to', async () => {
  projectsResponse.mockResolvedValue({
    ok: true,
    json: async () => [project('p1', [session('a')]), project('p2', [])],
  });
  const sessionDetails = vi.fn(async (_sessionId: string) => ({
    ok: true,
    json: async () => ({ data: { sessionId: 'old', summary: 'An older session', provider: 'claude', project: { projectId: 'p2' } } }),
  }));
  const { api } = await import('@/shared/api');
  (api as unknown as { sessionDetails: typeof sessionDetails }).sessionDetails = sessionDetails;

  const { useProjectsState } = await import('@/modules/project-workspace/hooks/useProjectsState');
  const navigate = vi.fn();
  // The route's session id is a prop of the hook: the test hands it the id that was navigated to.
  const { result, rerender } = renderHook(({ sessionId }: { sessionId: string | undefined }) => useProjectsState({
    sessionId: sessionId as never,
    navigate: navigate as never,
    subscribe: () => () => undefined,
    isMobile: false,
    isSessionProcessing: () => false,
  }), { initialProps: { sessionId: 'a' as string | undefined } });
  await waitFor(() => assert.equal(result.current.selectedSession?.id, 'a'));
  assert.equal(result.current.selectedProject?.projectId, 'p1');

  act(() => { result.current.handleSessionOpenById('old'); });
  assert.deepEqual(navigate.mock.calls.at(-1), ['/session/old']);
  rerender({ sessionId: 'old' });

  await waitFor(() => assert.equal(result.current.selectedSession?.id, 'old'));
  // The project came from the server's answer about this session, not from what was in view.
  assert.deepEqual(sessionDetails.mock.calls.filter(([id]) => id === 'old'), [['old']]);
  assert.equal(result.current.selectedProject?.projectId, 'p2');
  assert.equal(result.current.selectedSession?.__projectId, 'p2');
});
