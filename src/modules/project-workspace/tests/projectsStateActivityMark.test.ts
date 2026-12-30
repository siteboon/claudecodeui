import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { Project, ServerEvent } from '@/shared/types';

/**
 * When a session is marked as having new activity (the amber dot of its
 * sidebar row).
 *
 * A run reaches this page twice: as it happens, event by event over the
 * socket, and a few seconds after it ended, when the server's watcher has read
 * the transcript the run wrote and announces the session with
 * `session_upserted`. That second arrival used to mark every session that was
 * not in view, so a reply the user had just read lit up its row as soon as
 * they opened another session.
 *
 * `session_upserted` is also the only word this page gets of a run it is not
 * subscribed to: one started on another device, a scheduled message, the
 * agent's CLI in a terminal. Those must still mark the session.
 */

const SESSION_A = 'session-a';
const SESSION_B = 'session-b';
const OTHER_SESSION = 'session-other';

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
  sessions: [
    { id: SESSION_A, summary: 'session A' },
    { id: SESSION_B, summary: 'session B' },
    { id: OTHER_SESSION, summary: 'another session' },
  ],
  sessionMeta: { hasMore: false, total: 3 },
};

const listeners = new Set<(event: ServerEvent) => void>();
/** The sessions the chat reports a run in progress for. */
const processingSessionIds = new Set<string>();

const emit = (event: ServerEvent) => {
  act(() => {
    for (const listener of listeners) {
      listener(event);
    }
  });
};

/** A moment of the test's day, as the server writes it. */
const at = (time: string) => `2026-12-30T${time}Z`;

let lastSeq = 0;

/**
 * One event of a run's stream, as the server sends it to the pages subscribed
 * to the run. The server numbers the events of a run, which is what tells
 * them from its other events about a session.
 */
const emitRunEvent = (sessionId: string, kind: string, time: string) => {
  lastSeq += 1;
  emit({ kind, sessionId, seq: lastSeq, timestamp: at(time) });
};

/**
 * The server's announcement of a session. `transcriptTime` is how far the
 * conversation has got on disk, `sentTime` when the announcement leaves the
 * server, which is seconds later for a transcript the watcher had to find.
 */
const emitSessionUpserted = (sessionId: string, transcriptTime: string | undefined, sentTime: string) => {
  emit({
    kind: 'session_upserted',
    sessionId,
    providerSessionId: `provider-${sessionId}`,
    provider: 'claude',
    session: { id: sessionId, summary: sessionId, messageCount: 0, lastActivity: transcriptTime && at(transcriptTime) },
    project: { projectId: 'project-1', path: '/repo', fullPath: '/repo', displayName: 'repo', isStarred: false },
    timestamp: at(sentTime),
  });
};

const renderProjectsState = async (viewedSessionId: string) => {
  const { useProjectsState } = await import(
    '@/modules/project-workspace/hooks/useProjectsState'
  );

  const rendered = renderHook(
    ({ sessionId }: { sessionId: string }) =>
      useProjectsState({
        sessionId,
        navigate: vi.fn(),
        subscribe: (listener: (event: ServerEvent) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        isMobile: false,
        isSessionProcessing: (sessionId) => Boolean(sessionId && processingSessionIds.has(sessionId)),
      }),
    { initialProps: { sessionId: viewedSessionId } },
  );

  /** Opens a session the way the route does, and waits until it is the one in view. */
  const view = async (sessionId: string) => {
    rendered.rerender({ sessionId });
    await waitFor(() => assert.equal(rendered.result.current.selectedSession?.id, sessionId));
  };
  await view(viewedSessionId);

  const isMarked = (sessionId: string) =>
    rendered.result.current.sidebarSharedProps.attentionSessionIds.has(sessionId);

  return { ...rendered, view, isMarked };
};

beforeEach(() => {
  localStorage.clear();
  projectsResponse.mockReset();
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [project] });
  listeners.clear();
  processingSessionIds.clear();
  lastSeq = 0;
});

afterEach(() => {
  vi.resetModules();
});

test('the transcript of a reply read in view does not mark its session once the user has left it', async () => {
  const { view, isMarked } = await renderProjectsState(SESSION_A);

  emitRunEvent(SESSION_A, 'text', '10:00:04.700');
  emitRunEvent(SESSION_A, 'complete', '10:00:04.728');
  await view(OTHER_SESSION);
  assert.equal(isMarked(SESSION_A), false);

  // The watcher found the transcript three seconds after the run ended. It
  // ends where the reply did.
  emitSessionUpserted(SESSION_A, '10:00:04.700', '10:00:07.889');
  assert.equal(isMarked(SESSION_A), false);
});

test('the transcript of a run does not bring back the mark the user cleared by opening the session', async () => {
  const { view, isMarked } = await renderProjectsState(OTHER_SESSION);

  emitRunEvent(SESSION_A, 'text', '10:00:04.700');
  emitRunEvent(SESSION_A, 'complete', '10:00:04.728');
  assert.equal(isMarked(SESSION_A), true, 'a run that ends out of view marks its session');

  await view(SESSION_A);
  assert.equal(isMarked(SESSION_A), false, 'opening the session clears the mark');
  await view(OTHER_SESSION);

  emitSessionUpserted(SESSION_A, '10:00:04.700', '10:00:07.889');
  assert.equal(isMarked(SESSION_A), false);
});

test('a run that ends out of view keeps its mark when its transcript is announced', async () => {
  const { isMarked } = await renderProjectsState(OTHER_SESSION);

  emitRunEvent(SESSION_A, 'text', '10:00:04.700');
  assert.equal(isMarked(SESSION_A), true, 'output out of view marks the session before the run ends');
  emitRunEvent(SESSION_A, 'complete', '10:00:04.728');
  emitSessionUpserted(SESSION_A, '10:00:04.700', '10:00:07.889');

  assert.equal(isMarked(SESSION_A), true);
});

test('two sessions that finish close together stay unmarked while their transcripts are announced', async () => {
  const { view, isMarked } = await renderProjectsState(SESSION_A);

  emitRunEvent(SESSION_A, 'text', '10:00:04.700');
  emitRunEvent(SESSION_A, 'complete', '10:00:04.728');
  await view(SESSION_B);
  emitRunEvent(SESSION_B, 'text', '10:00:07.700');
  emitRunEvent(SESSION_B, 'complete', '10:00:07.736');

  // A's transcript is announced while B is in view, and B's after the user went back to A.
  emitSessionUpserted(SESSION_A, '10:00:04.700', '10:00:07.889');
  assert.equal(isMarked(SESSION_A), false);
  await view(SESSION_A);
  emitSessionUpserted(SESSION_B, '10:00:07.700', '10:00:13.904');
  assert.equal(isMarked(SESSION_B), false);

  await view(OTHER_SESSION);
  assert.equal(isMarked(SESSION_A), false);
  assert.equal(isMarked(SESSION_B), false);
});

test('a session left while its run is going is marked by the output that follows, not by the transcript of what was read', async () => {
  const { view, isMarked } = await renderProjectsState(SESSION_A);
  processingSessionIds.add(SESSION_A);

  emitRunEvent(SESSION_A, 'text', '10:00:04.700');
  await view(OTHER_SESSION);
  emitSessionUpserted(SESSION_A, '10:00:04.700', '10:00:06.200');
  assert.equal(isMarked(SESSION_A), false, 'the transcript holds only what the user read');

  emitRunEvent(SESSION_A, 'text', '10:00:09.100');
  assert.equal(isMarked(SESSION_A), true);
});

test("the agent's CLI writing to a transcript after the run marks the session", async () => {
  const { view, isMarked } = await renderProjectsState(SESSION_A);

  emitRunEvent(SESSION_A, 'text', '10:00:04.700');
  emitRunEvent(SESSION_A, 'complete', '10:00:04.728');
  await view(OTHER_SESSION);
  emitSessionUpserted(SESSION_A, '10:00:04.700', '10:00:07.889');
  assert.equal(isMarked(SESSION_A), false);

  // A turn typed into the CLI in a terminal. The watcher is the only one to notice.
  emitSessionUpserted(SESSION_A, '10:02:30.000', '10:02:36.100');
  assert.equal(isMarked(SESSION_A), true);
});

test('an event that is no part of a run does not stand for the transcript written before it', async () => {
  const { view, isMarked } = await renderProjectsState(SESSION_A);

  emitRunEvent(SESSION_A, 'complete', '10:00:04.728');
  // A turn is typed into the CLI in a terminal at 10:02:30. Before the watcher
  // has found it, the user dismisses a side question in the session and leaves.
  emit({ kind: 'side_question', sessionId: SESSION_A, sideQuestionId: 'question-1', phase: 'dismissed', timestamp: at('10:02:33.000') });
  await view(OTHER_SESSION);
  assert.equal(isMarked(SESSION_A), false);

  emitSessionUpserted(SESSION_A, '10:02:30.000', '10:02:36.100');
  assert.equal(isMarked(SESSION_A), true);
});

test('a run this page was sent nothing of marks its session: one started on another device, or a scheduled message', async () => {
  const { view, isMarked } = await renderProjectsState(OTHER_SESSION);

  emitSessionUpserted(SESSION_A, '10:00:04.700', '10:00:07.889');
  assert.equal(isMarked(SESSION_A), true);

  // And again for the next one, after the user has looked.
  await view(SESSION_A);
  await view(OTHER_SESSION);
  assert.equal(isMarked(SESSION_A), false);
  emitSessionUpserted(SESSION_A, '10:05:00.000', '10:05:06.000');
  assert.equal(isMarked(SESSION_A), true);
});

test('a transcript announced again with nothing new in it does not mark the session again', async () => {
  const { view, isMarked } = await renderProjectsState(OTHER_SESSION);

  emitSessionUpserted(SESSION_A, '10:00:04.700', '10:00:07.889');
  assert.equal(isMarked(SESSION_A), true);
  await view(SESSION_A);
  await view(OTHER_SESSION);

  // A CLI that keeps the session open appends rows that are no part of the
  // conversation, and each of them makes the watcher announce the session.
  emitSessionUpserted(SESSION_A, '10:00:04.700', '10:03:00.000');
  assert.equal(isMarked(SESSION_A), false);
});

test('a session in view is read again from its transcript, and is not marked', async () => {
  const { result, isMarked } = await renderProjectsState(SESSION_A);
  const reloadsBefore = result.current.externalMessageUpdate;

  emitSessionUpserted(SESSION_A, '10:00:04.700', '10:00:07.889');

  assert.equal(result.current.externalMessageUpdate, reloadsBefore + 1);
  assert.equal(isMarked(SESSION_A), false);
});

test('a session in view with a run going is neither read again nor marked', async () => {
  const { result, isMarked } = await renderProjectsState(SESSION_A);
  processingSessionIds.add(SESSION_A);
  const reloadsBefore = result.current.externalMessageUpdate;

  emitRunEvent(SESSION_A, 'text', '10:00:04.700');
  emitSessionUpserted(SESSION_A, '10:00:04.700', '10:00:06.200');

  assert.equal(result.current.externalMessageUpdate, reloadsBefore);
  assert.equal(isMarked(SESSION_A), false);
});

test('an announcement that does not say how far the transcript has got marks the session', async () => {
  const { view, isMarked } = await renderProjectsState(SESSION_A);

  emitRunEvent(SESSION_A, 'complete', '10:00:04.728');
  await view(OTHER_SESSION);
  emitSessionUpserted(SESSION_A, undefined, '10:00:07.889');

  assert.equal(isMarked(SESSION_A), true);
});
