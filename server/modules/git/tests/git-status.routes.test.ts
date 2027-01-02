import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import spawn from 'cross-spawn';
import express from 'express';

import { createGitRouter } from '@/modules/git/git.routes.js';

const execFileAsync = promisify(execFile);

/**
 * Runs against a real repository because the behaviour under test is git's own:
 * by default `git status` reports a new folder as one `folder/` entry.
 */
async function withGitApi(
  run: (context: { projectPath: string; baseUrl: string }) => Promise<void>,
): Promise<void> {
  const projectPath = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'git-status-routes-')));
  const unexpectedProvider = async (): Promise<never> => { throw new Error('unexpected provider call'); };
  const app = express();
  app.use(express.json());
  app.use('/api/git', createGitRouter({
    fileSystem: fs,
    spawnProcess: spawn,
    resolveProjectPathById: () => projectPath,
    queryClaude: unexpectedProvider,
    queryCursor: unexpectedProvider,
  }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    await execFileAsync('git', ['init', '--quiet'], { cwd: projectPath });
    const { port } = server.address() as AddressInfo;
    await run({ projectPath, baseUrl: `http://127.0.0.1:${port}/api/git` });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(projectPath, { recursive: true, force: true });
  }
}

test('status lists each file inside a new folder and leaves ignored files out', async () => {
  await withGitApi(async ({ projectPath, baseUrl }) => {
    await fs.mkdir(path.join(projectPath, 'scripts/nested'), { recursive: true });
    await fs.writeFile(path.join(projectPath, '.gitignore'), '*.log\n');
    await fs.writeFile(path.join(projectPath, 'scripts/one.mjs'), 'one\n');
    await fs.writeFile(path.join(projectPath, 'scripts/nested/two file.mjs'), 'two\n');
    await fs.writeFile(path.join(projectPath, 'scripts/debug.log'), 'ignored\n');

    const response = await fetch(`${baseUrl}/status?project=project-1`);
    const body = await response.json() as { untracked: string[] };

    assert.deepEqual([...body.untracked].sort(), [
      '.gitignore',
      'scripts/nested/two file.mjs',
      'scripts/one.mjs',
    ]);
  });
});

test('file-with-diff keeps the committed Korean text across stdout chunks', async () => {
  await withGitApi(async ({ projectPath, baseUrl }) => {
    const committedLines = Array.from(
      { length: 250 },
      (_, line) => `${line}: ${'가'.repeat(1600)}`,
    );
    const committed = committedLines.join('\n');
    assert.ok(Buffer.byteLength(committed) > 900 * 1024, 'fixture is larger than 900 KB');
    await fs.writeFile(path.join(projectPath, 'large-korean.txt'), committed);

    const git = async (...args: string[]) => (await execFileAsync('git', args, { cwd: projectPath })).stdout;
    await git('add', 'large-korean.txt');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '-m', 'add Korean file');

    const changedLines = [...committedLines];
    changedLines[100] = `100: changed ${'나'.repeat(1600)}`;
    await fs.writeFile(path.join(projectPath, 'large-korean.txt'), changedLines.join('\n'));

    const response = await fetch(`${baseUrl}/file-with-diff?project=project-1&file=large-korean.txt`);
    const { oldContent } = await response.json() as { oldContent: string };
    assert.ok(oldContent === committed, 'oldContent matches the committed Korean text');
  });
});

test('a file listed from a new folder can be diffed, staged and deleted on its own', async () => {
  await withGitApi(async ({ projectPath, baseUrl }) => {
    await fs.mkdir(path.join(projectPath, 'scripts'));
    await fs.writeFile(path.join(projectPath, 'scripts/one.mjs'), 'one\n');
    await fs.writeFile(path.join(projectPath, 'scripts/two.mjs'), 'two\n');
    await fs.writeFile(path.join(projectPath, 'scripts/three.mjs'), 'three\n');
    const post = (endpoint: string, payload: object) => fetch(`${baseUrl}/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'project-1', ...payload }),
    });

    const diffResponse = await fetch(`${baseUrl}/diff?project=project-1&file=${encodeURIComponent('scripts/one.mjs')}`);
    const { diff } = await diffResponse.json() as { diff: string };
    assert.match(diff, /^\+one$/m);

    assert.equal((await post('stage', { files: ['scripts/one.mjs'] })).status, 200);
    assert.equal((await post('delete-untracked', { file: 'scripts/two.mjs' })).status, 200);

    const statusResponse = await fetch(`${baseUrl}/status?project=project-1`);
    const status = await statusResponse.json() as { staged: string[]; untracked: string[] };
    assert.deepEqual(status.staged, ['scripts/one.mjs']);
    assert.deepEqual(status.untracked, ['scripts/three.mjs']);
  });
});

// Windows drops a trailing space from file names and restricts symlinks.
const skipOnWindows = process.platform === 'win32' ? 'needs POSIX file names and symlinks' : false;

for (const { title, file, neighbour } of [
  { title: 'ending in a space', file: 'scripts/one.mjs ', neighbour: 'scripts/one.mjs' },
  { title: 'containing a backslash', file: 'scripts/x\\y.txt', neighbour: 'scripts/x/y.txt' },
]) {
  test(`a file name ${title} is never mistaken for its neighbour`, { skip: skipOnWindows }, async () => {
    await withGitApi(async ({ projectPath, baseUrl }) => {
      await fs.mkdir(path.dirname(path.join(projectPath, neighbour)), { recursive: true });
      await fs.writeFile(path.join(projectPath, neighbour), 'neighbour\n');
      await fs.writeFile(path.join(projectPath, file), 'selected\n');

      const diffResponse = await fetch(`${baseUrl}/diff?project=project-1&file=${encodeURIComponent(file)}`);
      const { diff } = await diffResponse.json() as { diff: string };
      assert.match(diff, /^\+selected$/m);

      const deleteResponse = await fetch(`${baseUrl}/delete-untracked`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ project: 'project-1', file }),
      });
      assert.equal(deleteResponse.status, 200);
      await assert.rejects(fs.access(path.join(projectPath, file)));
      assert.equal(await fs.readFile(path.join(projectPath, neighbour), 'utf8'), 'neighbour\n');
    });
  });
}

test('brackets in a file name are not read as a pattern', async () => {
  await withGitApi(async ({ projectPath, baseUrl }) => {
    const git = async (...args: string[]) => (await execFileAsync('git', args, { cwd: projectPath })).stdout;
    const post = (endpoint: string) => fetch(`${baseUrl}/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'project-1', files: ['app/[id].tsx'] }),
    });
    await fs.mkdir(path.join(projectPath, 'app'));
    for (const name of ['[id].tsx', 'i.tsx']) await fs.writeFile(path.join(projectPath, 'app', name), 'before\n');
    await git('add', '.');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '-m', 'init');
    await fs.writeFile(path.join(projectPath, 'app/[id].tsx'), 'selected\n');
    await fs.writeFile(path.join(projectPath, 'app/i.tsx'), 'neighbour\n');

    const diffResponse = await fetch(`${baseUrl}/diff?project=project-1&file=${encodeURIComponent('app/[id].tsx')}`);
    const { diff } = await diffResponse.json() as { diff: string };
    assert.match(diff, /^\+selected$/m);
    assert.doesNotMatch(diff, /neighbour/);

    assert.equal((await post('stage')).status, 200);
    assert.equal(await git('diff', '--cached', '--name-only'), 'app/[id].tsx\n');

    await git('add', '.');
    assert.equal((await post('unstage')).status, 200);
    assert.equal(await git('diff', '--cached', '--name-only'), 'app/i.tsx\n');
  });
});

test('the diff of a new symlink shows where it points, not the content behind it', { skip: skipOnWindows }, async () => {
  await withGitApi(async ({ projectPath, baseUrl }) => {
    const outsideFile = path.join(projectPath, '.git/outside.txt');
    await fs.writeFile(outsideFile, 'content behind the link\n');
    await fs.mkdir(path.join(projectPath, 'links'));
    await fs.symlink('missing-target', path.join(projectPath, 'links/dangling'));
    await fs.symlink('../.git/outside.txt', path.join(projectPath, 'links/outside'));

    for (const [file, target] of [['links/dangling', 'missing-target'], ['links/outside', '../.git/outside.txt']]) {
      const response = await fetch(`${baseUrl}/diff?project=project-1&file=${encodeURIComponent(file)}`);
      const { diff } = await response.json() as { diff: string };
      assert.ok(diff?.endsWith(`\n+${target}`), `${file}: ${diff}`);
    }
  });
});

for (const endpoint of ['delete-untracked', 'discard']) {
  test(`${endpoint} removes a symlink itself, whether or not its target exists`, { skip: skipOnWindows }, async () => {
    await withGitApi(async ({ projectPath, baseUrl }) => {
      const targetFile = path.join(projectPath, '.git/target/keep.txt');
      await fs.mkdir(path.dirname(targetFile));
      await fs.writeFile(targetFile, 'keep\n');
      await fs.mkdir(path.join(projectPath, 'links'));
      await fs.symlink('missing-target', path.join(projectPath, 'links/dangling'));
      await fs.symlink(path.dirname(targetFile), path.join(projectPath, 'links/to-folder'));

      for (const file of ['links/dangling', 'links/to-folder']) {
        const response = await fetch(`${baseUrl}/${endpoint}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ project: 'project-1', file }),
        });
        assert.equal(response.status, 200, `${file}: ${await response.text()}`);
      }

      assert.deepEqual(await fs.readdir(path.join(projectPath, 'links')), []);
      assert.equal(await fs.readFile(targetFile, 'utf8'), 'keep\n');
    });
  });
}

test('new files can be diffed and deleted when the git config hides untracked files', async () => {
  await withGitApi(async ({ projectPath, baseUrl }) => {
    await execFileAsync('git', ['config', 'status.showUntrackedFiles', 'no'], { cwd: projectPath });
    await fs.mkdir(path.join(projectPath, 'scripts'));
    await fs.writeFile(path.join(projectPath, 'scripts/one.mjs'), 'one\n');
    const query = `project=project-1&file=${encodeURIComponent('scripts/one.mjs')}`;

    const status = await (await fetch(`${baseUrl}/status?project=project-1`)).json() as { untracked: string[] };
    assert.deepEqual(status.untracked, ['scripts/one.mjs']);
    const { diff } = await (await fetch(`${baseUrl}/diff?${query}`)).json() as { diff: string };
    assert.match(diff, /^\+one$/m);
    const opened = await (await fetch(`${baseUrl}/file-with-diff?${query}`)).json() as { isUntracked: boolean };
    assert.equal(opened.isUntracked, true);

    const deleteResponse = await fetch(`${baseUrl}/delete-untracked`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'project-1', file: 'scripts/one.mjs' }),
    });
    assert.equal(deleteResponse.status, 200);
    assert.deepEqual(await fs.readdir(path.join(projectPath, 'scripts')), []);
  });
});
