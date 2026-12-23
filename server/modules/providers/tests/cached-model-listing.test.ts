import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CachedModelListing,
  MODEL_LISTING_CACHE_TTL_MS,
  MODEL_LISTING_EMPTY_CACHE_TTL_MS,
} from '@/modules/providers/shared/models/cached-model-listing.js';

/** A listing call the test settles by hand, counting how often it was made. */
function deferredLister() {
  const calls: Array<{ resolve: (value: string[]) => void; reject: (error: Error) => void }> = [];
  const list = () => new Promise<string[]>((resolve, reject) => { calls.push({ resolve, reject }); });
  return { list, calls };
}

const flush = () => new Promise<void>((resolve) => { setImmediate(resolve); });

test('concurrent first reads share one listing call and wait for it', async () => {
  const lister = deferredLister();
  const cache = new CachedModelListing(lister.list, () => 0);

  const first = cache.read();
  const second = cache.read();
  assert.equal(lister.calls.length, 1);
  lister.calls[0]!.resolve(['a', 'b']);
  assert.deepEqual(await first, ['a', 'b']);
  assert.deepEqual(await second, ['a', 'b']);
});

test('a stale read answers at once and refreshes in the background', async () => {
  const lister = deferredLister();
  let clock = 0;
  const cache = new CachedModelListing(lister.list, () => clock);
  const initial = cache.read();
  lister.calls[0]!.resolve(['old']);
  await initial;

  clock = MODEL_LISTING_CACHE_TTL_MS - 1;
  assert.deepEqual(await cache.read(), ['old']);
  assert.equal(lister.calls.length, 1, 'still fresh');

  clock = MODEL_LISTING_CACHE_TTL_MS;
  assert.deepEqual(await cache.read(), ['old'], 'served without waiting for the refresh');
  assert.equal(lister.calls.length, 2);
  lister.calls[1]!.resolve(['new']);
  await flush();
  assert.deepEqual(await cache.read(), ['new']);
});

test('a failed or empty refresh keeps the last listing and retries after the short interval', async () => {
  const lister = deferredLister();
  let clock = 0;
  const cache = new CachedModelListing(lister.list, () => clock);
  const initial = cache.read();
  lister.calls[0]!.resolve(['kept']);
  await initial;

  clock = MODEL_LISTING_CACHE_TTL_MS;
  await cache.read();
  lister.calls[1]!.reject(new Error('cli failed'));
  await flush();
  assert.deepEqual(await cache.read(), ['kept'], 'a failure does not clear the listing');
  assert.equal(lister.calls.length, 2, 'and is not retried at once');

  clock += MODEL_LISTING_EMPTY_CACHE_TTL_MS - 1;
  await cache.read();
  assert.equal(lister.calls.length, 2, 'nor before the retry interval');

  clock += 1;
  assert.deepEqual(await cache.read(), ['kept']);
  assert.equal(lister.calls.length, 3, 'retried after thirty seconds, not five minutes');
  lister.calls[2]!.resolve([]);
  await flush();
  assert.deepEqual(await cache.read(), ['kept'], 'an empty listing does not clear it either');

  clock += MODEL_LISTING_EMPTY_CACHE_TTL_MS;
  await cache.read();
  lister.calls[3]!.resolve(['recovered']);
  await flush();
  assert.deepEqual(await cache.read(), ['recovered']);
});

test('a first listing that fails reports nothing so callers use their catalog', async () => {
  const lister = deferredLister();
  const listed: string[][] = [];
  const cache = new CachedModelListing(lister.list, () => 0, (value) => listed.push(value));
  const first = cache.read();
  lister.calls[0]!.reject(new Error('signed out'));
  assert.equal(await first, undefined);
  assert.deepEqual(listed, [], 'onListed only sees non-empty listings');
});
