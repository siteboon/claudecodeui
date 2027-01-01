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
  return { dispatch, rows, echo, requestLatestMessages, onSessionIdle };
};

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('takes the echo of a refused Retry off the screen and says why: the original still stands', () => {
  const { dispatch, rows, echo, requestLatestMessages } = renderChat();
  echo({ id: 'original', content: 'run the tests' });
  echo({ id: 'local_1', content: 'run the tests', replacesAnchorId: 'a1', isRetry: true });
  dispatch(event({ kind: 'protocol_error', code: 'NOT_LAST_MESSAGE', error: 'raw text' }));

  // The test has no translations loaded, so the key stands for the text.
  assert.deepEqual(rows(), ['text:run the tests', 'error:input.sendFailed.notLast']);
  assert.equal(requestLatestMessages.mock.calls.length, 1);
});

it('keeps an edit the reader typed, and any echo of a refusal about something else', () => {
  const { dispatch, rows, echo } = renderChat();
  echo({ id: 'local_1', content: 'typed edit', replacesAnchorId: 'a1' });
  dispatch(event({ kind: 'protocol_error', code: 'RUN_IN_PROGRESS', error: 'busy' }));
  echo({ id: 'local_2', content: 'retried', replacesAnchorId: 'a1', isRetry: true });
  dispatch(event({ kind: 'protocol_error', code: 'OTHER', error: 'No such model' }));
  assert.deepEqual(rows().filter((row) => row.startsWith('text:')), ['text:typed edit', 'text:retried']);
});
