import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

import express from 'express';

/**
 * Drives the real module: routes, database and a real child process. `gh` is
 * a script that logs its arguments and answers like the CLI does, and the only
 * thing on PATH, so a GitHub login on the machine running this is never used.
 *
 * The module is imported only once the environment is pinned: IS_PLATFORM is
 * read when shared/utils loads, and the database opens on first use.
 */
const FAKE_GH = `#!/bin/sh
echo "$*" >> "\${0%/*}/calls.log"
case "$*" in
  *"--method PUT"*) exit 0 ;;
  *user/starred*) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
  *) echo octocat ;;
esac
`;

const ENVIRONMENT_KEYS = ['DATABASE_PATH', 'PATH', 'VITE_IS_PLATFORM'] as const;
const savedEnvironment = Object.fromEntries(ENVIRONMENT_KEYS.map((key) => [key, process.env[key]]));

let directory: string;
let closeServer: () => Promise<void>;
let closeConnection: () => void;
let post: (route: string) => Promise<unknown>;

before(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'star-prompt-integration-'));
  const databasePath = path.join(directory, 'auth.db');
  // An existing file, so the database is never seeded from a legacy install-directory copy.
  await writeFile(databasePath, '');
  const binDirectory = path.join(directory, 'bin');
  await mkdir(binDirectory);
  await writeFile(path.join(binDirectory, 'gh'), FAKE_GH);
  await chmod(path.join(binDirectory, 'gh'), 0o755);
  process.env.DATABASE_PATH = databasePath;
  process.env.PATH = binDirectory;
  delete process.env.VITE_IS_PLATFORM;

  const database = await import('@/modules/database/index.js');
  closeConnection = database.closeConnection;
  await database.initializeDatabase();
  for (let index = 0; index < 10; index += 1) {
    database.sessionsDb.createAppSession(`app-${index}`, 'claude', '/workspace/demo');
    database.sessionsDb.assignProviderSessionId(`app-${index}`, `provider-${index}`);
  }

  const { starPromptRoutes } = await import('../index.js');
  const server = express().use('/api/star-prompt', starPromptRoutes).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  closeServer = () => new Promise((resolve) => { server.close(() => resolve()); });
  post = async (route) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/star-prompt/${route}`, { method: 'POST' });
    assert.equal(response.status, 200);
    return response.json();
  };
});

after(async () => {
  await closeServer?.();
  closeConnection?.();
  for (const key of ENVIRONMENT_KEYS) {
    if (savedEnvironment[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnvironment[key];
  }
  await rm(directory, { recursive: true, force: true });
});

test('the prompt is handed out once, and a click stars through gh', {
  skip: process.platform === 'win32' ? 'the fake gh is a shell script' : false,
}, async () => {
  assert.deepEqual(await post('claim'), {
    success: true,
    data: { prompt: { mode: 'gh', account: 'octocat' } },
  });
  assert.deepEqual(await post('claim'), { success: true, data: { prompt: null } });
  assert.deepEqual(await post('star'), { success: true, data: { starred: true } });
  assert.deepEqual(await post('repository-opened'), { success: true, data: { recorded: true } });

  const calls = (await readFile(path.join(directory, 'bin', 'calls.log'), 'utf8')).trim().split('\n');
  assert.deepEqual(calls, [
    'api --hostname github.com user/starred/siteboon/claudecodeui',
    'api --hostname github.com user --jq .login',
    'api --hostname github.com --method PUT user/starred/siteboon/claudecodeui',
  ]);
});
