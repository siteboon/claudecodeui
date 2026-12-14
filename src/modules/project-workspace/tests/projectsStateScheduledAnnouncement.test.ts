import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { Project, ServerEvent } from '@/shared/types';
import { findFirstUnreadResponse, getSessionReadPosition, markResponsesRead } from '@/shared/utils';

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

test('opening an attention row preserves a previously acknowledged response', async () => {
  const before = '2026-10-19T15:00:00.000Z';
  const session = { id: BACKGROUND_SESSION_ID, lastActivity: before };
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [{ ...project, sessions: [session] }] });
  const { result } = await renderProjectsState();
  await waitFor(() => assert.equal(result.current.sidebarSharedProps.isLoading, false));

  const earlierAnswer = { type: 'assistant', content: 'Read before the update', responseId: 'read-answer',
    responseKind: 'answer', timestamp: before } as const;
  markResponsesRead(session.id, [earlierAnswer], 0);
  const originalPosition = getSessionReadPosition(session.id);
  assert.equal(originalPosition?.responseId, 'read-answer');

  const event = { kind: 'session_upserted', sessionId: session.id, provider: 'codex', project,
    session: { ...session, lastActivity: '2026-10-19T16:01:00.000Z' } };
  emit(event);
  emit({ kind: 'text', sessionId: session.id, timestamp: '2026-10-19T16:02:00.000Z' });
  assert.equal(result.current.sidebarSharedProps.attentionSessionIds.has(session.id), true);
  act(() => result.current.handleSessionSelect(session));
  assert.equal(result.current.sidebarSharedProps.attentionSessionIds.has(session.id), false);
  assert.deepEqual(getSessionReadPosition(session.id), originalPosition);
});

test('a metadata upsert for an unloaded session does not mark its answer read', async () => {
  const { result } = await renderProjectsState();
  await waitFor(() => assert.equal(result.current.sidebarSharedProps.isLoading, false));
  const id = 'outside-the-sidebar-page';
  emit({ kind: 'session_upserted', sessionId: id, provider: 'claude', project,
    session: { id, lastActivity: '2026-10-19T16:01:00.000Z' } });
  assert.equal(result.current.sidebarSharedProps.attentionSessionIds.has(id), true);
  const position = getSessionReadPosition(id);
  assert.ok(position);
  assert.equal(findFirstUnreadResponse([
    { type: 'assistant', content: 'The result', responseKind: 'answer', timestamp: '2026-10-19T16:00:58.000Z' },
  ], position), 0);
});

test.each([0, 7, 8, undefined])('a same-time upsert with count %s keeps ambiguous answers unread', async (count) => {
  const timestamp = '2026-10-19T16:01:00.000Z';
  const session = { id: BACKGROUND_SESSION_ID, lastActivity: timestamp, messageCount: 7 };
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [{ ...project, sessions: [session] }] });
  const { result } = await renderProjectsState();
  await waitFor(() => assert.equal(result.current.sidebarSharedProps.isLoading, false));

  emit({ kind: 'session_upserted', sessionId: session.id, provider: 'claude', project,
    session: { ...session, messageCount: count } });
  const position = getSessionReadPosition(session.id);
  assert.ok(position);
  assert.equal(findFirstUnreadResponse([
    { type: 'assistant', content: 'The result', responseKind: 'answer', timestamp },
  ], position), 0);
});

test('a canonical upsert keeps answers unread when only the provider alias has activity metadata', async () => {
  const before = '2026-10-19T16:00:01.000Z';
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [
    { ...project, sessions: [{ id: 'native', lastActivity: before }] },
  ] });
  const { result } = await renderProjectsState();
  await waitFor(() => assert.equal(result.current.sidebarSharedProps.isLoading, false));
  emit({ kind: 'session_upserted', sessionId: 'canonical', providerSessionId: 'native',
    provider: 'claude', project,
    session: { id: 'canonical', lastActivity: '2026-10-19T16:00:00.000Z' } });
  assert.equal(findFirstUnreadResponse([
    { type: 'assistant', content: 'The answer', responseKind: 'answer', timestamp: '2026-10-19T16:00:00.000Z' },
  ], getSessionReadPosition('canonical')!), 0);
});

test('an unloaded session keeps an answer older than its first frame unread', async () => {
  const { result } = await renderProjectsState();
  await waitFor(() => assert.equal(result.current.sidebarSharedProps.isLoading, false));
  const id = 'unloaded-first-frame';
  emit({ kind: 'text', sessionId: id, timestamp: '2026-10-19T16:00:00.200Z' });
  const position = getSessionReadPosition(id);
  assert.ok(position);
  assert.equal(findFirstUnreadResponse([
    { type: 'assistant', content: 'The result', responseKind: 'answer', timestamp: '2026-10-19T16:00:00.100Z' },
  ], position), 0);
});

test('metadata refreshed ahead of its first activity frame cannot mark the announced answer read', async () => {
  const id = 'metadata-before-first-frame';
  const session = { id, lastActivity: '2026-10-19T16:00:01.000Z' };
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [{ ...project, sessions: [session] }] });
  const { result } = await renderProjectsState();
  await waitFor(() => assert.equal(result.current.sidebarSharedProps.isLoading, false));
  emit({ kind: 'text', sessionId: id, role: 'assistant', timestamp: '2026-10-19T16:00:02.000Z' });
  const position = getSessionReadPosition(id);
  assert.ok(position);
  assert.equal(findFirstUnreadResponse([
    { type: 'assistant', content: 'The answer', responseKind: 'answer', timestamp: '2026-10-19T16:00:00.000Z' },
  ], position), 0);
});

test('a canonical upsert does not mark the viewed provider alias as newly unread', async () => {
  const alias = { id: 'viewed-provider-native' };
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [{ ...project, sessions: [alias] }] });
  const { result } = await renderProjectsState();
  await waitFor(() => assert.equal(result.current.sidebarSharedProps.isLoading, false));
  act(() => result.current.handleSessionSelect(alias));
  emit({ kind: 'session_upserted', sessionId: 'viewed-canonical', providerSessionId: alias.id,
    provider: 'claude', project, session: { id: 'viewed-canonical' } });
  assert.equal(getSessionReadPosition('viewed-canonical'), null);
  assert.equal(result.current.sidebarSharedProps.attentionSessionIds.has('viewed-canonical'), false);
});

test('a viewed provider alias carries its acknowledged response into the canonical visit', async () => {
  const alias = { id: 'viewed-native-with-receipt' };
  const answer = { type: 'assistant', responseKind: 'answer', content: 'Seen', responseId: 'seen-before-rename',
    timestamp: '2026-10-19T16:00:00.000Z' } as const;
  const unread = { ...answer, content: 'New', responseId: 'not-seen-yet', timestamp: '2026-10-19T16:00:02.000Z' };
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [{ ...project, sessions: [alias] }] });
  const { result } = await renderProjectsState();
  await waitFor(() => assert.equal(result.current.sidebarSharedProps.isLoading, false));
  act(() => result.current.handleSessionSelect(alias));
  markResponsesRead(alias.id, [answer], 0);
  emit({ kind: 'session_upserted', sessionId: 'canonical-with-receipt', providerSessionId: alias.id,
    provider: 'claude', project, session: { id: 'canonical-with-receipt' } });
  const carried = getSessionReadPosition('canonical-with-receipt');
  assert.equal(carried?.responseId, answer.responseId);
  assert.equal(findFirstUnreadResponse([answer, unread], carried!), 1);
});

test('copied fork history stays untracked until the fork receives real activity', async () => {
  const { result } = await renderProjectsState();
  await waitFor(() => assert.equal(result.current.sidebarSharedProps.isLoading, false));
  const id = 'new-fork';
  const announce = { kind: 'session_upserted', sessionId: id, provider: 'claude', project,
    session: { id, forkedFromSessionId: BACKGROUND_SESSION_ID, lastActivity: '2026-10-19T16:01:00.000Z' } };
  emit({ ...announce, forkCreated: true });
  assert.equal(result.current.sidebarSharedProps.attentionSessionIds.has(id), false);
  assert.equal(getSessionReadPosition(id), null);
  assert.ok(result.current.sidebarSharedProps.projects.flatMap(p => p.sessions ?? []).some(session => session.id === id));
  emit(announce);
  assert.equal(result.current.sidebarSharedProps.attentionSessionIds.has(id), true);
  assert.equal(getSessionReadPosition(id)?.throughTime, 0);
});

test('fork creation snapshots the last seen response and keeps subsequent reads independent', async () => {
  const { result } = await renderProjectsState();
  await waitFor(() => assert.equal(result.current.sidebarSharedProps.isLoading, false));
  const parent = 'fork-source';
  const history = ['first', 'latest', 'after-fork'].map((content, index) => ({
    type: 'assistant' as const, responseKind: 'answer' as const, content, responseId: content,
    timestamp: new Date(1000 + index).toISOString(),
  }));
  const announce = (id: string) => emit({
    kind: 'session_upserted', sessionId: id, provider: 'codex', project, forkCreated: true,
    session: { id, forkedFromSessionId: parent },
  });

  markResponsesRead(parent, history, 0);
  announce('partial-fork');
  markResponsesRead(parent, history, 1);
  announce('partial-fork');
  announce('caught-up-fork');

  const partial = getSessionReadPosition('partial-fork');
  const caughtUp = getSessionReadPosition('caught-up-fork');
  assert.ok(partial && caughtUp);
  assert.equal(findFirstUnreadResponse(history, partial, true), 1);
  assert.equal(findFirstUnreadResponse(history.slice(0, 2), caughtUp, true), -1);
  emit({ kind: 'text', sessionId: 'caught-up-fork', content: 'after-fork' });
  assert.equal(findFirstUnreadResponse(history, getSessionReadPosition('caught-up-fork')!, true), 2);
  markResponsesRead('caught-up-fork', history, 2);
  assert.equal(getSessionReadPosition(parent)?.responseId, 'latest');
});
