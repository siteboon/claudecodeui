import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { Project, ProjectSession } from '@/shared/types';

/**
 * What picking a session, or starting one, does to the layout. A tool beside
 * the session stays where it is. Tasks and the Browser are not about one
 * session, so where one of them is over the session it gives way; Files and
 * Source Control follow the session's project and stay.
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

const session = (id: string): ProjectSession => ({ id, summary: id, __projectId: 'p' } as ProjectSession);
const project: Project = {
  projectId: 'p', path: '/p', fullPath: '/p', displayName: 'p', isStarred: false,
  sessions: [session('a')], sessionMeta: { hasMore: false, total: 1 },
};

const renderProjectsState = async () => {
  const { useProjectsState } = await import('@/modules/project-workspace/hooks/useProjectsState');
  const rendered = renderHook(() => useProjectsState({
    sessionId: undefined as never,
    navigate: vi.fn() as never,
    subscribe: () => () => undefined,
    isMobile: false,
    isSessionProcessing: () => false,
  }));
  await waitFor(() => assert.equal(rendered.result.current.projects.length, 1));
  return rendered;
};

beforeEach(() => {
  localStorage.clear();
  projectsResponse.mockReset();
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [project] });
});
afterEach(() => { vi.resetModules(); });

test('picking a session leaves a tool that is beside it where it is', async () => {
  const { result } = await renderProjectsState();
  act(() => result.current.workspaceViews.showView('tasks'));

  act(() => result.current.handleSessionSelect(session('a')));

  assert.equal(result.current.workspaceViews.tool, 'tasks');
});

test('picking a session puts expanded Tasks back beside it', async () => {
  const { result } = await renderProjectsState();
  act(() => result.current.workspaceViews.showView('tasks'));
  act(() => result.current.workspaceViews.setPanelExpanded(true));

  act(() => result.current.handleSessionSelect(session('a')));

  assert.equal(result.current.workspaceViews.panelExpanded, false);
  assert.equal(result.current.workspaceViews.tool, 'tasks');
});

test('picking a session closes the Browser where it is over the session, as on a phone', async () => {
  const { result } = await renderProjectsState();
  act(() => result.current.workspaceViews.setToolCoversMain(true));
  act(() => result.current.workspaceViews.showView('browser'));

  act(() => result.current.handleSessionOpenById('a'));

  assert.equal(result.current.workspaceViews.tool, null);
});

test('picking a session leaves Files open even where it is over the session', async () => {
  const { result } = await renderProjectsState();
  act(() => result.current.workspaceViews.setToolCoversMain(true));
  act(() => result.current.workspaceViews.showView('files'));

  act(() => result.current.handleSessionSelect(session('a')));

  assert.equal(result.current.workspaceViews.tool, 'files');
});

test('a new session opens on the chat, from the shell too, and brings it into sight', async () => {
  const { result } = await renderProjectsState();
  act(() => result.current.workspaceViews.showView('shell'));
  act(() => result.current.workspaceViews.showView('git'));
  act(() => result.current.workspaceViews.setPanelExpanded(true));

  act(() => result.current.handleNewSession(project));

  assert.equal(result.current.workspaceViews.mainView, 'chat');
  assert.equal(result.current.workspaceViews.panelExpanded, false);
  assert.equal(result.current.workspaceViews.tool, 'git');
});
