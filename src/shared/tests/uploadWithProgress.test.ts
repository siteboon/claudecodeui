import assert from 'node:assert/strict';

import { afterEach, beforeEach, test, vi } from 'vitest';

/**
 * Chat attachments are sent when the message is sent, and a large file used to
 * leave the composer looking frozen: fetch reports no upload progress. With a
 * progress handler `api.assets.uploadFiles` goes through XMLHttpRequest, and
 * must still behave like `authenticatedFetch` for everything else.
 */

const makeToken = (payload: Record<string, unknown>) => {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(payload)}.signature`;
};
const liveToken = (offset = 0) => {
  const now = Math.floor(Date.now() / 1000) + offset;
  return makeToken({ iat: now, exp: now + 600 });
};

type Listener = ((event: { loaded: number; total: number; lengthComputable: boolean }) => void) | null;

class FakeXhr {
  static last: FakeXhr | null = null;
  method = '';
  url = '';
  headers: Record<string, string> = {};
  body: unknown = null;
  responseType = '';
  status = 0;
  statusText = '';
  response: ArrayBuffer | null = null;
  responseHeaders = '';
  upload: { onprogress: Listener } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  ontimeout: (() => void) | null = null;

  constructor() { FakeXhr.last = this; }
  open(method: string, url: string) { this.method = method; this.url = url; }
  setRequestHeader(name: string, value: string) { this.headers[name] = value; }
  send(body: unknown) { this.body = body; }
  getAllResponseHeaders() { return this.responseHeaders; }

  answer(status: number, body: string, headers: Record<string, string>) {
    this.status = status;
    this.response = new TextEncoder().encode(body).buffer as ArrayBuffer;
    this.responseHeaders = Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join('\r\n');
    this.onload?.();
  }
}

const loadApi = async () => {
  vi.stubEnv('VITE_IS_PLATFORM', 'false');
  vi.resetModules();
  return (await import('@/shared/api')).api;
};

beforeEach(() => {
  localStorage.clear();
  FakeXhr.last = null;
  vi.stubGlobal('XMLHttpRequest', FakeXhr);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test('an upload with a progress handler reports the bytes sent and answers like fetch', async () => {
  const token = liveToken();
  localStorage.setItem('auth-token', token);
  const api = await loadApi();
  const progress: Array<[number, number]> = [];
  const body = new FormData();

  const pending = api.assets.uploadFiles(body, 'request-1', (sent, total) => progress.push([sent, total]));
  const xhr = FakeXhr.last;
  assert.ok(xhr);
  assert.equal(xhr.method, 'POST');
  assert.equal(xhr.url, '/api/assets/files');
  assert.equal(xhr.headers.Authorization, `Bearer ${token}`);
  assert.equal(xhr.headers['X-Upload-Request-ID'], 'request-1');
  assert.equal(xhr.body, body);

  xhr.upload.onprogress?.({ loaded: 1024, total: 4096, lengthComputable: true });
  xhr.upload.onprogress?.({ loaded: 4096, total: 4096, lengthComputable: true });
  xhr.answer(200, '{"attachments":[]}', { 'X-Upload-Request-ID': 'request-1', 'Content-Type': 'application/json' });
  const response = await pending;

  assert.deepEqual(progress, [[1024, 4096], [4096, 4096]]);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('X-Upload-Request-ID'), 'request-1');
  assert.deepEqual(await response.json(), { attachments: [] });
});

test('the upload stores a refreshed token, as every authenticated request does', async () => {
  localStorage.setItem('auth-token', liveToken());
  const api = await loadApi();
  const refreshed = liveToken(60);

  const pending = api.assets.uploadFiles(new FormData(), undefined, () => {});
  FakeXhr.last?.answer(200, '{}', { 'X-Refreshed-Token': refreshed });
  await pending;

  assert.equal(localStorage.getItem('auth-token'), refreshed);
});

test('a failing token write still settles the upload, as it does for fetch', async () => {
  localStorage.setItem('auth-token', liveToken());
  const api = await loadApi();
  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('quota exceeded', 'QuotaExceededError');
  });
  try {
    const pending = api.assets.uploadFiles(new FormData(), undefined, () => {});
    try {
      FakeXhr.last?.answer(200, '{}', { 'X-Refreshed-Token': liveToken(60) });
    } catch {
      // Before the fix the error escaped the load handler (and the promise hung).
    }
    const outcome = await Promise.race([
      pending.then(() => 'resolved', () => 'rejected'),
      new Promise((done) => { setTimeout(() => done('pending'), 50); }),
    ]);
    assert.equal(outcome, 'rejected');
  } finally {
    setItem.mockRestore();
  }
});

test('an HTTP error is an answer and a dropped connection is a rejection', async () => {
  const api = await loadApi();

  const refused = api.assets.uploadFiles(new FormData(), undefined, () => {});
  FakeXhr.last?.answer(413, '{"error":"too large"}', {});
  assert.equal((await refused).status, 413);

  const dropped = api.assets.uploadFiles(new FormData(), undefined, () => {});
  FakeXhr.last?.onerror?.();
  await assert.rejects(dropped, TypeError);
});

test('without a progress handler the upload still goes through fetch', async () => {
  const api = await loadApi();
  const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);

  await api.assets.uploadFiles(new FormData(), 'request-2');

  assert.equal(fetchMock.mock.calls.length, 1);
  assert.equal(FakeXhr.last, null);
});
