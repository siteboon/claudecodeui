import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express, { type NextFunction, type Request, type Response } from 'express';

import { AppError } from '@/shared/utils.js';

import { createAutoLearnRouter } from '../auto-learn.routes.js';

type Service = Parameters<typeof createAutoLearnRouter>[0];
type Call = (method: string, body?: unknown, subPath?: string) => Promise<{ status: number; json: any }>;

const STATUS = { enabled: false, providers: [] };
const WAITING = { proposals: [{ id: 'p-1', kind: 'instruction', text: 'Use pnpm.' }] };

/** Mounts the router the way server/index.ts does, over a service that records what it is asked. */
async function withAutoLearnApi(runTest: (call: Call, updates: unknown[]) => Promise<void>): Promise<void> {
  const updates: unknown[] = [];
  const service = {
    getStatus: async () => STATUS,
    update: async (update: unknown) => {
      updates.push(update);
      return { ...STATUS, enabled: true };
    },
    approveCodexHook: async () => {
      updates.push('approve-codex-hook');
      return { ...STATUS, enabled: true };
    },
  } as unknown as Service;
  const proposals = {
    list: async () => WAITING,
    count: async () => ({ count: 1 }),
    approve: async (id: string) => {
      updates.push(`approve ${id}`);
      return { proposals: [] };
    },
    dismiss: async (id: string) => {
      updates.push(`dismiss ${id}`);
      return { proposals: [] };
    },
  } as unknown as Parameters<typeof createAutoLearnRouter>[1];

  const app = express();
  app.use(express.json());
  app.use('/api/auto-learn', createAutoLearnRouter(service, proposals));
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof AppError) {
      res.status(error.statusCode).json({ success: false, error: { code: error.code, message: error.message } });
      return;
    }
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR' } });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/auto-learn`;

  const call: Call = async (method, body, subPath = '') => {
    const response = await fetch(`${url}${subPath}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, json: await response.json() };
  };

  try {
    await runTest(call, updates);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('GET returns the status and PUT passes a parsed change to the service', async () => {
  await withAutoLearnApi(async (call, updates) => {
    assert.deepEqual(await call('GET'), { status: 200, json: STATUS });

    const saved = await call('PUT', { enabled: true, learner: { provider: 'codex', model: ' gpt-6-luna ', extra: 1 }, extra: 1 });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.enabled, true);
    assert.deepEqual(updates, [{ enabled: true, learner: { provider: 'codex', model: 'gpt-6-luna' } }]);

    await call('PUT', { enabled: false });
    assert.deepEqual(updates[1], { enabled: false });
  });
});

test('POST codex-approval asks the service to approve the Codex hook', async () => {
  await withAutoLearnApi(async (call, updates) => {
    const approved = await call('POST', undefined, '/codex-approval');
    assert.equal(approved.status, 200);
    assert.equal(approved.json.enabled, true);
    assert.deepEqual(updates, ['approve-codex-hook']);
  });
});

test('the proposal routes list, count, approve and dismiss by id', async () => {
  await withAutoLearnApi(async (call, updates) => {
    assert.deepEqual(await call('GET', undefined, '/proposals'), { status: 200, json: WAITING });
    assert.deepEqual(await call('GET', undefined, '/proposals/count'), { status: 200, json: { count: 1 } });

    assert.deepEqual(await call('POST', undefined, '/proposals/p-1/approve'), { status: 200, json: { proposals: [] } });
    assert.deepEqual(await call('DELETE', undefined, '/proposals/p-2'), { status: 200, json: { proposals: [] } });
    assert.deepEqual(updates, ['approve p-1', 'dismiss p-2']);
  });
});

test('PUT refuses a change of the wrong shape before the service sees it', async () => {
  await withAutoLearnApi(async (call, updates) => {
    for (const body of [
      { enabled: 'yes' },
      { learner: 'haiku' },
      { learner: { provider: 'cursor', model: 'auto' } },
      { learner: { provider: 'claude', model: ' ' } },
      { learner: { provider: 'codex', model: 5 } },
    ]) {
      const refused = await call('PUT', body);
      assert.equal(refused.status, 400);
      assert.equal(refused.json.error.code, 'AUTO_LEARN_INVALID_INPUT');
    }
    assert.deepEqual(updates, []);
  });
});
