import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { Project, ProjectSession } from '@/shared/types';

/**
 * A session created from the composer is named after its first message, then
 * renamed by the title generator, which broadcasts a `session_upserted`. The
 * sidebar reads that name off `projects`, but the workspace header and the
 * browser tab read `selectedSession` — without syncing the summary here they
 * keep showing the first message until the next full refresh.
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

const SESSION_ID = 'session-1';
const OTHER_SESSION_ID = 'session-2';

const buildProject = (sessions: ProjectSession[]): Project => ({
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'Repo',
  isStarred: false,
  sessions,
  sessionMeta: { hasMore: false, total: sessions.length },
});

type ServerEventListener = (event: Record<string, unknown>) => void;

const listeners = new Set<ServerEventListener>();

const emit = (event: Record<string, unknown>) => {
  for (const listener of listeners) {
    listener(event);
  }
};

const buildUpsert = (sessionId: string, summary: string) => ({
  kind: 'session_upserted',
  sessionId,
  provider: 'claude',
  session: {
    id: sessionId,
    summary,
    messageCount: 1,
    lastActivity: '2026-12-15T00:00:00.000Z',
  },
  project: {
    projectId: 'project-1',
    path: '/repo',
    fullPath: '/repo',
    displayName: 'Repo',
    isStarred: false,
  },
  timestamp: '2026-12-15T00:00:00.000Z',
});

const renderProjectsState = async () => {
  const { useProjectsState } = await import('@/modules/project-workspace/hooks/useProjectsState');

  return renderHook(() =>
    useProjectsState({
      sessionId: SESSION_ID,
      navigate: vi.fn(),
      subscribe: (listener: ServerEventListener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      isMobile: false,
      isSessionProcessing: () => false,
    }),
  );
};

beforeEach(() => {
  localStorage.clear();
  projectsResponse.mockReset();
  listeners.clear();
});

afterEach(() => {
  vi.resetModules();
});

test('an upsert renames the selected session, so the tab title follows the sidebar row', async () => {
  projectsResponse.mockResolvedValue({
    ok: true,
    json: async () => [buildProject([
      { id: SESSION_ID, summary: '1632位微机原理、汇编语言及接口技术教程……', __provider: 'claude' },
      { id: OTHER_SESSION_ID, summary: 'Untouched', __provider: 'claude' },
    ])],
  });
  const { result } = await renderProjectsState();

  await waitFor(() => {
    assert.equal(result.current.projects.length, 1);
  });
  act(() => {
    result.current.handleSessionSelect({
      id: SESSION_ID,
      summary: '1632位微机原理、汇编语言及接口技术教程……',
      __provider: 'claude',
      __projectId: 'project-1',
    });
  });

  await act(async () => {
    emit(buildUpsert(SESSION_ID, '微机原理期末复习'));
  });

  assert.equal(result.current.selectedSession?.summary, '微机原理期末复习');
  assert.equal(result.current.selectedSession?.__provider, 'claude');
  assert.equal(result.current.selectedSession?.__projectId, 'project-1');
  assert.deepEqual(
    result.current.projects[0].sessions?.map((row) => row.summary),
    ['微机原理期末复习', 'Untouched'],
  );
});

test('an upsert for another session never renames the selection', async () => {
  projectsResponse.mockResolvedValue({
    ok: true,
    json: async () => [buildProject([
      { id: SESSION_ID, summary: 'Selected title', __provider: 'claude' },
      { id: OTHER_SESSION_ID, summary: 'First message of the other chat', __provider: 'claude' },
    ])],
  });
  const { result } = await renderProjectsState();

  await waitFor(() => {
    assert.equal(result.current.projects.length, 1);
  });
  act(() => {
    result.current.handleSessionSelect({
      id: SESSION_ID,
      summary: 'Selected title',
      __provider: 'claude',
      __projectId: 'project-1',
    });
  });

  await act(async () => {
    emit(buildUpsert(OTHER_SESSION_ID, 'Other chat renamed'));
  });

  assert.equal(result.current.selectedSession?.summary, 'Selected title');
  assert.deepEqual(
    result.current.projects[0].sessions?.map((row) => row.summary),
    ['Selected title', 'Other chat renamed'],
  );
});

test('a repeated upsert with the same title keeps the selection identity', async () => {
  projectsResponse.mockResolvedValue({
    ok: true,
    json: async () => [buildProject([
      { id: SESSION_ID, summary: 'First message', __provider: 'claude' },
    ])],
  });
  const { result } = await renderProjectsState();

  await waitFor(() => {
    assert.equal(result.current.projects.length, 1);
  });
  act(() => {
    result.current.handleSessionSelect({
      id: SESSION_ID,
      summary: 'First message',
      __provider: 'claude',
      __projectId: 'project-1',
    });
  });

  await act(async () => {
    emit(buildUpsert(SESSION_ID, 'Model-written title'));
  });
  const selectedAfterRename = result.current.selectedSession;

  // Watch ticks repeat the same summary; returning the same object keeps the
  // chat view from re-binding on every tick.
  await act(async () => {
    emit(buildUpsert(SESSION_ID, 'Model-written title'));
  });

  assert.equal(result.current.selectedSession, selectedAfterRename);
});

test('a title upsert drops consumed search jump markers instead of replaying the scroll', async () => {
  projectsResponse.mockResolvedValue({
    ok: true,
    json: async () => [buildProject([
      { id: SESSION_ID, summary: 'First message', __provider: 'claude' },
    ])],
  });
  const { result } = await renderProjectsState();

  await waitFor(() => {
    assert.equal(result.current.projects.length, 1);
  });
  act(() => {
    result.current.handleSessionSelect({
      id: SESSION_ID,
      summary: 'First message',
      __provider: 'claude',
      __projectId: 'project-1',
      __searchTargetSnippet: 'matched text',
      __searchTargetTimestamp: '2026-12-15T00:00:00.000Z',
    });
  });
  assert.equal(result.current.selectedSession?.__searchTargetSnippet, 'matched text');

  await act(async () => {
    emit(buildUpsert(SESSION_ID, 'Model-written title'));
  });

  assert.equal(result.current.selectedSession?.summary, 'Model-written title');
  assert.equal('__searchTargetSnippet' in (result.current.selectedSession ?? {}), false);
  assert.equal('__searchTargetTimestamp' in (result.current.selectedSession ?? {}), false);
  assert.equal(result.current.selectedSession?.__provider, 'claude');
  assert.equal(result.current.selectedSession?.__projectId, 'project-1');
});
