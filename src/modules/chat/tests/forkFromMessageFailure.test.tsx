import assert from 'node:assert/strict';

import { act, render } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import type { ChatMessage, Project, ProjectSession } from '@/shared/types';

/**
 * "Fork from here" opens the copy when it works and changes nothing on screen
 * when it does not, so a refused fork has to say so in the transcript (#2040).
 * ChatInterface is rendered with everything around the handler stubbed.
 */

const harness = vi.hoisted(() => ({
  forkSession: vi.fn(),
  addMessage: vi.fn(),
  onFork: undefined as ((message: ChatMessage) => void) | undefined,
}));

vi.mock('@/shared/api', () => ({ api: { forkSession: harness.forkSession } }));
vi.mock('@/modules/chat/composer/useScheduledMessages', () => ({
  useScheduledMessages: () => ({ scheduledMessages: [], schedule: async () => true, cancel: async () => false }),
}));
vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ subscribe: () => () => {} }),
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
  useChatProviderState: () => ({ provider: 'codex', pendingPermissionRequests: [], supportsSessionForking: true }),
}));
vi.mock('@/modules/chat/hooks/useChatSessionState', () => ({
  useChatSessionState: () => ({
    chatMessages: [],
    addMessage: harness.addMessage,
    currentSessionId: 'session-a',
    setCurrentSessionId: () => {},
    requestLatestMessages: async () => {},
  }),
}));
vi.mock('@/modules/chat/hooks/useChatRealtimeHandlers', () => ({ useChatRealtimeHandlers: () => {} }));
vi.mock('@/modules/chat/hooks/useChatComposerState', () => ({
  useChatComposerState: () => ({ input: '', setInput: () => {}, textareaRef: { current: null } }),
}));
vi.mock('@/modules/chat/hooks/useSessionStore', () => ({ useSessionStore: () => ({}) }));
vi.mock('@/modules/chat/transcript/ChatMessagesPane', () => ({
  default: ({ onForkFromMessage }: { onForkFromMessage?: (message: ChatMessage) => void }) => {
    harness.onFork = onForkFromMessage;
    return null;
  },
}));
vi.mock('@/modules/chat/composer/ChatComposer', () => ({ default: () => null }));
vi.mock('@/modules/chat/modals/CommandResultModal', () => ({ default: () => null }));

const { default: ChatInterface } = await import('@/modules/chat/ChatInterface');

const project: Project = { projectId: 'p1', displayName: 'repo', fullPath: '/work/repo', path: '/work/repo' };
const session: ProjectSession = { id: 'session-a', provider: 'codex' };
const forkedFrom = { type: 'user', content: 'try the other way', transcriptAnchorId: 'turn-b' } as ChatMessage;

/** A fetch Response as the fork endpoint answers it. */
const respond = (status: number, body: unknown) => ({
  ok: status < 400,
  status,
  json: async () => body,
}) as Response;

async function forkFromMessage(onNavigateToSession: (sessionId: string) => void = () => {}) {
  render(
    <ChatInterface
      isActive
      selectedProject={project}
      selectedSession={session}
      ws={null}
      sendMessage={() => {}}
      onNavigateToSession={onNavigateToSession}
    />,
  );
  assert.ok(harness.onFork, 'the transcript was not given a fork handler');
  await act(async () => {
    await harness.onFork!(forkedFrom);
  });
}

beforeEach(() => {
  harness.forkSession.mockReset();
  harness.addMessage.mockReset();
  harness.onFork = undefined;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

test('a fork the provider refuses says why in the transcript', async () => {
  harness.forkSession.mockResolvedValue(respond(502, {
    success: false,
    error: { code: 'CODEX_APP_SERVER_ERROR', message: 'turn turn-b is still in progress' },
  }));
  const opened: string[] = [];

  await forkFromMessage((sessionId) => opened.push(sessionId));

  assert.deepEqual(harness.forkSession.mock.calls[0], ['session-a', { upToAnchorId: 'turn-b' }]);
  assert.deepEqual(opened, []);
  assert.equal(harness.addMessage.mock.calls.length, 1);
  const shown = harness.addMessage.mock.calls[0][0] as ChatMessage;
  assert.equal(shown.type, 'error');
  assert.equal(shown.content, 'Could not fork from this message: turn turn-b is still in progress');
});

test('a fork request that never gets an answer is reported too', async () => {
  harness.forkSession.mockRejectedValue(new Error('Failed to fetch'));

  await forkFromMessage();

  assert.equal(harness.addMessage.mock.calls.length, 1);
  assert.match(String((harness.addMessage.mock.calls[0][0] as ChatMessage).content), /Failed to fetch/);
});

test('a fork that works opens the copy and adds nothing to this transcript', async () => {
  harness.forkSession.mockResolvedValue(respond(200, { success: true, data: { sessionId: 'session-fork' } }));
  const opened: string[] = [];

  await forkFromMessage((sessionId) => opened.push(sessionId));

  assert.deepEqual(opened, ['session-fork']);
  assert.equal(harness.addMessage.mock.calls.length, 0);
});
