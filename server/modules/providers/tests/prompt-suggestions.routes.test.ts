import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express, { type NextFunction, type Request, type Response } from 'express';

import providerRouter from '@/modules/providers/provider.routes.js';
import { promptSuggestionsService } from '@/modules/providers/services/prompt-suggestions.service.js';
import { AppError } from '@/shared/utils.js';

const SESSION_ID = 'prompt-suggestion-routes-session';

/** The `data` of an API success envelope. */
const dataOf = async (pending: Promise<globalThis.Response>) => ((await (await pending).json()) as { data: unknown }).data;

async function withProviderServer(run: (baseUrl: string) => Promise<void>): Promise<void> {
  const app = express().use(express.json()).use('/api/providers', providerRouter);
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof AppError) {
      res.status(error.statusCode).json({ success: false, error: { code: error.code, message: error.message } });
      return;
    }
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR' } });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    promptSuggestionsService.clear(SESSION_ID);
    await new Promise<void>((resolve, reject) => { server.close((error) => error ? reject(error) : resolve()); });
  }
}

test('a session\'s prompt suggestion can be read and dismissed', async () => {
  await withProviderServer(async (baseUrl) => {
    const url = `${baseUrl}/api/providers/sessions/${SESSION_ID}/prompt-suggestion`;
    assert.deepEqual(await dataOf(fetch(url)), { suggestion: null, pending: false });

    const wait = promptSuggestionsService.markPending(SESSION_ID);
    assert.deepEqual(await dataOf(fetch(url)), { suggestion: null, pending: true });

    // What the runtime does when the suggestion arrives.
    promptSuggestionsService.set(SESSION_ID, 'Run the tests');
    promptSuggestionsService.clearPending(SESSION_ID, wait);
    assert.deepEqual(await dataOf(fetch(url)), { suggestion: 'Run the tests', pending: false });

    assert.deepEqual(await dataOf(fetch(url, { method: 'DELETE' })), { cleared: true });
    assert.deepEqual(await dataOf(fetch(url)), { suggestion: null, pending: false });
    assert.deepEqual(await dataOf(fetch(url, { method: 'DELETE' })), { cleared: false });
  });
});

test('a dismissal names its suggestion, so a newer one survives a late DELETE', async () => {
  await withProviderServer(async (baseUrl) => {
    const url = `${baseUrl}/api/providers/sessions/${SESSION_ID}/prompt-suggestion`;
    promptSuggestionsService.set(SESSION_ID, 'Newer');

    // Another device dismissed the suggestion it showed before this one came.
    assert.deepEqual(await dataOf(fetch(`${url}?text=${encodeURIComponent('Older')}`, { method: 'DELETE' })), { cleared: false });
    assert.deepEqual(await dataOf(fetch(url)), { suggestion: 'Newer', pending: false });

    assert.deepEqual(await dataOf(fetch(`${url}?text=${encodeURIComponent('Newer')}`, { method: 'DELETE' })), { cleared: true });
    assert.deepEqual(await dataOf(fetch(url)), { suggestion: null, pending: false });
  });
});

test('a malformed session id is rejected', async () => {
  await withProviderServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/providers/sessions/${encodeURIComponent('../x')}/prompt-suggestion`);
    assert.equal(response.status >= 400 && response.status < 500, true);
  });
});
