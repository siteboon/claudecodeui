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
const { sessionPromptSuggestion, dismissSessionPromptSuggestion } = vi.hoisted(() => ({
  sessionPromptSuggestion: vi.fn(),
  dismissSessionPromptSuggestion: vi.fn(async () => ({ ok: true })),
}));

vi.mock('@/shared/api', () => ({
  api: { providers: { sessionPromptSuggestion, dismissSessionPromptSuggestion } },
}));

beforeEach(() => {
  promptSuggestionStore.set(SESSION_ID, null);
  sessionPromptSuggestion.mockReset();
  dismissSessionPromptSuggestion.mockReset();
  dismissSessionPromptSuggestion.mockResolvedValue({ ok: true });
});

const answer = (suggestion: string | null, pending = false) => Promise.resolve({
  ok: true,
  json: async () => ({ success: true, data: { suggestion, pending } }),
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

test('a read that finds the suggestion still on its way asks again', async () => {
  vi.useFakeTimers();
  try {
    sessionPromptSuggestion
      .mockReturnValueOnce(answer(null, true))
      .mockReturnValueOnce(answer('It arrived'));
    const view = renderHook(() => usePromptSuggestion(SESSION_ID, true));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    assert.equal(view.result.current.suggestion, null);

    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    assert.equal(view.result.current.suggestion, 'It arrived');
    assert.equal(sessionPromptSuggestion.mock.calls.length, 2);
  } finally {
    vi.useRealTimers();
  }
});

test('a read that overtakes a pending dismissal does not bring the suggestion back', async () => {
  let finishDelete: () => void = () => {};
  dismissSessionPromptSuggestion.mockReturnValue(new Promise((done) => { finishDelete = () => done({ ok: true }); }));
  promptSuggestionStore.set(SESSION_ID, 'Dismiss me');
  sessionPromptSuggestion.mockReturnValue(answer(null));
  const first = renderHook(() => usePromptSuggestion(SESSION_ID, true));
  act(() => { first.result.current.dismiss(); });

  // The reader reopens the session while the DELETE is still in flight.
  sessionPromptSuggestion.mockReturnValue(answer('Dismiss me'));
  const reopened = renderHook(() => usePromptSuggestion(SESSION_ID, true));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  assert.equal(reopened.result.current.suggestion, null);

  await act(async () => { finishDelete(); await Promise.resolve(); });
});

test('a read that started during a dismissal and answers after it does not bring the suggestion back', async () => {
  let finishDelete: () => void = () => {};
  dismissSessionPromptSuggestion.mockReturnValue(new Promise((done) => { finishDelete = () => done({ ok: true }); }));
  promptSuggestionStore.set(SESSION_ID, 'Dismiss me');
  sessionPromptSuggestion.mockReturnValue(answer(null));
  const first = renderHook(() => usePromptSuggestion(SESSION_ID, true));
  await act(async () => { await Promise.resolve(); });
  act(() => { first.result.current.dismiss(); });

  // The reader reopens the session: the read sees the old value on the server,
  // but its answer only arrives once the DELETE has settled.
  const finishRead = deferredRead();
  const reopened = renderHook(() => usePromptSuggestion(SESSION_ID, true));
  await act(async () => { finishDelete(); await Promise.resolve(); await Promise.resolve(); });
  await act(async () => { finishRead('Dismiss me'); await Promise.resolve(); await Promise.resolve(); });

  assert.equal(reopened.result.current.suggestion, null);
});

test('the server\'s empty answer clears a suggestion dismissed elsewhere', async () => {
  // Another device dismissed it while this page was offline.
  promptSuggestionStore.set(SESSION_ID, 'Stale here');
  sessionPromptSuggestion.mockReturnValue(answer(null));
  const view = renderHook(() => usePromptSuggestion(SESSION_ID, true));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });

  assert.equal(view.result.current.suggestion, null);
});

test('an empty pending answer clears a stale suggestion and still asks again', async () => {
  vi.useFakeTimers();
  try {
    promptSuggestionStore.set(SESSION_ID, 'Stale here');
    sessionPromptSuggestion
      .mockReturnValueOnce(answer(null, true))
      .mockReturnValueOnce(answer('Fresh one'));
    const view = renderHook(() => usePromptSuggestion(SESSION_ID, true));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    assert.equal(view.result.current.suggestion, null);

    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    assert.equal(view.result.current.suggestion, 'Fresh one');
  } finally {
    vi.useRealTimers();
  }
});

test('a dismissal names the suggestion it dismisses', async () => {
  promptSuggestionStore.set(SESSION_ID, 'Run the tests');
  sessionPromptSuggestion.mockReturnValue(answer('Run the tests'));
  const view = renderHook(() => usePromptSuggestion(SESSION_ID, true));
  act(() => { view.result.current.dismiss(); });
  await act(async () => { await Promise.resolve(); });

  // The server keeps a newer suggestion that arrived meanwhile.
  assert.deepEqual(dismissSessionPromptSuggestion.mock.calls[0], [SESSION_ID, 'Run the tests']);
});
