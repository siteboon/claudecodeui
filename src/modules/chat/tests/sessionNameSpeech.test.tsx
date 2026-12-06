import assert from 'node:assert/strict';

import { renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';
import { PermissionAttentionProvider } from '@/shared/context/PermissionAttentionContext';
import { setProjectsForSpokenNames } from '@/shared/spokenSessionNames';
import { installFakeSpeechSynthesis } from '@/shared/tests/fakeSpeechSynthesis';
import type { HeardUtterance } from '@/shared/tests/fakeSpeechSynthesis';
import type { NormalizedMessage, ProjectSession, ServerEvent } from '@/shared/types';
import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';
import * as sharedUtils from '@/shared/utils';

// 当前会话由聊天处理器提醒，离屏会话由全局广播提醒；两者保留官方的会话名语音。
let attentionListener: ((event: ServerEvent) => void) | null = null;
vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({
    subscribe: (listener: (event: ServerEvent) => void) => {
      attentionListener = listener;
      return () => { attentionListener = null; };
    },
    sendMessage: vi.fn(),
    connectionStatus: 'connected',
  }),
}));

// Each test starts a minute after the last, so the repeat window of one test never reaches the next.
let clock = Date.UTC(2026, 0, 1);
let heard: HeardUtterance[];

beforeEach(() => {
  localStorage.clear();
  resetUserPreferences();
  window.history.replaceState({}, '', '/session/viewed-session');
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
    streamTimerRef: { current: null },
    accumulatedStreamRef: { current: '' },
    lastSeqRef: { current: new Map() },
    statusCheckSentAtRef: { current: new Map() },
    requestLatestMessages: async () => {},
    sessionStore: {
      appendRealtime: (_sessionId: string, msg: NormalizedMessage) => { stored.push(msg); },
      getMessages: () => stored,
      updateStreaming: () => {},
      finalizeStreaming: () => {},
    } as unknown as SessionStore,
  }), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <PermissionAttentionProvider>{children}</PermissionAttentionProvider>
    ),
  });

  return (fields: Record<string, unknown>) => {
    const event = {
      id: `event-${Math.random()}`,
      provider: 'claude',
      timestamp: '2026-11-30T10:00:00.000Z',
      ...fields,
    } as unknown as ServerEvent;
    listener?.(event);
    attentionListener?.(event);
  };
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

test('names an off-screen approval once across broadcast and request replay', async () => {
  const dispatch = renderHandlers();
  const chime = vi.spyOn(sharedUtils, 'playNotificationSound');
  const request = { sessionId: 'background-session', requestId: 'request-1', toolName: 'Bash' };
  dispatch({ kind: 'permission_attention', ...request });
  dispatch({ kind: 'permission_request', ...request });
  dispatch({ kind: 'permission_attention', ...request });
  assert.deepEqual(await spokenAfterChime(), ['voxkey, Factory']);
  assert.equal(chime.mock.calls.length, 1);
});

test('names the viewed approval once across snapshot, replay and broadcast', async () => {
  const dispatch = renderHandlers();
  const chime = vi.spyOn(sharedUtils, 'playNotificationSound');
  const request = { requestId: 'viewed-request', toolName: 'Bash', input: {} };
  dispatch({ kind: 'chat_subscribed', sessionId: 'viewed-session', isProcessing: true, pendingPermissions: [request] });
  dispatch({ kind: 'permission_request', sessionId: 'viewed-session', ...request });
  dispatch({ kind: 'permission_attention', sessionId: 'viewed-session', ...request });
  assert.deepEqual(await spokenAfterChime(), ['voxkey, Paper']);
  assert.equal(chime.mock.calls.length, 1);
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
