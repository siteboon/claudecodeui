import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  codexAppServer,
  listCodexHooks,
  trustCodexHook,
} from '@/modules/providers/list/codex/codex-app-server.client.js';

/**
 * Hook trust goes through two app-server requests: `hooks/list` for Codex's
 * own inventory, and `config/batchWrite` for the approval, the same write
 * Codex's `/hooks` screen makes. These run against a fake app-server — a node
 * script speaking newline-delimited JSON-RPC that records every request —
 * installed through `codexAppServer.resolveCommand`, so no real Codex starts.
 *
 * Shapes follow the protocol generated from Codex 0.173.0
 * (`v2/HooksListParams`, `v2/HooksListResponse`, `v2/ConfigBatchWriteParams`).
 */

type Mode = 'answer' | 'no-such-method';

function fakeAppServerSource(mode: Mode, log: string): string {
  return `
const fs = require('node:fs');
const readline = require('node:readline');
setTimeout(() => process.exit(0), 15000);
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(log)}, line + '\\n');
  if (message.id === undefined) return;
  if (message.method === 'initialize') {
    send({ jsonrpc: '2.0', id: message.id, result: {} });
  } else if (${JSON.stringify(mode)} === 'no-such-method') {
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unknown method ' + message.method } });
  } else if (message.method === 'hooks/list') {
    send({ jsonrpc: '2.0', id: message.id, result: { data: [{
      cwd: message.params.cwds[0],
      warnings: [],
      errors: [],
      hooks: [
        { key: '/home/user/.codex/hooks.json:stop:0:0', currentHash: 'sha256:aa', trustStatus: 'untrusted', eventName: 'stop', sourcePath: '/home/user/.codex/hooks.json', source: 'user', enabled: true, displayOrder: 0 },
        { key: '/home/user/.codex/hooks.json:session_start:0:0', currentHash: 'sha256:bb', trustStatus: 'trusted', eventName: 'sessionStart', sourcePath: '/home/user/.codex/hooks.json', source: 'user', enabled: true, displayOrder: 1 },
        { key: 7, note: 'an entry this client cannot read is left out' },
      ],
    }] } });
  } else if (message.method === 'config/batchWrite') {
    send({ jsonrpc: '2.0', id: message.id, result: { status: 'ok', version: 'v2', filePath: '/home/user/.codex/config.toml' } });
  }
});
`;
}

async function withFakeAppServer(mode: Mode, runTest: (readRequests: () => Promise<any[]>) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-hook-trust-'));
  const scriptPath = path.join(directory, 'fake-app-server.cjs');
  const logPath = path.join(directory, 'requests.jsonl');
  await writeFile(scriptPath, fakeAppServerSource(mode, logPath));
  const originalResolveCommand = codexAppServer.resolveCommand;
  // The fake is started as `node <script> app-server`; it ignores the argument.
  codexAppServer.resolveCommand = () => ({ command: process.execPath, args: [scriptPath], env: process.env });
  try {
    await runTest(async () => (
      (await readFile(logPath, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line))
        .filter((request) => request.method !== 'initialize' && request.method !== 'initialized')
    ));
  } finally {
    codexAppServer.resolveCommand = originalResolveCommand;
    await rm(directory, { recursive: true, force: true });
  }
}

test('listCodexHooks asks for one directory and returns the hooks it can read', async () => {
  await withFakeAppServer('answer', async (readRequests) => {
    const hooks = await listCodexHooks('/home/user/.codex');

    assert.deepEqual(hooks, [
      { key: '/home/user/.codex/hooks.json:stop:0:0', currentHash: 'sha256:aa', trustStatus: 'untrusted', eventName: 'stop', sourcePath: '/home/user/.codex/hooks.json' },
      { key: '/home/user/.codex/hooks.json:session_start:0:0', currentHash: 'sha256:bb', trustStatus: 'trusted', eventName: 'sessionStart', sourcePath: '/home/user/.codex/hooks.json' },
    ]);
    const [request] = await readRequests();
    assert.equal(request.method, 'hooks/list');
    assert.deepEqual(request.params, { cwds: ['/home/user/.codex'] });
  });
});

test('trustCodexHook writes the hook\'s hash under hooks.state, as Codex\'s own review screen does', async () => {
  await withFakeAppServer('answer', async (readRequests) => {
    await trustCodexHook({ key: '/home/user/.codex/hooks.json:stop:0:0', currentHash: 'sha256:aa' });

    const [request] = await readRequests();
    assert.equal(request.method, 'config/batchWrite');
    assert.deepEqual(request.params, {
      edits: [{
        keyPath: 'hooks.state',
        value: { '/home/user/.codex/hooks.json:stop:0:0': { trusted_hash: 'sha256:aa' } },
        mergeStrategy: 'upsert',
      }],
      filePath: null,
      expectedVersion: null,
      reloadUserConfig: true,
    });
  });
});

test('a Codex without these requests rejects, and the caller decides what to show', async () => {
  await withFakeAppServer('no-such-method', async () => {
    await assert.rejects(listCodexHooks('/home/user/.codex'), { code: 'CODEX_APP_SERVER_ERROR' });
    await assert.rejects(
      trustCodexHook({ key: 'k', currentHash: 'h' }),
      { code: 'CODEX_APP_SERVER_ERROR' },
    );
  });
});
