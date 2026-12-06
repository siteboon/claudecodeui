import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { Project, ServerEvent } from '@/shared/types';
import { getSessionReadPosition } from '@/shared/utils';

/**
 * The server announces every change to a session's scheduled messages
 * (`scheduled_messages_changed`, #1546) to every open tab, including tabs
 * that are showing a different session. That announcement is not new activity
 * in the session it names, so it must not light up that session's sidebar row
 * the way a reply arriving in the background does.
 */

const BACKGROUND_SESSION_ID = 'background-session';

const projectsResponse = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    projects: () => projectsResponse(),
    projectTaskmaster: () => Promise.resolve({ ok: false }),
    sessionDetails: () => Promise.resolve({ ok: false }),
    projectSessions: () => Promise.resolve({ ok: false }),
  },
}));

const project: Project = {
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'repo',
  isStarred: false,
  sessions: [{ id: BACKGROUND_SESSION_ID, summary: 'a background session' }],
  sessionMeta: { hasMore: false, total: 1 },
};

const listeners = new Set<(event: ServerEvent) => void>();

const emit = (event: ServerEvent) => {
  act(() => {
    for (const listener of listeners) {
      listener(event);
    }
  });
};

const renderProjectsState = async () => {
  const { useProjectsState } = await import(
    '@/modules/project-workspace/hooks/useProjectsState'
  );

  return renderHook(() =>
    useProjectsState({
      sessionId: undefined,
      navigate: vi.fn(),
      subscribe: (listener: (event: ServerEvent) => void) => {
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
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [project] });
  listeners.clear();
});

afterEach(() => {
  vi.resetModules();
});

test('a scheduled-message announcement does not mark its session as needing attention', async () => {
  const { result } = await renderProjectsState();
  await waitFor(() => assert.equal(result.current.sidebarSharedProps.isLoading, false));

  emit({ kind: 'scheduled_messages_changed', sessionId: BACKGROUND_SESSION_ID, timestamp: '2026-10-19T17:22:09.000Z' });
  assert.equal(result.current.sidebarSharedProps.attentionSessionIds.has(BACKGROUND_SESSION_ID), false);

  // The same session producing real output still does, so the check above
  // is not passing just because nothing can mark this session.
  emit({ kind: 'text', sessionId: BACKGROUND_SESSION_ID, content: 'DONE' });
  assert.equal(result.current.sidebarSharedProps.attentionSessionIds.has(BACKGROUND_SESSION_ID), true);
});

test('opening an attention row retains the boundary from before its first background update', async () => {
  const before = '2026-10-19T15:00:00.000Z';
  const session = { id: BACKGROUND_SESSION_ID, lastActivity: before };
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [{ ...project, sessions: [session] }] });
  const { result } = await renderProjectsState();
  await waitFor(() => assert.equal(result.current.sidebarSharedProps.isLoading, false));

  const event = { kind: 'session_upserted', sessionId: session.id, provider: 'codex', project,
    session: { ...session, lastActivity: '2026-10-19T16:01:00.000Z' } };
  emit(event);
  emit({ kind: 'text', sessionId: session.id, timestamp: '2026-10-19T16:02:00.000Z' });
  assert.equal(result.current.sidebarSharedProps.attentionSessionIds.has(session.id), true);
  act(() => result.current.handleSessionSelect(session));
  assert.equal(result.current.sidebarSharedProps.attentionSessionIds.has(session.id), false);
  assert.deepEqual(getSessionReadPosition(session.id), { throughTime: Date.parse(before) });
});
