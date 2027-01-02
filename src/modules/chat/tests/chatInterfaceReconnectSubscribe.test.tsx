import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import { test, vi } from 'vitest';

import '@/modules/i18n';
import type { Project, ProjectSession, ServerEvent } from '@/shared/types';

/**
 * On WebSocket reconnect, ChatInterface must send `chat.subscribe` immediately
 * instead of awaiting the REST history fetch first (#1969): otherwise live
 * events emitted while the HTTP request is in flight are missed.
 */

const harness = vi.hoisted(() => ({
  sessionId: 'session-reconnect',
  onWebSocketReconnect: undefined as (() => void) | undefined,
  resolveHistory: undefined as (() => void) | undefined,
  requestLatestMessages: vi.fn(),
}));

vi.mock('@/modules/chat/composer/useScheduledMessages', () => ({
  useScheduledMessages: () => ({
    scheduledMessages: [],
    schedule: async () => true,
    cancel: async () => false,
  }),
}));
vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ subscribe: (_listener: (event: ServerEvent) => void) => () => {} }),
}));
vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useProcessingSessions: () => new Map(),
  useSessionProtectionActions: () => ({
    markSessionProcessing: () => {},
    markSessionIdle: () => {},
    markSessionBackground: () => {},
    getSessionActivity: () => null,
  }),
}));
vi.mock('@/modules/task-master', () => ({
  useTasksSettings: () => ({ tasksEnabled: false, isTaskMasterInstalled: false }),
}));
vi.mock('@/modules/command-palette', () => ({ usePaletteOpsRegister: () => {} }));
vi.mock('@/modules/chat/hooks/useChatProviderState', () => ({
  useChatProviderState: () => ({ provider: 'claude', pendingPermissionRequests: [] }),
}));
vi.mock('@/modules/chat/hooks/useChatSessionState', () => ({
  useChatSessionState: () => ({
    chatMessages: [],
    currentSessionId: harness.sessionId,
    setCurrentSessionId: () => {},
    requestLatestMessages: harness.requestLatestMessages,
  }),
}));
vi.mock('@/modules/chat/hooks/useChatRealtimeHandlers', () => ({
  useChatRealtimeHandlers: (args: { onWebSocketReconnect?: () => void }) => {
    harness.onWebSocketReconnect = args.onWebSocketReconnect;
  },
}));
vi.mock('@/modules/chat/hooks/useChatComposerState', () => ({
  useChatComposerState: () => ({
    input: '',
    setInput: () => {},
    textareaRef: { current: null },
    submitDraftAction: async () => true,
  }),
}));
vi.mock('@/modules/chat/hooks/useSessionStore', () => ({ useSessionStore: () => ({}) }));
vi.mock('@/modules/chat/transcript/ChatMessagesPane', () => ({ default: () => null }));
vi.mock('@/modules/chat/composer/ChatComposer', () => ({ default: () => null }));
vi.mock('@/modules/chat/modals/CommandResultModal', () => ({ default: () => null }));

const { default: ChatInterface } = await import('@/modules/chat/ChatInterface');

const project: Project = { projectId: 'p1', displayName: 'repo', fullPath: '/work/repo', path: '/work/repo' };
const session: ProjectSession = { id: harness.sessionId, provider: 'claude' };

test('WebSocket reconnect sends chat.subscribe before the REST history fetch settles', async () => {
  const sent: Array<Record<string, unknown>> = [];
  let historySettled = false;
  harness.requestLatestMessages.mockImplementation(
    () => new Promise<void>((resolve) => {
      harness.resolveHistory = () => {
        historySettled = true;
        resolve();
      };
    }),
  );

  render(
    <ChatInterface
      isActive
      selectedProject={project}
      selectedSession={session}
      ws={null}
      sendMessage={(payload) => {
        sent.push(payload as Record<string, unknown>);
      }}
    />,
  );

  assert.ok(harness.onWebSocketReconnect, 'ChatInterface must wire onWebSocketReconnect');
  const reconnectPromise = Promise.resolve(harness.onWebSocketReconnect());

  assert.equal(historySettled, false);
  assert.deepEqual(sent, [
    {
      type: 'chat.subscribe',
      sessions: [{ sessionId: harness.sessionId, lastSeq: 0 }],
    },
  ]);
  assert.equal(harness.requestLatestMessages.mock.calls.length, 1);

  harness.resolveHistory?.();
  await reconnectPromise;
});
