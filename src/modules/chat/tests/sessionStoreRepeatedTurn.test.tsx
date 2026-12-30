import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import type { NormalizedMessage } from '@/shared/types';

/**
 * A reply is shown as it arrives and again by the saved chat, under another id.
 * In a second turn the first turn's messages are there too, so the store has to
 * recognise each reply as part of its own turn. The rows below are those of a
 * Cursor chat, which are timed from the start of their turn.
 */

const sessionMessages = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionMessages: (...args: unknown[]) => sessionMessages(...args),
    },
  },
}));

const row = (id: string, time: string, role: 'user' | 'assistant', content: string): NormalizedMessage => ({
  id,
  provider: 'cursor',
  sessionId: 'session-1',
  timestamp: `2026-12-28T16:42:${time}Z`,
  kind: 'text',
  role,
  content,
} as NormalizedMessage);

const FIRST_TURN = [
  row('saved-1', '01.000', 'user', 'Say hello'),
  row('saved-2', '01.001', 'assistant', 'Hello team.'),
];

const serve = (messages: NormalizedMessage[]) => {
  sessionMessages.mockResolvedValue({
    ok: true,
    json: async () => ({ data: { messages, total: messages.length, hasMore: false } }),
  });
};

/** Opens the chat after its first turn, shows a second one live, then reads the saved chat. */
async function runSecondTurn(
  live: NormalizedMessage[],
  saved: NormalizedMessage[],
  firstTurnReadAgain = FIRST_TURN,
): Promise<string[]> {
  serve(FIRST_TURN);
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const { result } = renderHook(() => useSessionStore());
  const readSavedChat = () => act(async () => {
    await result.current.fetchFromServer('session-1', { limit: 20, offset: 0 });
  });

  await readSavedChat();
  act(() => {
    live.forEach((message) => result.current.appendRealtime('session-1', message));
  });
  serve([...firstTurnReadAgain, ...saved]);
  await readSavedChat();
  return result.current.getMessages('session-1').map((message) => message.id);
}

beforeEach(() => {
  sessionMessages.mockReset();
});

afterEach(() => {
  vi.resetModules();
});

describe('a second turn', () => {
  it('shows a reply once when it repeats the reply of the first turn', async () => {
    assert.deepEqual(
      await runSecondTurn(
        [row('local_1', '05.000', 'user', 'Say hello'), row('live-1', '06.000', 'assistant', 'Hello team.')],
        [row('saved-3', '05.020', 'user', 'Say hello'), row('saved-4', '05.021', 'assistant', 'Hello team.')],
      ),
      ['saved-1', 'saved-2', 'saved-3', 'saved-4'],
    );
  });

  it('shows every message once when the reply has several', async () => {
    assert.deepEqual(
      await runSecondTurn(
        [
          row('local_1', '05.000', 'user', 'Read the file'),
          row('live-1', '06.000', 'assistant', 'Let me check.'),
          row('live-2', '08.000', 'assistant', 'Found it.'),
        ],
        [
          row('saved-3', '05.020', 'user', 'Read the file'),
          row('saved-4', '05.021', 'assistant', 'Let me check.'),
          row('saved-5', '05.022', 'assistant', 'Found it.'),
        ],
      ),
      ['saved-1', 'saved-2', 'saved-3', 'saved-4', 'saved-5'],
    );
  });

  it('keeps a reply that is not saved yet, also when it repeats the one before', async () => {
    assert.deepEqual(
      await runSecondTurn(
        [row('local_1', '05.000', 'user', 'Say hello'), row('live-1', '06.000', 'assistant', 'Hello team.')],
        [row('saved-3', '05.020', 'user', 'Say hello')],
      ),
      ['saved-1', 'saved-2', 'saved-3', 'live-1'],
    );
  });

  // The page asked for the saved chat just before the second turn was saved. Four
  // seconds is within the clock difference allowed between a prompt and its saved copy.
  it.each([
    ['a finished reply', 'Hello team.', 'text'],
    ['a reply still being written', 'Hello', 'stream_delta'],
  ] as const)('does not take the first turn for the second when it repeats it: %s', async (_name, content, kind) => {
    const live = [
      row('local_1', '05.000', 'user', 'Say hello'),
      { ...row('live-1', '06.000', 'assistant', content), kind } as NormalizedMessage,
    ];
    assert.deepEqual(await runSecondTurn(live, []), ['saved-1', 'saved-2', 'local_1', 'live-1']);
  });

  it('recognises the first turn also when its messages are read under new ids', async () => {
    const live = [row('local_1', '05.000', 'user', 'Say hello'), row('live-1', '06.000', 'assistant', 'Hello team.')];
    const readAgain = FIRST_TURN.map((message) => ({ ...message, id: `${message.id}-again` }));
    assert.deepEqual(await runSecondTurn(live, [], readAgain), ['saved-1-again', 'saved-2-again', 'local_1', 'live-1']);
  });
});
