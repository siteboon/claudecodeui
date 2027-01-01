import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import spawn from 'cross-spawn';
import express from 'express';

import { createGitRouter } from '../git.routes.js';

test('commit history includes detached HEAD and still works before the first commit', async (t) => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'git-commits-'));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org',
    '-c', 'commit.gpgSign=false', ...args,
  ], { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');

  const unexpectedProvider = async (): Promise<never> => { throw new Error('unexpected provider call'); };
  const app = express();
  app.use('/api/git', createGitRouter({
    fileSystem: fs,
    spawnProcess: spawn,
    resolveProjectPathById: () => repo,
    queryClaude: unexpectedProvider,
    queryCursor: unexpectedProvider,
  }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const fetchHistory = async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/git/commits?project=fixture`);
    assert.equal(response.status, 200);
    return await response.json() as { commits: Array<{ hash: string }>; error?: string };
  };

  assert.deepEqual(await fetchHistory(), { commits: [] });

  git('commit', '--allow-empty', '-qm', 'initial commit');
  const initial = git('rev-parse', 'HEAD');
  git('switch', '--detach', '-q');
  git('commit', '--allow-empty', '-qm', 'detached commit');
  const detached = git('rev-parse', 'HEAD');

  const history = await fetchHistory();
  assert.equal(history.error, undefined);
  assert.deepEqual(history.commits.map(({ hash }) => hash), [detached, initial]);
});
