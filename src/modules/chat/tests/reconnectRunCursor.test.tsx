import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import type * as SharedApiModule from '@/shared/api';
import type { NormalizedMessage, ProjectSession, ServerEvent } from '@/shared/types';

const sessionMessages = vi.fn();

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<typeof SharedApiModule>();
  const providers = { ...actual.api.providers, sessionMessages: (...args: unknown[]) => sessionMessages(...args) };
  return { ...actual, api: { ...actual.api, providers } };
});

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
      requestLatestMessages: async () => {},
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
  const loadHistory = async (messages: unknown[]) => {
    sessionMessages.mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: { messages, total: messages.length, hasMore: false } }),
    });
    await act(async () => { await view.result.current.sessionStore.refreshLatestFromServer(VIEWED); });
  };
  const cursor = () => ({
    runId: view.result.current.lastRunIdRef.current.get(VIEWED),
    lastSeq: view.result.current.lastSeqRef.current.get(VIEWED),
  });
  return { dispatch, rows, cursor, loadHistory };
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

  it('does not start a reply with text left from a run whose end never arrived', () => {
    const { dispatch, rows } = renderChat();
    dispatch(event({ kind: 'stream_delta', content: 'cut off', runId: 'run-1', seq: 1 }));
    dispatch(
      event({ kind: 'stream_delta', content: 'Fresh.', runId: 'run-2', seq: 1 }),
      event({ kind: 'stream_end', runId: 'run-2', seq: 2 }),
    );

    assert.equal(rows().at(-1), 'text:Fresh.');
  });

  it('ends the row of a cut-off reply when the next run starts with a tool call', () => {
    const { dispatch, rows } = renderChat();
    dispatch(event({ kind: 'stream_delta', content: 'cut off', runId: 'run-1', seq: 1 }));
    dispatch(event({ kind: 'tool_use', id: 't1', toolName: 'Bash', toolId: 't1', runId: 'run-2', seq: 1 }));

    assert.deepEqual(rows(), ['text:cut off', 'tool_use:Bash']);
  });

  it('keeps a cut-off reply whose text was still waiting to be drawn', () => {
    const { dispatch, rows } = renderChat();
    // One dispatch: the next run starts before the flush timer fires.
    dispatch(
      event({ kind: 'stream_delta', content: 'cut ', runId: 'run-1', seq: 1 }),
      event({ kind: 'stream_delta', content: 'off', runId: 'run-1', seq: 2 }),
      event({ kind: 'tool_use', id: 't1', toolName: 'Bash', toolId: 't1', runId: 'run-2', seq: 1 }),
    );

    assert.deepEqual(rows(), ['text:cut off', 'tool_use:Bash']);
  });

  it('does not split the current reply over a full one arriving late from a replaced run', () => {
    const { dispatch, rows } = renderChat();
    dispatch(
      event({ kind: 'stream_delta', content: 'New ', runId: 'new', seq: 1 }),
      // The server forwards a replaced run's rows without a run id or seq.
      event({ kind: 'text', id: 'late', role: 'assistant', content: 'Previous' }),
      event({ kind: 'stream_delta', content: 'reply', runId: 'new', seq: 2 }),
      event({ kind: 'stream_end', runId: 'new', seq: 3 }),
    );

    assert.ok(rows().includes('text:New reply'), JSON.stringify(rows()));
  });

  it('replaces a cut-off reply with the saved one, loaded before or after the next run starts', async () => {
    const saved = [
      { id: 'u1', role: 'user', content: 'go', timestamp: '2026-08-21T10:32:00.000Z' },
      { id: 'a1', role: 'assistant', content: 'cut off no more', timestamp: '2026-08-21T10:32:30.000Z' },
      { id: 'u2', role: 'user', content: 'again', timestamp: '2026-08-21T10:33:00.000Z' },
    ].map((row) => ({ sessionId: VIEWED, provider: 'claude', kind: 'text', ...row }));
    for (const loadedFirst of [true, false]) {
      vi.setSystemTime(new Date('2026-08-21T10:32:20.000Z'));
      const { dispatch, rows, loadHistory } = renderChat();
      dispatch(event({ kind: 'stream_delta', content: 'cut off', runId: 'run-1', seq: 1 }));
      vi.setSystemTime(new Date('2026-08-21T10:33:10.000Z'));
      const nextRun = event({ kind: 'tool_use', id: 't1', toolName: 'Bash', toolId: 't1', runId: 'run-2', seq: 1, timestamp: '2026-08-21T10:33:10.000Z' });
      if (loadedFirst) {
        await loadHistory(saved);
        dispatch(nextRun);
      } else {
        dispatch(nextRun);
        await loadHistory(saved);
      }
      assert.deepEqual(rows(), ['text:go', 'text:cut off no more', 'text:again', 'tool_use:Bash']);
    }
  });
});
