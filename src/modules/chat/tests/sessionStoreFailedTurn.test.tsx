import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import type { NormalizedMessage } from '@/shared/types';

/**
 * A turn that fails is reported twice: live, when it happens, and by the
 * transcript once the provider has recorded why. The two rows carry different
 * ids, so the store has to recognise them as one failure.
 */

const sessionMessages = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionMessages: (...args: unknown[]) => sessionMessages(...args),
    },
  },
}));

const NOT_OFFERED = "The 'gpt-5.6-sol' model is not supported when using Codex with a ChatGPT account.";

const row = (id: string, second: number, fields: Partial<NormalizedMessage>): NormalizedMessage => ({
  id,
  provider: 'codex',
  sessionId: 'session-1',
  timestamp: `2026-12-28T16:42:0${second}.000Z`,
  ...fields,
} as NormalizedMessage);

const prompt = (id: string, second: number, content: string) => row(id, second, { kind: 'text', role: 'user', content });
const failure = (id: string, second: number) => row(id, second, { kind: 'error', content: NOT_OFFERED });

const FIRST_TURN = [prompt('server-1', 1, 'Hey'), failure('server-2', 2)];
const BOTH_TURNS = [...FIRST_TURN, prompt('server-3', 3, 'Hu'), failure('server-4', 4)];

const serve = (messages: NormalizedMessage[]) => {
  sessionMessages.mockResolvedValue({
    ok: true,
    json: async () => ({ data: { messages, total: messages.length, hasMore: false } }),
  });
};

beforeEach(() => {
  sessionMessages.mockReset();
});

afterEach(() => {
  vi.resetModules();
});

describe('a failed turn', () => {
  it('is shown once after the transcript records it', async () => {
    serve(FIRST_TURN);
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { result } = renderHook(() => useSessionStore());
    await act(async () => {
      await result.current.fetchFromServer('session-1', { limit: 20, offset: 0 });
    });

    // The second turn fails with the same words as the first. Its live row
    // must stay until the transcript holds that turn's own failure.
    act(() => {
      result.current.appendRealtime('session-1', prompt('local_1', 3, 'Hu'));
      result.current.appendRealtime('session-1', failure('live-2', 4));
    });
    await act(async () => {
      await result.current.fetchFromServer('session-1', { limit: 20, offset: 0 });
    });
    assert.deepEqual(
      result.current.getMessages('session-1').map((message) => message.id),
      ['server-1', 'server-2', 'local_1', 'live-2'],
    );

    serve(BOTH_TURNS);
    await act(async () => {
      await result.current.fetchFromServer('session-1', { limit: 20, offset: 0 });
    });
    assert.deepEqual(
      result.current.getMessages('session-1').map((message) => message.id),
      ['server-1', 'server-2', 'server-3', 'server-4'],
    );
  });
});
