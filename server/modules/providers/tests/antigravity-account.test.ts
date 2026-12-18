import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import {
  getAntigravityAccount,
  resetAntigravityAccountCache,
} from '@/modules/providers/list/antigravity/antigravity-account.js';
import { antigravityModelCache } from '@/modules/providers/list/antigravity/antigravity-model-cache.js';

type Frame = { id?: number | string; method?: string; params?: unknown };
type Reply = { result?: unknown; error?: { code: number; message: string } };

/** A fake `agy acp` that answers each request with `answer(method)`. */
function fakeAgent(answer: (method: string) => Reply) {
  const calls: string[] = [];
  let spawns = 0;
  const spawnProcess = () => {
    spawns += 1;
    const child = new EventEmitter() as ChildProcess;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    Object.assign(child, {
      stdin,
      stdout,
      stderr: new PassThrough(),
      exitCode: null,
      kill: () => {
        setImmediate(() => child.emit('exit', 0, null));
        return true;
      },
    });
    readline.createInterface({ input: stdin }).on('line', (line) => {
      const frame = JSON.parse(line) as Frame;
      if (frame.id === undefined || !frame.method) return;
      calls.push(frame.method);
      stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: frame.id, ...answer(frame.method) })}\n`);
    });
    return child;
  };
  return { spawnProcess, calls, spawns: () => spawns };
}

/** Tests never touch the real agy's saved conversations. */
const noDelete = async () => undefined;

const signedIn = (method: string): Reply => {
  if (method === 'initialize') {
    return { result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } };
  }
  if (method === 'session/new') {
    return {
      result: {
        sessionId: 'probe-1',
        models: {
          availableModels: [{ modelId: 'gemini-9-probe-high', name: 'Gemini 9 Probe (High)' }],
          currentModelId: 'gemini-9-probe-high',
        },
        _meta: { antigravity: { tier: { name: 'Google AI Pro', id: 'g1-pro-tier' } } },
      },
    };
  }
  return { result: null };
};

test('a signed-in agent reports its plan, refreshes models, and closes the probe session', async () => {
  resetAntigravityAccountCache();
  const agent = fakeAgent(signedIn);
  const account = await getAntigravityAccount({ force: true }, { spawnProcess: agent.spawnProcess, deleteConversation: noDelete });
  assert.deepEqual(account, { authenticated: true, tier: 'Google AI Pro', error: null });
  assert.deepEqual(agent.calls, ['initialize', 'session/new', 'session/close']);
  assert.equal(antigravityModelCache.get().DEFAULT, 'gemini-9-probe-high');
});

test('a session/new auth error reads as signed out, with a short cache', async () => {
  resetAntigravityAccountCache();
  let clock = 1_000;
  const agent = fakeAgent((method) => (method === 'session/new'
    ? { error: { code: -32000, message: 'You are not logged into Antigravity.' } }
    : signedIn(method)));
  const deps = { spawnProcess: agent.spawnProcess, now: () => clock, deleteConversation: noDelete };
  const account = await getAntigravityAccount({}, deps);
  assert.equal(account.authenticated, false);
  assert.equal(account.error, 'Not signed in; run agy and sign in first');
  clock += 5_000;
  await getAntigravityAccount({}, deps);
  assert.equal(agent.spawns(), 1, 'a signed-out result is reused within its short cache');
  clock += 20_000;
  await getAntigravityAccount({}, deps);
  assert.equal(agent.spawns(), 2, 'and probed again once it expires');
});

test('concurrent callers share one probe, and a signed-in result is cached', async () => {
  resetAntigravityAccountCache();
  const agent = fakeAgent(signedIn);
  const deps = { spawnProcess: agent.spawnProcess, now: () => 0, deleteConversation: noDelete };
  const [a, b] = await Promise.all([getAntigravityAccount({}, deps), getAntigravityAccount({}, deps)]);
  assert.equal(a, b);
  await getAntigravityAccount({}, deps);
  assert.equal(agent.spawns(), 1);
});

test('the probe deletes its own saved conversation after the agent exits, and only when one was created', async () => {
  resetAntigravityAccountCache();
  const deleted: string[] = [];
  const deleteConversation = async (id: string) => {
    deleted.push(id);
  };
  const agent = fakeAgent(signedIn);
  const account = await getAntigravityAccount({ force: true }, { spawnProcess: agent.spawnProcess, deleteConversation });
  assert.equal(account.authenticated, true);
  assert.deepEqual(deleted, ['probe-1']);

  // A signed-out agent created no session, so there is nothing to delete.
  resetAntigravityAccountCache();
  const signedOut = fakeAgent((method) => (method === 'session/new'
    ? { error: { code: -32000, message: 'Authentication required' } }
    : signedIn(method)));
  await getAntigravityAccount({ force: true }, { spawnProcess: signedOut.spawnProcess, deleteConversation });
  assert.deepEqual(deleted, ['probe-1']);

  // A failed delete does not fail the probe.
  resetAntigravityAccountCache();
  const again = await getAntigravityAccount({ force: true }, {
    spawnProcess: fakeAgent(signedIn).spawnProcess,
    deleteConversation: async () => {
      throw new Error('agy busy');
    },
  });
  assert.equal(again.authenticated, true);
});
