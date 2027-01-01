import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import type { NormalizedMessage, ProjectSession, ServerEvent } from '@/shared/types';

/**
 * The reconnect cursor. The server numbers a run's live events from 1 and
 * replays those after the `lastSeq` a client subscribes with. `seq` starts
 * over with every run, so the client keeps the run each cursor belongs to:
 * a cursor kept across runs (55 from the last run) skipped the first 55
 * events of the next one, and a second subscribe replayed rows this tab
 * already had, which were then added again.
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

  const view = renderHook(() => {
    const sessionStore = useSessionStore();
    const streamTimersRef = useRef(new Map<string, number>());
    const accumulatedStreamsRef = useRef(new Map<string, string>());
    const lastSeqRef = useRef(new Map<string, number>());
    const lastRunIdRef = useRef(new Map<string, string>());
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
      lastRunIdRef,
      statusCheckSentAtRef,
      requestLatestMessages,
      sessionStore,
    });

    return { sessionStore, lastSeqRef, lastRunIdRef };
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
  const cursor = () => ({
    runId: view.result.current.lastRunIdRef.current.get(VIEWED),
    lastSeq: view.result.current.lastSeqRef.current.get(VIEWED),
  });
  return { dispatch, rows, cursor, requestLatestMessages };
};

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('the reconnect cursor', () => {
  it('starts over with the next run, so its first events are not skipped', () => {
    const { dispatch, cursor } = renderChat();
    dispatch(event({ kind: 'complete', runId: 'run-1', seq: 55 }));
    dispatch(event({ kind: 'stream_delta', runId: 'run-2', seq: 1, content: 'A' }));

    assert.deepEqual(cursor(), { runId: 'run-2', lastSeq: 1 });
  });

  it('drops a replay of events this tab already has', () => {
    const { dispatch, rows } = renderChat();
    const first = [
      event({ kind: 'text', id: 'u1', role: 'user', content: 'run the tests', runId: 'run-1', seq: 1 }),
      event({ kind: 'tool_use', id: 't1', toolName: 'Bash', toolId: 't1', runId: 'run-1', seq: 2 }),
      event({ kind: 'stream_delta', content: 'All ', runId: 'run-1', seq: 3 }),
      event({ kind: 'stream_delta', content: 'green.', runId: 'run-1', seq: 4 }),
    ];
    dispatch(...first);
    // A reconnect and the session effect both subscribed with the same cursor.
    dispatch(...first);
    dispatch(event({ kind: 'stream_end', runId: 'run-1', seq: 5 }));

    assert.deepEqual(rows(), ['text:run the tests', 'tool_use:Bash', 'text:All green.']);
  });

  it('keeps taking events from a server that names no run', () => {
    const { dispatch, cursor, rows } = renderChat();
    dispatch(event({ kind: 'text', id: 'a', role: 'assistant', content: 'one', seq: 7 }));
    dispatch(event({ kind: 'text', id: 'b', role: 'assistant', content: 'two', seq: 3 }));

    assert.equal(cursor().lastSeq, 7);
    assert.deepEqual(rows(), ['text:one', 'text:two']);
  });

  it('leaves text of a run whose end never arrived to the transcript when the next run starts', () => {
    const { dispatch, rows, requestLatestMessages } = renderChat();
    dispatch(event({ kind: 'stream_delta', content: 'cut off', runId: 'run-1', seq: 1 }));
    assert.deepEqual(rows(), ['stream_delta:cut off']);
    dispatch(event({ kind: 'tool_use', id: 't1', toolName: 'Bash', toolId: 't1', runId: 'run-2', seq: 1 }));
    assert.deepEqual(rows(), ['tool_use:Bash']);
    assert.equal(requestLatestMessages.mock.calls.length, 1);

    dispatch(
      event({ kind: 'stream_delta', content: 'Fresh.', runId: 'run-2', seq: 2 }),
      event({ kind: 'stream_end', runId: 'run-2', seq: 3 }),
    );
    assert.equal(rows().at(-1), 'text:Fresh.');
  });

  it('does not split or drop the current reply over late rows of a replaced run', () => {
    const { dispatch, rows } = renderChat();
    dispatch(
      event({ kind: 'stream_delta', content: 'New ', runId: 'new', seq: 1 }),
      // The server sends a replaced run's rows under its own run id, without a seq.
      event({ kind: 'stream_end', runId: 'old' }),
      event({ kind: 'text', id: 'late', role: 'assistant', content: 'Previous', replacesStreamedText: true, runId: 'old' }),
      event({ kind: 'stream_delta', content: 'reply', runId: 'new', seq: 2 }),
      event({ kind: 'stream_end', runId: 'new', seq: 3 }),
    );
    assert.ok(rows().includes('text:New reply'), JSON.stringify(rows()));
    assert.ok(rows().includes('text:Previous'));
  });

  it("takes a replaced run's rows as usual in a tab that still shows that run", () => {
    const { dispatch, rows } = renderChat();
    dispatch(event({ kind: 'stream_delta', content: 'Previ', runId: 'old', seq: 1 }));
    dispatch(event({ kind: 'text', id: 'late', role: 'assistant', content: 'Previous', replacesStreamedText: true, runId: 'old' }));
    assert.deepEqual(rows(), ['text:Previous']);
  });
});
