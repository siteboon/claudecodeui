import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import type * as SharedApiModule from '@/shared/api';
import type { NormalizedMessage, ProjectSession, ServerEvent } from '@/shared/types';

// Only the history test answers this; the others never fetch.
const sessionMessages = vi.fn();

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<typeof SharedApiModule>();
  return {
    ...actual,
    api: {
      ...actual.api,
      providers: {
        ...actual.api.providers,
        sessionMessages: (...args: unknown[]) => sessionMessages(...args),
      },
    },
  };
});

/**
 * (Harness shared with streamingMessageBoundary.test.tsx.)
 * A provider whose live stream mixes `stream_delta` with ordinary rows and
 * does not close each message itself (Cursor never emits `stream_end`) used to
 * have every assistant message of the turn accumulate into the one row parked
 * at `__streaming_<sessionId>`, so the replies merged into a single bubble
 * sitting before the tool card that split them. These drive the real handler
 * against the real store.
 */

const VIEWED = 'viewed-session';

const event = (fields: Record<string, unknown>, sessionId = VIEWED): ServerEvent => ({
  id: `event-${Math.random()}`,
  sessionId,
  provider: 'claude',
  timestamp: '2026-08-21T10:32:10.000Z',
  ...fields,
} as unknown as ServerEvent);

const renderChat = () => {
  let listener: ((message: ServerEvent) => void) | null = null;

  const view = renderHook(() => {
    const sessionStore = useSessionStore();
    // The refs ChatInterface owns and hands to the handler, held across
    // renders exactly as it holds them.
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
      requestLatestMessages: async () => {},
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

  const rows = (sessionId = VIEWED) => view.result.current.sessionStore
    .getMessages(sessionId)
    .map((message: NormalizedMessage) => `${message.kind}:${message.content ?? message.toolName ?? ''}`);

  const all = () => view.result.current.sessionStore.getMessages(VIEWED);
  /** Loads earlier turns as the transcript the server returned. */
  const seedHistory = async (history: NormalizedMessage[]) => {
    sessionMessages.mockReset();
    sessionMessages.mockResolvedValue({
      ok: true,
      json: async () => ({ data: { messages: history, total: history.length, hasMore: false } }),
    });
    await act(async () => {
      await view.result.current.sessionStore.fetchFromServer(VIEWED, { limit: 20, offset: 0 });
    });
  };
  return { dispatch, rows, all, seedHistory };
};

describe('a streamed Claude reply keeps the complete row', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('folds the streamed row into the complete reply, keeping its id and model', () => {
    const { dispatch, all } = renderChat();

    dispatch(
      event({ kind: 'stream_delta', content: 'Hel' }),
      event({ kind: 'stream_delta', content: 'lo' }),
    );
    // Claude closes the streamed row before the complete message arrives.
    dispatch(
      event({ kind: 'stream_end' }),
      event({ id: 'msg-stable', kind: 'text', role: 'assistant', content: 'Hello', model: 'claude-opus-5-5' }),
    );

    const replies = all().filter((message) => message.kind === 'text' && message.role === 'assistant');
    assert.equal(replies.length, 1, 'one bubble');
    assert.equal(replies[0].id, 'msg-stable');
    assert.equal(replies[0].model, 'claude-opus-5-5');
    assert.equal(replies[0].content, 'Hello');
  });

  it('still keeps two different replies apart', () => {
    const { dispatch, all } = renderChat();

    dispatch(event({ kind: 'stream_delta', content: 'First.' }), event({ kind: 'stream_end' }));
    dispatch(event({ id: 'msg-1', kind: 'text', role: 'assistant', content: 'First.' }));
    dispatch(event({ kind: 'stream_delta', content: 'Second.' }), event({ kind: 'stream_end' }));
    dispatch(event({ id: 'msg-2', kind: 'text', role: 'assistant', content: 'Second.' }));

    const replies = all().filter((message) => message.kind === 'text' && message.role === 'assistant');
    assert.deepEqual(replies.map((message) => message.id), ['msg-1', 'msg-2']);
  });

  it('finds the streamed row past a background subagent\'s rows', () => {
    const { dispatch, all } = renderChat();

    dispatch(event({ kind: 'stream_delta', content: 'Working on it.' }));
    // A background subagent reports while the main thread is mid-sentence.
    dispatch(event({ id: 'sub-1', kind: 'tool_use', toolName: 'Bash', toolId: 'toolu_sub', toolInput: {}, parentToolUseId: 'toolu_agent' }));
    dispatch(
      event({ kind: 'stream_end' }),
      event({ id: 'msg-stable', kind: 'text', role: 'assistant', content: 'Working on it.', model: 'claude-opus-5-5' }),
    );

    const mainReplies = all().filter((message) => message.kind === 'text' && message.role === 'assistant' && !message.parentToolUseId);
    assert.equal(mainReplies.length, 1, 'one bubble');
    assert.equal(mainReplies[0].id, 'msg-stable');
    assert.equal(all().filter((message) => message.id === 'sub-1').length, 1, 'the subagent row stays');
  });
  it('does not let a subagent row with the same text replace the main reply', () => {
    const { dispatch, all } = renderChat();

    dispatch(event({ kind: 'stream_delta', content: 'Done.' }), event({ kind: 'stream_end' }));
    // A background subagent happens to finish with the same words.
    dispatch(event({ id: 'sub-text', kind: 'text', role: 'assistant', content: 'Done.', parentToolUseId: 'toolu_agent' }));
    dispatch(event({ id: 'msg-stable', kind: 'text', role: 'assistant', content: 'Done.', model: 'claude-opus-5-5' }));

    const mainReplies = all().filter((message) => message.kind === 'text' && message.role === 'assistant' && !message.parentToolUseId);
    assert.equal(mainReplies.length, 1, 'the main reply stays visible');
    assert.equal(mainReplies[0].id, 'msg-stable');
  });
});

describe('a subagent saying the same words as the main reply', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('keeps the main reply if a subagent emits the same text before the first flush', () => {
    const { dispatch, all } = renderChat();
    dispatch(
      event({ kind: 'stream_delta', content: 'OK' }),
      event({ kind: 'text', role: 'assistant', content: 'OK', parentToolUseId: 'sub' }),
      event({ kind: 'stream_end' }),
      event({ kind: 'text', id: 'main', role: 'assistant', content: 'OK' }),
    );
    assert.deepEqual(all().filter((m) => !m.parentToolUseId).map((m) => m.id), ['main']);
  });

  it('keeps the main reply and the subagent row apart after earlier turns too', async () => {
    const { dispatch, all, seedHistory } = renderChat();
    await seedHistory([
      { id: 'u1', sessionId: VIEWED, provider: 'claude', kind: 'text', role: 'user', content: 'first', timestamp: '2026-08-21T10:30:00.000Z' },
      { id: 'a1', sessionId: VIEWED, provider: 'claude', kind: 'text', role: 'assistant', content: 'OK', timestamp: '2026-08-21T10:30:05.000Z' },
      { id: 'u2', sessionId: VIEWED, provider: 'claude', kind: 'text', role: 'user', content: 'again', timestamp: '2026-08-21T10:32:00.000Z' },
    ] as NormalizedMessage[]);
    dispatch(
      event({ kind: 'stream_delta', content: 'OK' }),
      event({ kind: 'text', id: 'sub-row', role: 'assistant', content: 'OK', parentToolUseId: 'sub' }),
      event({ kind: 'stream_end' }),
      event({ kind: 'text', id: 'main', role: 'assistant', content: 'OK' }),
    );
    const ids = all().map((m) => m.id);
    assert.deepEqual(ids.filter((id) => ['a1', 'main', 'sub-row'].includes(id)).sort(), ['a1', 'main', 'sub-row']);
    assert.equal(all().filter((m) => m.kind === 'text' && m.role === 'assistant' && !m.parentToolUseId).length, 2);
  });

  it('folds a streamed row that sorts after its complete reply, past a subagent row', async () => {
    // The streamed row is stamped when the client receives the deltas, the
    // complete reply when the server normalizes it; receipt can lag, so with
    // history to sort among, a subagent row can land between the two.
    vi.setSystemTime(new Date('2026-08-21T10:32:20.000Z'));
    const { dispatch, all, seedHistory } = renderChat();
    await seedHistory([
      { id: 'u1', sessionId: VIEWED, provider: 'claude', kind: 'text', role: 'user', content: 'go', timestamp: '2026-08-21T10:32:00.000Z' },
    ] as NormalizedMessage[]);
    dispatch(
      event({ kind: 'stream_delta', content: 'Done.' }),
      event({ kind: 'stream_end' }),
      event({ id: 'main', kind: 'text', role: 'assistant', content: 'Done.', timestamp: '2026-08-21T10:32:12.000Z' }),
      event({ id: 'sub-row', kind: 'tool_use', toolName: 'Bash', toolId: 'toolu_sub', toolInput: {}, parentToolUseId: 'toolu_agent', timestamp: '2026-08-21T10:32:15.000Z' }),
    );
    const mainReplies = all().filter((m) => m.kind === 'text' && m.role === 'assistant' && !m.parentToolUseId);
    assert.deepEqual(mainReplies.map((m) => m.id), ['main']);
    assert.equal(all().filter((m) => m.id === 'sub-row').length, 1, 'the subagent row stays');
  });
});

it('keeps the reply on screen when the history holds a subagent row with the same words', async () => {
  vi.useFakeTimers();
  try {
    const { dispatch, all, seedHistory } = renderChat();
    const user = {
      id: 'u', sessionId: VIEWED, provider: 'claude', kind: 'text', role: 'user', content: 'go',
      timestamp: '2026-08-21T10:30:00.000Z',
    } as NormalizedMessage;
    await seedHistory([user]);
    dispatch(
      event({ kind: 'stream_delta', content: 'OK' }),
      event({ kind: 'stream_end' }),
      event({ id: 'main', kind: 'text', role: 'assistant', content: 'OK' }),
    );
    await seedHistory([user, {
      ...user, role: 'assistant', id: 'sub', parentToolUseId: 'agent', content: 'OK', timestamp: '2026-08-21T10:31:00.000Z',
    } as NormalizedMessage]);
    assert.deepEqual(all().map((message) => message.id), ['u', 'sub', 'main']);
  } finally {
    vi.useRealTimers();
  }
});
