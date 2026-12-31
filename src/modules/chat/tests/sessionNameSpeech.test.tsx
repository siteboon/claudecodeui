import assert from 'node:assert/strict';

import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';
import { setProjectsForSpokenNames } from '@/shared/spokenSessionNames';
import { installFakeSpeechSynthesis } from '@/shared/tests/fakeSpeechSynthesis';
import type { HeardUtterance } from '@/shared/tests/fakeSpeechSynthesis';
import type { NormalizedMessage, ProjectSession, ServerEvent } from '@/shared/types';
import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';

/**
 * Run events reach this handler for every session, also for sessions the user
 * is not viewing, and each one plays the same chime. The handler hands the
 * event's own session id to the notification, so the spoken name says which
 * session it was, and it never guesses one.
 */

// Each test starts a minute after the last, so the repeat window of one test never reaches the next.
let clock = Date.UTC(2026, 0, 1);
let heard: HeardUtterance[];

beforeEach(() => {
  localStorage.clear();
  resetUserPreferences();
  // Written before the fake clock starts, so the store's delayed server write stays on the real clock.
  writeUserPreference('uiPreferences', { speakSessionNames: true });
  setProjectsForSpokenNames([{
    projectId: 'voxkey',
    displayName: 'voxkey',
    fullPath: '/repo/voxkey',
    sessions: [{ id: 'background-session', summary: 'Factory' }, { id: 'viewed-session', summary: 'Paper' }],
  }]);
  vi.useFakeTimers();
  vi.setSystemTime((clock += 60_000));
  heard = installFakeSpeechSynthesis();
});

afterEach(() => {
  setProjectsForSpokenNames([]);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetUserPreferences();
});

const renderHandlers = () => {
  let listener: ((event: ServerEvent) => void) | null = null;
  const stored: NormalizedMessage[] = [];

  renderHook(() => useChatRealtimeHandlers({
    isActive: true,
    subscribe: (fn) => {
      listener = fn;
      return () => { listener = null; };
    },
    provider: 'claude',
    selectedSession: { id: 'viewed-session' } as ProjectSession,
    currentSessionId: 'viewed-session',
    setTokenBudget: () => {},
    pendingPermissionRequests: [],
    setPendingPermissionRequests: () => {},
    streamTimersRef: { current: new Map() },
    accumulatedStreamsRef: { current: new Map() },
    lastSeqRef: { current: new Map() },
    statusCheckSentAtRef: { current: new Map() },
    requestLatestMessages: async () => {},
    sessionStore: {
      appendRealtime: (_sessionId: string, msg: NormalizedMessage) => { stored.push(msg); },
      getMessages: () => stored,
      updateStreaming: () => {},
      finalizeStreaming: () => {},
      finishHistoryEdit: () => false,
    } as unknown as SessionStore,
  }));

  return (fields: Record<string, unknown>) => listener?.({
    id: `event-${Math.random()}`,
    provider: 'claude',
    timestamp: '2026-11-30T10:00:00.000Z',
    ...fields,
  } as unknown as ServerEvent);
};

// The chime is awaited before the name is scheduled, so pending promises have to run as well.
const spokenAfterChime = async (): Promise<string[]> => {
  await vi.advanceTimersByTimeAsync(400);
  return heard.map((utterance) => utterance.text);
};

test('names a session the user is not viewing when its run ends', async () => {
  const dispatch = renderHandlers();

  dispatch({ kind: 'complete', sessionId: 'background-session', success: true });

  assert.deepEqual(await spokenAfterChime(), ['voxkey, Factory']);
});

test('stays silent for failed and cancelled runs, like the chime', async () => {
  const dispatch = renderHandlers();

  dispatch({ kind: 'complete', sessionId: 'background-session', success: false });
  dispatch({ kind: 'complete', sessionId: 'background-session', aborted: true });

  assert.deepEqual(await spokenAfterChime(), []);
});

test('names the session that waits for a tool approval', async () => {
  const dispatch = renderHandlers();

  dispatch({ kind: 'permission_request', sessionId: 'background-session', requestId: 'request-1', toolName: 'Bash' });

  assert.deepEqual(await spokenAfterChime(), ['voxkey, Factory']);
});

test('stays silent for a plan exit, which plays no chime either', async () => {
  const dispatch = renderHandlers();

  dispatch({ kind: 'permission_request', sessionId: 'background-session', requestId: 'request-2', toolName: 'ExitPlanMode' });

  assert.deepEqual(await spokenAfterChime(), []);
});

test('never names the viewed session for an event that carries no session id', async () => {
  const dispatch = renderHandlers();

  dispatch({ kind: 'complete', success: true });

  assert.deepEqual(await spokenAfterChime(), []);
});
