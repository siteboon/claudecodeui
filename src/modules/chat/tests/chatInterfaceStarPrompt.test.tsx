import type { ReactNode } from 'react';
import { act, render } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import type { PendingPermissionRequest, Project, ServerEvent, SessionActivity } from '@/shared/types';

/**
 * The star prompt has its own tests; this covers what only ChatInterface
 * decides: which session it listens to, when it steps aside, and that the
 * transcript scrolls along unless the user is reading further up.
 */

type RowProps = {
  sessionId: string | null;
  isBusy: boolean;
  subscribe: unknown;
  onShown: () => void;
};

const harness = vi.hoisted(() => ({
  row: null as unknown,
  activity: null as unknown,
  isUserScrolledUp: false,
  scrollToBottom: vi.fn(),
  subscribe: (_listener: (event: ServerEvent) => void) => () => {},
}));
const readRow = () => harness.row as RowProps;

vi.mock('@/modules/star-prompt', () => ({
  StarPromptRow: (props: RowProps) => {
    harness.row = props;
    return null;
  },
}));
vi.mock('@/modules/chat/composer/useScheduledMessages', () => ({
  useScheduledMessages: () => ({ scheduledMessages: [], schedule: async () => true, cancel: async () => false }),
}));
vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ subscribe: harness.subscribe }),
}));
vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useProcessingSessions: () => new Map(),
  useSessionProtectionActions: () => ({ getSessionActivity: () => null }),
}));
vi.mock('@/modules/task-master', () => ({
  useTasksSettings: () => ({ tasksEnabled: false, isTaskMasterInstalled: false }),
}));
vi.mock('@/modules/command-palette', () => ({ usePaletteOpsRegister: () => {} }));
vi.mock('@/modules/chat/hooks/useChatProviderState', () => ({
  useChatProviderState: () => ({
    provider: 'claude',
  }),
}));
vi.mock('@/modules/chat/hooks/useChatSessionState', () => ({
  useChatSessionState: () => ({
    chatMessages: [],
    currentSessionId: 'viewed',
    setCurrentSessionId: () => {},
    requestLatestMessages: async () => {},
    sessionActivity: harness.activity,
    isUserScrolledUp: harness.isUserScrolledUp,
    scrollToBottom: harness.scrollToBottom,
  }),
}));
// ChatInterface now receives permissions from the realtime handler and shares them with the transcript.
let setRequests: (requests: PendingPermissionRequest[]) => void;
vi.mock('@/modules/chat/hooks/useChatRealtimeHandlers', () => ({
  useChatRealtimeHandlers: ({ setPendingPermissionRequests }: { setPendingPermissionRequests: typeof setRequests }) => {
    setRequests = setPendingPermissionRequests;
  },
}));
vi.mock('@/modules/chat/hooks/useChatComposerState', () => ({
  useChatComposerState: () => ({ input: '', setInput: () => {}, textareaRef: { current: null } }),
}));
vi.mock('@/modules/chat/hooks/useSessionStore', () => ({ useSessionStore: () => ({}) }));
vi.mock('@/modules/chat/transcript/ChatMessagesPane', () => ({ default: () => null }));
vi.mock('@/modules/chat/composer/ChatComposer', () => ({
  default: ({ notice }: { notice?: ReactNode }) => <>{notice}</>,
}));
vi.mock('@/modules/chat/modals/CommandResultModal', () => ({ default: () => null }));

const { default: ChatInterface } = await import('@/modules/chat/ChatInterface');

const project: Project = { projectId: 'p1', displayName: 'repo', fullPath: '/work/repo', path: '/work/repo' };
const renderChat = () => render(
  <ChatInterface
    isActive
    selectedProject={project}
    selectedSession={{ id: 'viewed', provider: 'claude' }}
    ws={null}
    sendMessage={() => {}}
  />,
);

beforeEach(() => {
  harness.row = null;
  harness.activity = null;
  harness.isUserScrolledUp = false;
  harness.scrollToBottom.mockReset();
});

test('the star prompt listens to the session on screen', () => {
  renderChat();
  expect(readRow().sessionId).toBe('viewed');
  expect(readRow().subscribe).toBe(harness.subscribe);
  expect(readRow().isBusy).toBe(false);
});

test('it steps aside for a working agent and for a permission request', () => {
  harness.activity = {} as SessionActivity;
  renderChat();
  expect(readRow().isBusy).toBe(true);

  harness.activity = null;
  renderChat();
  const request = { requestId: 'r1', toolName: 'Write' };
  act(() => setRequests([{ ...request, sessionId: 'other' }]));
  expect(readRow().isBusy).toBe(false);

  act(() => setRequests([{ ...request, sessionId: 'viewed' }]));
  expect(readRow().isBusy).toBe(true);
});

test('showing it scrolls the transcript along, but not when the user reads further up', () => {
  renderChat();
  readRow().onShown();
  expect(harness.scrollToBottom).toHaveBeenCalledTimes(1);

  harness.isUserScrolledUp = true;
  renderChat();
  readRow().onShown();
  expect(harness.scrollToBottom).toHaveBeenCalledTimes(1);
});
