import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, it, vi } from 'vitest';

import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import type { NormalizedMessage, ProjectSession, ServerEvent } from '@/shared/types';

/**
 * What the chat shows when the server refuses a Retry.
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
  const messages = () => view.result.current.sessionStore.getMessages(VIEWED);
  return { messages, dispatch, rows, echo, requestLatestMessages, onSessionIdle };
};

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('takes the echo of a refused Retry off the screen and says why: the original still stands', () => {
  const { dispatch, rows, echo, requestLatestMessages } = renderChat();
  echo({ id: 'original', content: 'run the tests' });
  echo({ id: 'local_1', content: 'run the tests', echoId: 'e1', replacesAnchorId: 'a1', isRetry: true });
  // Started after the first one was stopped, and not what is refused here.
  echo({ id: 'local_2', content: 'a newer Retry', echoId: 'e2', replacesAnchorId: 'a1', isRetry: true });
  dispatch(event({ kind: 'protocol_error', code: 'NOT_LAST_MESSAGE', error: 'raw text', clientRequestId: 'e1' }));

  // The test has no translations loaded, so the key stands for the text.
  assert.deepEqual([...rows()].sort(), ['error:input.sendFailed.notLast', 'text:a newer Retry', 'text:run the tests']);
  assert.equal(requestLatestMessages.mock.calls.length, 1);
});

it('keeps an edit the reader typed, and any echo of a refusal about something else', () => {
  const { dispatch, rows, echo } = renderChat();
  echo({ id: 'local_1', content: 'typed edit', echoId: 'e1', replacesAnchorId: 'a1' });
  dispatch(event({ kind: 'protocol_error', code: 'RUN_IN_PROGRESS', error: 'busy', clientRequestId: 'e1' }));
  echo({ id: 'local_2', content: 'retried', echoId: 'e2', replacesAnchorId: 'a1', isRetry: true });
  dispatch(event({ kind: 'protocol_error', code: 'OTHER', error: 'No such model', clientRequestId: 'e2' }));
  assert.deepEqual(rows().filter((row) => row.startsWith('text:')), ['text:typed edit', 'text:retried']);
});

it('marks the echo of a send nobody confirmed', () => {
  const { dispatch, echo, messages } = renderChat();
  echo({ id: 'local_1', content: 'hello', echoId: 'e1' });
  dispatch(event({ kind: 'protocol_error', code: 'SEND_NOT_CONFIRMED', error: 'lost', clientRequestId: 'e1' }));
  assert.equal(messages().find((message) => message.echoId === 'e1')?.isUnconfirmed, true);
});
