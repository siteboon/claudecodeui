import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { test } from 'vitest';

import { useAttachmentUploadProgress } from '@/modules/chat/hooks/useAttachmentUploadProgress';
import type { UploadProgressHandler } from '@/shared/api';

/**
 * Each chat shows its own upload. Within one the bar belongs to the newest: an
 * older one finishing or reporting bytes must not clear or overwrite it.
 */

const MB = 1024 * 1024;

const deferredUpload = () => {
  let finish: () => void = () => {};
  let report: UploadProgressHandler = () => {};
  const start = (onProgress?: UploadProgressHandler) => {
    report = onProgress ?? (() => {});
    return new Promise<string>((done) => { finish = () => done('ok'); });
  };
  return { start, finish: () => finish(), report: (sent: number, total: number) => report(sent, total) };
};

test('an older upload finishing leaves the newer upload\'s bar alone', async () => {
  const { result } = renderHook(() => useAttachmentUploadProgress('chat-a', 256 * 1024));
  const first = deferredUpload();
  const second = deferredUpload();

  let firstDone: Promise<string> = Promise.resolve('');
  act(() => { firstDone = result.current.track(4 * MB, first.start); });
  act(() => { void result.current.track(6 * MB, second.start); });
  act(() => { second.report(6 * MB, 6 * MB); });

  // The first upload reports late and then finishes.
  act(() => { first.report(1 * MB, 4 * MB); });
  await act(async () => { first.finish(); await firstDone; });

  assert.deepEqual(result.current.progress, { sent: 6 * MB, total: 6 * MB });
});

test('the bar goes away when its own upload finishes', async () => {
  const { result } = renderHook(() => useAttachmentUploadProgress('chat-a', 256 * 1024));
  const upload = deferredUpload();

  let done: Promise<string> = Promise.resolve('');
  act(() => { done = result.current.track(4 * MB, upload.start); });
  assert.deepEqual(result.current.progress, { sent: 0, total: 4 * MB });
  await act(async () => { upload.finish(); await done; });

  assert.equal(result.current.progress, null);
});

test('a small upload shows no bar', async () => {
  const { result } = renderHook(() => useAttachmentUploadProgress('chat-a', 256 * 1024));
  const upload = deferredUpload();
  act(() => { void result.current.track(1024, upload.start); });
  assert.equal(result.current.progress, null);
});

test('an upload shows in the chat it was started in, and is still there on return', async () => {
  const { result, rerender } = renderHook(
    ({ scope }) => useAttachmentUploadProgress(scope, 256 * 1024),
    { initialProps: { scope: 'chat-a' } },
  );
  const first = deferredUpload();
  const second = deferredUpload();
  let firstDone: Promise<string> = Promise.resolve('');
  act(() => { firstDone = result.current.track(4 * MB, first.start); });

  rerender({ scope: 'chat-b' });
  assert.equal(result.current.progress, null);
  act(() => { void result.current.track(6 * MB, second.start); });
  act(() => { first.report(1 * MB, 4 * MB); });
  assert.deepEqual(result.current.progress, { sent: 0, total: 6 * MB });

  rerender({ scope: 'chat-a' });
  assert.deepEqual(result.current.progress, { sent: 1 * MB, total: 4 * MB });
  await act(async () => { first.finish(); await firstDone; });
  assert.equal(result.current.progress, null);

  rerender({ scope: 'chat-b' });
  assert.deepEqual(result.current.progress, { sent: 0, total: 6 * MB });
});
