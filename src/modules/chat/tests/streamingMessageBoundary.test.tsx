import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import type { NormalizedMessage, ProjectSession, ServerEvent } from '@/shared/types';

/**
 * A provider whose live stream mixes `stream_delta` with ordinary rows and
 * does not close each message itself (Cursor never emits `stream_end`) used to
 * have every assistant message of the turn accumulate into the one row parked
 * at `__streaming_<sessionId>`, so the replies merged into a single bubble
 * sitting before the tool card that split them. These drive the real handler
 * against the real store.
 */

const sessionMessages = vi.hoisted(() => vi.fn());
vi.mock('@/shared/api', async (importOriginal) => {
  const original = await importOriginal<{ api: { providers: Record<string, unknown> } }>();
  return { ...original, api: { ...original.api, providers: { ...original.api.providers, sessionMessages } } };
});

/** What the history request answers with. */
const savedHistory = (messages: Array<Record<string, unknown>>) => ({
  ok: true,
  json: async () => ({ data: { messages, total: messages.length, hasMore: false } }),
});

const VIEWED = 'viewed-session';

const event = (fields: Record<string, unknown>, sessionId = VIEWED): ServerEvent => ({
  id: `event-${Math.random()}`,
  sessionId,
  provider: 'opencode',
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
      provider: 'opencode',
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

    return sessionStore;
  });

  act(() => {
    view.result.current.setActiveSession(VIEWED);
  });

  const dispatch = (...events: ServerEvent[]) => {
    act(() => {
      for (const item of events) listener?.(item);
      vi.advanceTimersByTime(200);
    });
  };

  const rows = (sessionId = VIEWED) => view.result.current
    .getMessages(sessionId)
    .map((message: NormalizedMessage) => `${message.kind}:${message.content ?? message.toolName ?? ''}`);

  const refresh = () => act(async () => {
    await view.result.current.fetchFromServer(VIEWED, { limit: 20, offset: 0 });
  });

  return { dispatch, rows, refresh };
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('streamed message boundaries', () => {
  it('keeps the replies around a tool call in separate rows', () => {
    const { dispatch, rows } = renderChat();

    dispatch(
      event({ kind: 'stream_delta', content: 'Let me check ' }),
      event({ kind: 'stream_delta', content: 'the file.' }),
    );
    dispatch(event({ kind: 'tool_use', toolName: 'Read', toolId: 'call-1' }));
    dispatch(
      event({ kind: 'stream_delta', content: 'Found ' }),
      event({ kind: 'stream_delta', content: 'it.' }),
    );
    dispatch(event({ kind: 'complete', success: true }));

    assert.deepEqual(rows(), [
      'text:Let me check the file.',
      'tool_use:Read',
      'text:Found it.',
    ]);
  });

  it('puts the finished message in place of its streamed text', () => {
    const { dispatch, rows } = renderChat();

    dispatch(event({ kind: 'stream_delta', content: 'Let me check ' }));
    assert.deepEqual(rows(), ['stream_delta:Let me check '], 'the text shows while it is written');

    // The rest never streamed: the connection was away while it was written.
    dispatch(event({ kind: 'text', role: 'assistant', content: 'Let me check the file.', replacesStreamedText: true }));
    dispatch(event({ kind: 'tool_use', toolName: 'Read', toolId: 'call-1' }));
    dispatch(event({ kind: 'stream_delta', content: 'Found it.' }));
    dispatch(event({ kind: 'text', role: 'assistant', content: 'Found it.', replacesStreamedText: true }));
    dispatch(event({ kind: 'complete', success: true }));

    assert.deepEqual(rows(), ['text:Let me check the file.', 'tool_use:Read', 'text:Found it.']);
  });

  it('drops streamed text that was not shown yet when its finished message arrives', () => {
    const { dispatch, rows } = renderChat();

    // One batch: the message overtakes the timer that would show its pieces.
    dispatch(
      event({ kind: 'stream_delta', content: 'Let me ' }),
      event({ kind: 'text', role: 'assistant', content: 'Let me check.', replacesStreamedText: true }),
    );

    assert.deepEqual(rows(), ['text:Let me check.']);
  });

  it('shows a reply once when its end was missed, and does not add the next one to it', async () => {
    const { dispatch, rows, refresh } = renderChat();
    const saved = (id: string, role: string, content: string, time: string) => ({
      id, role, content, kind: 'text', provider: 'claude', sessionId: VIEWED, timestamp: `2026-08-21T10:${time}.000Z`,
    });
    vi.setSystemTime(new Date('2026-08-21T10:00:05.000Z'));
    sessionMessages.mockResolvedValue(savedHistory([saved('1', 'user', 'Look at it', '00:00')]));
    await refresh();
    dispatch(event({ kind: 'stream_delta', content: 'Let me check ', startsStreamedText: true }));

    // The connection dropped here. The reply was finished and saved meanwhile.
    sessionMessages.mockResolvedValue(savedHistory([
      saved('1', 'user', 'Look at it', '00:00'),
      saved('2', 'assistant', 'Let me check the file.', '00:20'),
    ]));
    await refresh();
    assert.deepEqual(rows(), ['text:Look at it', 'text:Let me check the file.']);

    vi.setSystemTime(new Date('2026-08-21T10:01:00.000Z'));
    dispatch(event({ kind: 'stream_delta', content: 'Next answer', startsStreamedText: true }));
    assert.deepEqual(rows().at(-1), 'stream_delta:Next answer');
  });

  it('keeps an interrupted reply that was never saved', async () => {
    const { dispatch, rows, refresh } = renderChat();
    dispatch(event({ kind: 'stream_delta', content: 'Half a sen', startsStreamedText: true }));
    sessionMessages.mockResolvedValue(savedHistory([{
      id: '1', role: 'user', content: 'Look at it', kind: 'text', provider: 'claude', sessionId: VIEWED, timestamp: '2026-08-21T10:00:00.000Z',
    }]));
    await refresh();

    assert.ok(rows().includes('stream_delta:Half a sen'));
  });

  it('starts the text over when the provider begins the message again', () => {
    const { dispatch, rows } = renderChat();

    dispatch(event({ kind: 'stream_delta', content: 'The answer i' }));
    dispatch(event({ kind: 'stream_delta', content: 'It is ', startsStreamedText: true }));
    dispatch(event({ kind: 'stream_delta', content: 'four.' }));

    assert.deepEqual(rows(), ['stream_delta:It is four.']);
  });

  it('keeps each live session\'s text in its own row', () => {
    const { dispatch, rows } = renderChat();

    dispatch(
      event({ kind: 'stream_delta', content: 'viewed ' }),
      event({ kind: 'stream_delta', content: 'background ' }, 'other-session'),
      event({ kind: 'stream_delta', content: 'reply' }),
      event({ kind: 'stream_delta', content: 'reply' }, 'other-session'),
    );
    dispatch(event({ kind: 'complete', success: true }));
    dispatch(event({ kind: 'complete', success: true }, 'other-session'));

    assert.deepEqual(rows(), ['text:viewed reply']);
    assert.deepEqual(rows('other-session'), ['text:background reply']);
  });

  it('does not cut the reply where a background subagent reports', () => {
    const { dispatch, rows } = renderChat();

    dispatch(event({ kind: 'stream_delta', content: 'The agents are still ' }));
    // The subagent started by an earlier call is working while this streams.
    dispatch(event({ kind: 'tool_use', toolName: 'Grep', toolId: 'child-1', parentToolUseId: 'task-1' }));
    dispatch(event({ kind: 'stream_delta', content: 'running.' }));
    dispatch(event({ kind: 'complete', success: true }));

    assert.deepEqual(
      rows().filter((row) => row.startsWith('text:')),
      ['text:The agents are still running.'],
    );
  });

  it('leaves a provider that closes its own messages unchanged', () => {
    const { dispatch, rows } = renderChat();

    dispatch(
      event({ kind: 'stream_delta', content: 'streamed ' }),
      event({ kind: 'stream_delta', content: 'reply' }),
      event({ kind: 'stream_end' }),
    );
    dispatch(event({ kind: 'tool_use', toolName: 'Read', toolId: 'call-1' }));
    dispatch(event({ kind: 'text', role: 'assistant', content: 'whole reply' }));
    dispatch(event({ kind: 'complete', success: true }));

    assert.deepEqual(rows(), [
      'text:streamed reply',
      'tool_use:Read',
      'text:whole reply',
    ]);
  });
});
