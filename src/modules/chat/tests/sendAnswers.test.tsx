import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import type { NormalizedMessage, ProjectSession, ServerEvent } from '@/shared/types';

/**
 * What the chat shows when the server refuses a send, or answers that it had
 * already taken it.
 */

const VIEWED = 'viewed-session';

const event = (fields: Record<string, unknown>): ServerEvent => ({
  id: `event-${Math.random()}`,
  sessionId: VIEWED,
  provider: 'claude',
  timestamp: '2026-08-21T10:32:10.000Z',
  ...fields,
} as unknown as ServerEvent);

const renderChat = () => {
  let listener: ((message: ServerEvent) => void) | null = null;
  const requestLatestMessages = vi.fn(async () => {});
  const onSessionIdle = vi.fn();

  const view = renderHook(() => {
    const sessionStore = useSessionStore();
    const streamTimersRef = useRef(new Map<string, number>());
    const accumulatedStreamsRef = useRef(new Map<string, string>());
    const lastSeqRef = useRef(new Map<string, number>());
    const statusCheckSentAtRef = useRef(new Map<string, number>());

    useChatRealtimeHandlers({
      isActive: true,
      subscribe: (fn) => {
        listener = fn;
        return () => { listener = null; };
      },
      provider: 'claude',
      selectedSession: { id: VIEWED } as ProjectSession,
      currentSessionId: VIEWED,
      setTokenBudget: () => {},
      pendingPermissionRequests: [],
      setPendingPermissionRequests: () => {},
      streamTimersRef,
      accumulatedStreamsRef,
      lastSeqRef,
      statusCheckSentAtRef,
      requestLatestMessages,
      onSessionIdle,
      sessionStore,
    });

    return { sessionStore };
  });

  act(() => {
    view.result.current.sessionStore.setActiveSession(VIEWED);
  });

  const dispatch = (...events: ServerEvent[]) => {
    act(() => {
      for (const item of events) listener?.(item);
      vi.advanceTimersByTime(200);
    });
  };
  const rows = () => view.result.current.sessionStore
    .getMessages(VIEWED)
    .map((message: NormalizedMessage) => `${message.kind}:${message.content ?? message.toolName ?? ''}`);
  const echo = (fields: Partial<NormalizedMessage>) => act(() => {
    view.result.current.sessionStore.appendRealtime(VIEWED, event({ kind: 'text', role: 'user', ...fields }) as never);
  });
  return { dispatch, rows, echo, requestLatestMessages, onSessionIdle };
};

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('the answer to a send', () => {
  it('takes the echo of a refused Retry off the screen: the original still stands', () => {
    const { dispatch, rows, echo } = renderChat();
    echo({ id: 'original', content: 'run the tests' });
    echo({ id: 'local_1', content: 'run the tests', clientRequestId: 'send-1', replacesAnchorId: 'a1' });
    dispatch(event({ kind: 'protocol_error', code: 'NOT_LAST_MESSAGE', error: 'raw text', clientRequestId: 'send-1' }));

    // The test has no translations loaded, so the key stands for the text.
    assert.deepEqual(rows(), ['text:run the tests', 'error:input.sendFailed.notLast']);
  });

  it('keeps the echo when the refusal is about something else', () => {
    const { dispatch, rows, echo } = renderChat();
    echo({ id: 'local_1', content: 'hello', clientRequestId: 'send-1' });
    dispatch(event({ kind: 'protocol_error', code: 'OTHER', error: 'No such model', clientRequestId: 'send-1' }));

    assert.deepEqual(rows(), ['text:hello', 'error:No such model']);
  });

  it('loads the chat when the first copy of a repeated send had arrived', () => {
    const { dispatch, requestLatestMessages, onSessionIdle } = renderChat();
    dispatch(event({ kind: 'chat_send_received', clientRequestId: 'send-1' }));
    assert.equal(requestLatestMessages.mock.calls.length, 0);

    dispatch(event({ kind: 'chat_send_received', clientRequestId: 'send-1', duplicate: true, isProcessing: false }));
    assert.equal(requestLatestMessages.mock.calls.length, 1);
    assert.deepEqual(onSessionIdle.mock.calls, [[VIEWED]], 'its turn is over already');
  });
});

it('takes a Retry refused over a running turn off the screen, but keeps an edit the user typed', () => {
  const { dispatch, rows, echo, requestLatestMessages } = renderChat();
  echo({ id: 'local_1', content: 'retried', clientRequestId: 'retry', replacesAnchorId: 'a1', isRetry: true });
  echo({ id: 'local_2', content: 'typed edit', clientRequestId: 'edit', replacesAnchorId: 'a1' });
  dispatch(
    event({ kind: 'protocol_error', code: 'RUN_IN_PROGRESS', error: 'busy', clientRequestId: 'retry' }),
    event({ kind: 'protocol_error', code: 'RUN_IN_PROGRESS', error: 'busy', clientRequestId: 'edit' }),
  );
  assert.deepEqual(rows().filter((row) => row.startsWith('text:')), ['text:typed edit']);
  assert.equal(requestLatestMessages.mock.calls.length, 1);
});
