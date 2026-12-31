import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import type { NormalizedMessage } from '@/shared/types';

/**
 * A reply that comes before a tool call is on screen twice for a moment: the
 * live row, and the row the transcript holds under another id. The saved one is
 * dated when the agent began the step, so the tool call sorts between the two
 * and they are not neighbours. The refresh that ends the turn is often the only
 * one, so it has to leave a single row.
 */

const sessionMessages = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionMessages: (...args: unknown[]) => sessionMessages(...args),
    },
  },
}));

const row = (id: string, second: number, fields: Partial<NormalizedMessage>): NormalizedMessage => ({
  id,
  provider: 'antigravity',
  sessionId: 'session-1',
  timestamp: new Date(Date.UTC(2026, 11, 30, 0, 11, 0) + second * 1000).toISOString(),
  ...fields,
} as NormalizedMessage);

const prompt = (id: string, second: number, content: string) => row(id, second, { kind: 'text', role: 'user', content });
const reply = (id: string, second: number, content: string) => row(id, second, { kind: 'text', role: 'assistant', content });
const toolCall = (second: number) => row('tool-1', second, { kind: 'tool_use', toolName: 'Bash', toolId: 'tool-1' });

const ANNOUNCEMENT = 'I will list the folder.';
const ANSWER = 'There are 5 entries.';

const serve = (messages: NormalizedMessage[]) => {
  sessionMessages.mockResolvedValue({
    ok: true,
    json: async () => ({ data: { messages, total: messages.length, hasMore: false } }),
  });
};

const renderStore = async () => {
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const { result } = renderHook(() => useSessionStore());
  return {
    refresh: () => act(async () => {
      await result.current.fetchFromServer('session-1', { limit: 20, offset: 0 });
    }),
    receive: (...messages: NormalizedMessage[]) => act(() => {
      for (const message of messages) result.current.appendRealtime('session-1', message);
    }),
    stream: (text: string) => act(() => {
      result.current.updateStreaming('session-1', text, 'antigravity');
    }),
    endStream: () => act(() => {
      result.current.finalizeStreaming('session-1');
    }),
    shownIds: () => result.current.getMessages('session-1').map((message) => message.id),
  };
};

beforeEach(() => {
  sessionMessages.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
});

describe('a reply followed by a tool call', () => {
  it('is shown once after the refresh that ends the turn', async () => {
    const store = await renderStore();
    store.receive(
      prompt('local_1', 0, 'List it'),
      reply('live-1', 3.4, ANNOUNCEMENT),
      toolCall(3.4),
      reply('live-2', 6.2, ANSWER),
    );

    serve([
      prompt('server-1', 0, 'List it'),
      reply('server-2', 2, ANNOUNCEMENT),
      toolCall(2),
      reply('server-3', 5, ANSWER),
    ]);
    await store.refresh();

    assert.deepEqual(store.shownIds(), ['server-1', 'server-2', 'tool-1', 'server-3']);
  });

  it('is shown once when its streamed beginning is all that arrived', async () => {
    const store = await renderStore();
    store.receive(prompt('local_1', 0, 'List it'));
    // Streamed text is dated by the clock, so the clock is put in this turn.
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 30, 0, 11, 3), toFake: ['Date'] });
    store.stream('I will list');
    vi.useRealTimers();

    serve([prompt('server-1', 0, 'List it'), reply('server-2', 2, ANNOUNCEMENT), toolCall(2)]);
    await store.refresh();

    assert.deepEqual(store.shownIds(), ['server-1', 'server-2', 'tool-1']);
  });

  it('stays until the transcript holds it, although an earlier turn had the same words', async () => {
    const firstTurn = [prompt('server-1', 0, 'List it'), reply('server-2', 2, ANNOUNCEMENT)];
    serve(firstTurn);
    const store = await renderStore();
    await store.refresh();
    store.receive(prompt('local_1', 10, 'Again'), reply('live-1', 13, ANNOUNCEMENT));

    await store.refresh();
    assert.deepEqual(store.shownIds(), ['server-1', 'server-2', 'local_1', 'live-1']);

    serve([...firstTurn, prompt('server-3', 10, 'Again')]);
    await store.refresh();
    assert.deepEqual(store.shownIds(), ['server-1', 'server-2', 'server-3', 'live-1']);
  });

  it('stays until the transcript holds it, although the same words came earlier in this turn', async () => {
    const store = await renderStore();
    store.receive(
      prompt('local_1', 0, 'List it'),
      reply('live-1', 3.4, 'Checking.'),
      toolCall(3.4),
      reply('live-2', 6.2, 'Checking.'),
    );

    // The transcript is behind: of the two replies it holds the first only.
    const savedSoFar = [prompt('server-1', 0, 'List it'), reply('server-2', 2, 'Checking.'), toolCall(2)];
    serve(savedSoFar);
    await store.refresh();
    assert.deepEqual(store.shownIds(), ['server-1', 'server-2', 'tool-1', 'live-2']);

    serve([...savedSoFar, reply('server-3', 5, 'Checking.')]);
    await store.refresh();
    assert.deepEqual(store.shownIds(), ['server-1', 'server-2', 'tool-1', 'server-3']);
  });

  describe('when the same words come again after a refresh in the middle of the turn', () => {
    const savedSoFar = [prompt('server-1', 0, 'List it'), reply('server-2', 2, 'Checking.'), toolCall(2)];

    /** The first reply has arrived and the refresh has put its saved row in its place. */
    const renderStoreAfterTheFirstReply = async () => {
      const store = await renderStore();
      store.receive(prompt('local_1', 0, 'List it'), reply('live-1', 3.4, 'Checking.'), toolCall(3.4));
      serve(savedSoFar);
      await store.refresh();
      assert.deepEqual(store.shownIds(), ['server-1', 'server-2', 'tool-1']);
      return store;
    };

    it('stays until the transcript holds it', async () => {
      const store = await renderStoreAfterTheFirstReply();
      store.receive(reply('live-2', 6.2, 'Checking.'));

      // Read twice, as a chat that is opened again reads it, with nothing new saved.
      for (let read = 0; read < 2; read++) {
        await store.refresh();
        assert.deepEqual(store.shownIds(), ['server-1', 'server-2', 'tool-1', 'live-2']);
      }

      serve([...savedSoFar, reply('server-3', 5, 'Checking.')]);
      await store.refresh();
      assert.deepEqual(store.shownIds(), ['server-1', 'server-2', 'tool-1', 'server-3']);
    });

    it('stays after a refresh that found nothing live', async () => {
      const store = await renderStoreAfterTheFirstReply();
      await store.refresh();
      store.receive(reply('live-2', 6.2, 'Checking.'));

      await store.refresh();
      assert.deepEqual(store.shownIds(), ['server-1', 'server-2', 'tool-1', 'live-2']);
    });

    it('stays while it is still being written', async () => {
      const store = await renderStoreAfterTheFirstReply();
      // Streamed text is dated by the clock, so the clock is put after the tool call.
      vi.useFakeTimers({ now: Date.UTC(2026, 11, 30, 0, 11, 6), toFake: ['Date'] });
      store.stream('Check');
      vi.useRealTimers();

      await store.refresh();
      assert.deepEqual(store.shownIds(), ['server-1', 'server-2', 'tool-1', '__streaming_session-1']);
    });

    it('is shown once when the first reply is sent again', async () => {
      const store = await renderStoreAfterTheFirstReply();
      store.receive(reply('live-1', 3.4, 'Checking.'), reply('live-2', 6.2, 'Checking.'));

      await store.refresh();
      assert.deepEqual(store.shownIds(), ['server-1', 'server-2', 'tool-1', 'live-2']);
    });
  });
});

it('shows a reply once when the transcript was read while it was still being written', async () => {
  const store = await renderStore();
  // A reply the transcript does not hold yet keeps the pairings between two refreshes.
  store.receive(prompt('local_1', 0, 'List it'), reply('live-unsaved', 1, 'From a helper.'));
  // Streamed text is dated by the clock, so the clock is put in this turn.
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 30, 0, 11, 3), toFake: ['Date'] });
  store.stream('I will list');
  serve([prompt('server-1', 0, 'List it'), reply('server-2', 2, ANNOUNCEMENT), toolCall(2)]);
  await store.refresh();

  // The rest arrives and the reply ends. Its finished row is the same reply.
  store.stream(ANNOUNCEMENT);
  store.endStream();
  vi.useRealTimers();
  await store.refresh();

  assert.deepEqual(store.shownIds(), ['server-1', 'live-unsaved', 'server-2', 'tool-1']);
});

it('uses each saved reply only once even across repeated partial history refreshes', async () => {
  const store = await renderStore();
  store.receive(prompt('local_1', 0, 'List it'), reply('live-1', 2, ANSWER), toolCall(3), reply('live-2', 5, ANSWER));
  const partial = [prompt('saved', 0, 'List it'), reply('saved-1', 1, ANSWER), toolCall(3)];
  serve(partial);
  for (let i = 0; i < 2; i++) {
    await store.refresh();
    assert.deepEqual(store.shownIds(), ['saved', 'saved-1', 'tool-1', 'live-2']);
  }
  serve([...partial, reply('saved-2', 4, ANSWER)]);
  await store.refresh();
  assert.deepEqual(store.shownIds(), ['saved', 'saved-1', 'tool-1', 'saved-2']);
});
