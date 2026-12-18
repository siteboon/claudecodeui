import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import { promptSuggestionStore, usePromptSuggestion } from '@/modules/chat/hooks/usePromptSuggestion';

/**
 * The server's copy is read when a session opens. A read that resolves after
 * something newer happened (a live suggestion, a send, a dismissal) must not
 * write the older value back.
 */

const SESSION_ID = 'session-stale-read';
const { sessionPromptSuggestion } = vi.hoisted(() => ({ sessionPromptSuggestion: vi.fn() }));

vi.mock('@/shared/api', () => ({
  api: { providers: { sessionPromptSuggestion, dismissSessionPromptSuggestion: vi.fn(async () => ({ ok: true })) } },
}));

beforeEach(() => {
  promptSuggestionStore.set(SESSION_ID, null);
  sessionPromptSuggestion.mockReset();
});

const deferredRead = () => {
  let resolve: (text: string | null) => void = () => {};
  sessionPromptSuggestion.mockReturnValue(new Promise((done) => {
    resolve = (text) => done({ ok: true, json: async () => ({ success: true, data: { suggestion: text } }) });
  }));
  return (text: string | null) => resolve(text);
};

test('a late read does not bring back a suggestion the reader already sent past', async () => {
  const finishRead = deferredRead();
  const view = renderHook(() => usePromptSuggestion(SESSION_ID, true));

  // The reader sends before the read answers: the old suggestion is stale.
  act(() => { view.result.current.clear(); });
  await act(async () => { finishRead('Old suggestion'); await Promise.resolve(); });

  assert.equal(view.result.current.suggestion, null);
});

test('a late read does not overwrite a newer live suggestion', async () => {
  const finishRead = deferredRead();
  const view = renderHook(() => usePromptSuggestion(SESSION_ID, true));

  act(() => { promptSuggestionStore.set(SESSION_ID, 'Live one'); });
  await act(async () => { finishRead('Older one'); await Promise.resolve(); });

  assert.equal(view.result.current.suggestion, 'Live one');
});

test('a disabled hook neither reads nor shows a suggestion', async () => {
  const view = renderHook(() => usePromptSuggestion(SESSION_ID, false));
  act(() => { promptSuggestionStore.set(SESSION_ID, 'Hidden'); });
  assert.equal(view.result.current.suggestion, null);
  assert.equal(sessionPromptSuggestion.mock.calls.length, 0);
});
