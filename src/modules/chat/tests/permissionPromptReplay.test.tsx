import assert from 'node:assert/strict';

import { fireEvent, render, renderHook } from '@testing-library/react';
import { test, vi } from 'vitest';

import PermissionContext from '@/modules/chat/context/PermissionContext';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import type { ServerEvent, ProjectSession, PendingPermissionRequest } from '@/shared/types';
import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';

/**
 * Answering a permission prompt resolves it over the inbound socket only, but
 * the `permission_request` frame stays in the run's replay buffer. A mid-run
 * page refresh replays the whole buffer, so without a retracting
 * `permission_resolved` frame the already-answered prompt resurrected on every
 * refresh (and lingered forever in a second tab watching the same run).
 */

const renderHandlers = () => {
  let listener: ((event: ServerEvent) => void) | null = null;
  let pending: PendingPermissionRequest[] = [];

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
    setPendingPermissionRequests: (next) => {
      pending = typeof next === 'function' ? next(pending) : next;
    },
    streamTimersRef: { current: new Map() },
    accumulatedStreamsRef: { current: new Map() },
    lastSeqRef: { current: new Map() },
    statusCheckSentAtRef: { current: new Map() },
    requestLatestMessages: async () => {},
    sessionStore: { appendRealtime: () => {}, finishHistoryEdit: () => false } as unknown as SessionStore,
  }));

  const dispatch = (event: ServerEvent) => listener?.(event);
  return { dispatch, getPending: () => pending };
};

const requestEvent = (requestId: string, seq: number): ServerEvent => ({
  kind: 'permission_request',
  requestId,
  toolName: 'AskUserQuestion',
  input: { questions: [] },
  sessionId: 'viewed-session',
  seq,
} as unknown as ServerEvent);

const resolvedEvent = (requestId: string, seq: number): ServerEvent => ({
  kind: 'permission_resolved',
  requestId,
  sessionId: 'viewed-session',
  seq,
} as unknown as ServerEvent);

test('a replayed request followed by its resolution leaves no pending prompt', () => {
  const { dispatch, getPending } = renderHandlers();

  // Reconnect after a mid-run refresh: the ack carries no pending approvals,
  // then the replay re-delivers the answered request and its resolution.
  dispatch({
    kind: 'chat_subscribed',
    sessionId: 'viewed-session',
    isProcessing: true,
    pendingPermissions: [],
  } as unknown as ServerEvent);
  dispatch(requestEvent('req-answered', 1));
  dispatch(resolvedEvent('req-answered', 2));

  assert.deepEqual(getPending(), []);
});

test('an unanswered request stays pending through a resolution for another id', () => {
  const { dispatch, getPending } = renderHandlers();

  dispatch(requestEvent('req-open', 1));
  dispatch(resolvedEvent('req-other', 2));

  const pending = getPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].requestId, 'req-open');
});

test('a prompt replayed after a refresh keeps the context its panel reads', () => {
  const { dispatch, getPending } = renderHandlers();

  // OpenCode's question and permission prompts depend on their context: the
  // answer format of a question, and what "Always allow" covers.
  dispatch({
    kind: 'chat_subscribed',
    sessionId: 'viewed-session',
    isProcessing: true,
    pendingPermissions: [
      { requestId: 'que_1', toolName: 'AskUserQuestion', input: { questions: [] }, context: { answerFormat: 'label-lists' } },
      { requestId: 'per_1', toolName: 'bash', input: {}, context: { patterns: ['git status'], always: ['git status *'] } },
    ],
  } as unknown as ServerEvent);
  dispatch({
    kind: 'permission_request',
    requestId: 'per_2',
    toolName: 'edit',
    input: {},
    context: { patterns: ['src/app.ts'], always: ['*'] },
    sessionId: 'viewed-session',
    seq: 1,
  } as unknown as ServerEvent);

  assert.deepEqual(getPending().map((request) => request.context), [
    { answerFormat: 'label-lists' },
    { patterns: ['git status'], always: ['git status *'] },
    { patterns: ['src/app.ts'], always: ['*'] },
  ]);
});

test('a reconnect retains a known timestamp when replay omits the receipt time', () => {
  const { dispatch, getPending } = renderHandlers();
  const timestamp = '2026-12-05T10:00:00Z';
  dispatch({ ...requestEvent('req-open', 1), timestamp } as ServerEvent);
  dispatch({
    kind: 'chat_subscribed',
    sessionId: 'viewed-session',
    isProcessing: true,
    pendingPermissions: [{ requestId: 'req-open', toolName: 'AskUserQuestion', input: { questions: [] } }],
  } as unknown as ServerEvent);
  assert.equal(new Date(getPending()[0].receivedAt!).toISOString(), new Date(timestamp).toISOString());
});

test('a replayed plan renders approval controls using the request ID', () => {
  const { dispatch, getPending } = renderHandlers();
  const plan = { plan: 'First, confirm the file.' };
  dispatch({
    kind: 'chat_subscribed',
    sessionId: 'viewed-session',
    isProcessing: true,
    pendingPermissions: [{ requestId: 'req-2', toolName: 'ExitPlanMode', toolId: 'tool-1', input: plan, receivedAt: '2026-12-05T10:00:01Z' }],
  } as unknown as ServerEvent);
  const pendingPermissionRequests = getPending();
  assert.equal(pendingPermissionRequests[0].sessionId, 'viewed-session');
  assert.equal(pendingPermissionRequests[0].toolId, 'tool-1');
  const messages = normalizedToChatMessages([{
    id: 'other-plan', kind: 'tool_use', role: 'assistant', provider: 'claude',
    sessionId: 'viewed-session', timestamp: '2026-12-05T09:59:00Z',
    toolId: 'other', toolName: 'ExitPlanMode', toolInput: { plan: 'Another plan' },
  }, {
    id: 'tool-row', kind: 'tool_use', role: 'assistant', provider: 'claude',
    sessionId: 'viewed-session', timestamp: '2026-12-05T10:00:00Z',
    toolId: 'tool-1', toolName: 'ExitPlanMode', toolInput: plan,
  }], false, pendingPermissionRequests);
  assert.equal(messages[0].responseKind, undefined);
  const message = messages[1];
  assert.equal(message.toolId, 'tool-1');
  assert.equal(message.responseKind, 'question');
  assert.equal(message.responseId, 'req-2');
  assert.equal(message.readAnchorId, 'plan:tool-1');
  const handlePermissionDecision = vi.fn();
  const view = render(
    <PermissionContext.Provider value={{ pendingPermissionRequests, handlePermissionDecision }}>
      <MessageComponent message={message} prevMessage={null} createDiff={() => []} provider="claude" />
    </PermissionContext.Provider>,
  );
  assert.ok(view.getByRole('button', { name: 'Revise' }));
  fireEvent.click(view.getByRole('button', { name: /Build/ }));
  assert.deepEqual(handlePermissionDecision.mock.calls, [['req-2', { allow: true }]]);
});

test('replayed permissions store a valid Date and preserve it on a malformed replay', () => {
  const { dispatch, getPending } = renderHandlers();
  const replay = (receivedAt: unknown) => dispatch({
    kind: 'chat_subscribed',
    sessionId: 'viewed-session',
    isProcessing: true,
    pendingPermissions: [{ requestId: 'req-open', toolName: 'Bash', input: {}, receivedAt }],
  });
  const timestamp = '2026-07-07T10:00:01.000Z';
  replay(timestamp);
  assert.deepEqual(getPending()[0].receivedAt, new Date(timestamp));
  replay('invalid');
  assert.deepEqual(getPending()[0].receivedAt, new Date(timestamp));
});
