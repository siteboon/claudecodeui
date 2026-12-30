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
const skipOnWindows = process.platform === 'win32' ? 'needs permission to create symlinks' : false;

type DiscardContext = {
  repositoryPath: string;
  git(...args: string[]): Promise<string>;
  /** Git's own list of what is changed, one `XY path` entry per line. */
  changes(): Promise<string[]>;
  read(file: string): Promise<string>;
  write(file: string, content: string): Promise<void>;
  post(endpoint: string, payload: { file: unknown } | { files: unknown[] }): Promise<{ status: number; error?: string }>;
};

/**
 * Runs against a real repository, with `src/a.txt` and `src/b.txt` committed:
 * what may be lost is decided by git's own status codes, which a fake would only repeat.
 */
async function withRepository(
  run: (context: DiscardContext) => Promise<void>,
  { projectFolder = '' }: { projectFolder?: string } = {},
): Promise<void> {
  const repositoryPath = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'git-discard-routes-')));
  const unexpectedProvider = async (): Promise<never> => { throw new Error('unexpected provider call'); };
  const app = express();
  app.use(express.json());
  app.use('/api/git', createGitRouter({
    fileSystem: fs,
    spawnProcess: spawn,
    resolveProjectPathById: () => path.join(repositoryPath, projectFolder),
    queryClaude: unexpectedProvider,
    queryCursor: unexpectedProvider,
  }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  const git = async (...args: string[]) => {
    const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'core.autocrlf=false'];
    return (await execFileAsync('git', [...identity, ...args], { cwd: repositoryPath })).stdout;
  };
  const write = async (file: string, content: string) => {
    await fs.mkdir(path.dirname(path.join(repositoryPath, file)), { recursive: true });
    await fs.writeFile(path.join(repositoryPath, file), content);
  };

  try {
    await git('init', '--quiet', '--initial-branch=main');
    await write('src/a.txt', 'committed\n');
    await write('src/b.txt', 'committed\n');
    await git('add', '.');
    await git('commit', '--quiet', '-m', 'init');
    await fs.mkdir(path.join(repositoryPath, projectFolder), { recursive: true });

    await run({
      repositoryPath,
      git,
      write,
      changes: async () => (await git('status', '--porcelain', '--untracked-files=all')).split('\n').filter(Boolean),
      read: (file) => fs.readFile(path.join(repositoryPath, file), 'utf8'),
      post: async (endpoint, payload) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/git/${endpoint}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ project: 'project-1', ...payload }),
        });
        const { error } = await response.json() as { error?: string };
        return { status: response.status, error };
      },
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(repositoryPath, { recursive: true, force: true });
  }
}

const changedFiles: { title: string; change(context: DiscardContext): Promise<unknown> }[] = [
  { title: 'an edit', change: ({ write }) => write('src/a.txt', 'edited\n') },
  {
    title: 'a staged edit',
    change: async ({ write, git }) => { await write('src/a.txt', 'edited\n'); await git('add', 'src/a.txt'); },
  },
  {
    title: 'a staged edit that was edited again',
    change: async ({ write, git }) => {
      await write('src/a.txt', 'staged\n');
      await git('add', 'src/a.txt');
      await write('src/a.txt', 'edited\n');
    },
  },
  { title: 'a deletion', change: ({ repositoryPath }) => fs.rm(path.join(repositoryPath, 'src/a.txt')) },
  { title: 'a staged deletion', change: ({ git }) => git('rm', '--quiet', 'src/a.txt') },
];

for (const { title, change } of changedFiles) {
  test(`discard takes ${title} back to the last commit and leaves other files alone`, async () => {
    await withRepository(async (context) => {
      await change(context);
      await context.write('src/b.txt', 'other edit\n');
      await context.write('src/new.txt', 'other new file\n');

      assert.deepEqual(await context.post('discard', { file: 'src/a.txt' }), { status: 200, error: undefined });

      assert.equal(await context.read('src/a.txt'), 'committed\n');
      assert.deepEqual(await context.changes(), [' M src/b.txt', '?? src/new.txt']);
    });
  });
}

for (const { title, edit } of [
  { title: 'a staged new file', edit: 'only copy\n' },
  { title: 'a staged new file that was edited again', edit: 'only copy, edited\n' },
]) {
  test(`discard only unstages ${title}, which no commit could bring back`, async () => {
    await withRepository(async ({ write, git, post, read, changes }) => {
      await write('src/new.txt', 'only copy\n');
      await git('add', 'src/new.txt');
      await write('src/new.txt', edit);

      assert.equal((await post('discard', { file: 'src/new.txt' })).status, 200);

      assert.equal(await read('src/new.txt'), edit);
      assert.deepEqual(await changes(), ['?? src/new.txt']);
    });
  });
}

test('discard brings back a staged new file that was deleted, as its only copy is the staged one', async () => {
  await withRepository(async ({ repositoryPath, write, git, post, read }) => {
    await write('src/new.txt', 'only copy\n');
    await git('add', 'src/new.txt');
    await fs.rm(path.join(repositoryPath, 'src/new.txt'));

    assert.equal((await post('discard', { file: 'src/new.txt' })).status, 200);

    assert.equal(await read('src/new.txt'), 'only copy\n');
  });
});

for (const { title, ignoreRule, listed } of [
  { title: 'created again', ignoreRule: '', listed: ['D  src/a.txt', '?? src/a.txt'] },
  // Git does not list an ignored file, so its status alone looks like a plain deletion.
  { title: 'created again and is ignored', ignoreRule: 'src/a.txt\n', listed: ['D  src/a.txt'] },
]) {
  test(`discard refuses a staged deletion whose file was ${title}, until it is unstaged`, async () => {
    await withRepository(async ({ repositoryPath, write, git, post, read, changes }) => {
      await fs.writeFile(path.join(repositoryPath, '.git/info/exclude'), ignoreRule);
      await git('rm', '--quiet', 'src/a.txt');
      await write('src/a.txt', 'only copy\n');
      assert.deepEqual(await changes(), listed);

      const { status, error } = await post('discard', { file: 'src/a.txt' });

      assert.equal(await read('src/a.txt'), 'only copy\n');
      assert.equal(status, 400);
      assert.match(error ?? '', /created again/);

      assert.equal((await post('unstage', { files: ['src/a.txt'] })).status, 200);
      assert.equal(await read('src/a.txt'), 'only copy\n');
      assert.equal((await post('discard', { file: 'src/a.txt' })).status, 200);
      assert.equal(await read('src/a.txt'), 'committed\n');
    });
  });
}

test('discard keeps a symlink that took the place of a deleted folder', { skip: skipOnWindows }, async () => {
  await withRepository(async ({ repositoryPath, write, git, post }) => {
    await git('rm', '--quiet', 'src/a.txt');
    await fs.rm(path.join(repositoryPath, 'src'), { recursive: true });
    await write('elsewhere/a.txt', 'behind the link\n');
    await fs.symlink('elsewhere', path.join(repositoryPath, 'src'));

    const { status, error } = await post('discard', { file: 'src/a.txt' });

    assert.equal((await fs.lstat(path.join(repositoryPath, 'src'))).isSymbolicLink(), true);
    assert.equal(status, 400);
    assert.match(error ?? '', /taken the place/);
  });
});

test('discard refuses a file with a merge conflict instead of picking a side', async () => {
  await withRepository(async ({ write, git, post, read, changes }) => {
    await git('checkout', '--quiet', '-b', 'other');
    await write('src/a.txt', 'theirs\n');
    await git('commit', '--quiet', '-am', 'theirs');
    await git('checkout', '--quiet', 'main');
    await write('src/a.txt', 'ours\n');
    await git('commit', '--quiet', '-am', 'ours');
    await assert.rejects(git('merge', 'other'));
    const conflicted = await read('src/a.txt');

    const { status, error } = await post('discard', { file: 'src/a.txt' });

    assert.equal(status, 400);
    assert.match(error ?? '', /merge conflict/);
    assert.equal(await read('src/a.txt'), conflicted);
    assert.deepEqual(await changes(), ['UU src/a.txt']);
  });
});

for (const { title, removed, added } of [
  { title: 'a folder that took the place of a deleted file', removed: 'src/a.txt', added: 'src/a.txt/one.txt' },
  { title: 'a file that took the place of a deleted folder', removed: 'src', added: 'src' },
]) {
  test(`discard keeps ${title}`, async () => {
    await withRepository(async ({ repositoryPath, write, post, read }) => {
      await fs.rm(path.join(repositoryPath, removed), { recursive: true });
      await write(added, 'only copy\n');

      const { status, error } = await post('discard', { file: 'src/a.txt' });

      assert.equal(await read(added), 'only copy\n');
      assert.equal(status, 400);
      assert.match(error ?? '', /taken the place/);
    });
  });
}

for (const endpoint of ['delete-untracked', 'discard']) {
  // `src` holds committed files next to a new one, and `fresh` only new ones. Git lists
  // the files inside, never the folder, so a request for the folder must not match them.
  for (const projectFolder of ['', 'packages/app']) {
    test(`${endpoint} deletes nothing for a path git does not list (project folder "${projectFolder}")`, async () => {
      await withRepository(async ({ repositoryPath, write, post, changes }) => {
        await write('src/new.txt', 'new\n');
        await write('fresh/one.txt', 'new\n');
        await write('packages/app/fresh/two.txt', 'new\n');
        const before = await changes();

        for (const file of ['src', 'fresh', 'fresh/', 'new.txt', 'one.txt', 'fresh/two.txt', 'src/../fresh/one.txt',
          '.', './', '/', 'src/..', '..', '../outside.txt', ['.'], ['src'], ['src/new.txt'], [], { path: 'src' }]) {
          const { status } = await post(endpoint, { file });
          assert.equal(status, 400, `status for ${JSON.stringify(file)}`);
          await fs.access(path.join(repositoryPath, '.git'));
          assert.deepEqual(await changes(), before, `changes after ${JSON.stringify(file)}`);
        }
      }, { projectFolder });
    });
  }

  test(`${endpoint} deletes nothing when a folder took the place of the listed new file`, async () => {
    await withRepository(async ({ repositoryPath, write, post, changes }) => {
      await write('data', 'new\n');
      await fs.rm(path.join(repositoryPath, 'data'));
      await write('data/one.txt', 'only copy\n');

      assert.equal((await post(endpoint, { file: 'data' })).status, 400);
      assert.deepEqual(await changes(), ['?? data/one.txt']);
    });
  });

  test(`${endpoint} deletes the selected new file, and a repository git lists as one entry`, async () => {
    await withRepository(async ({ repositoryPath, write, post, changes }) => {
      await write('fresh/one.txt', 'new\n');
      await write('fresh/two.txt', 'new\n');
      await write('nested/file.txt', 'new\n');
      await execFileAsync('git', ['init', '--quiet'], { cwd: path.join(repositoryPath, 'nested') });
      assert.deepEqual(await changes(), ['?? fresh/one.txt', '?? fresh/two.txt', '?? nested/']);

      assert.equal((await post(endpoint, { file: 'fresh/one.txt' })).status, 200);
      assert.deepEqual(await changes(), ['?? fresh/two.txt', '?? nested/']);
      assert.equal((await post(endpoint, { file: 'nested/' })).status, 200);
      assert.deepEqual(await changes(), ['?? fresh/two.txt']);
    });
  });
}

test('delete-untracked refuses a committed file', async () => {
  await withRepository(async ({ write, post, read }) => {
    await write('src/a.txt', 'edited\n');

    assert.equal((await post('delete-untracked', { file: 'src/a.txt' })).status, 400);
    assert.equal(await read('src/a.txt'), 'edited\n');
  });
});

test('staging refuses a path that means the whole repository or is not text', async () => {
  await withRepository(async ({ write, post, changes }) => {
    await write('src/new.txt', 'new\n');

    for (const file of ['.', '/', 'src/..', '../outside.txt', ['src/new.txt']]) {
      assert.notEqual((await post('stage', { files: [file] })).status, 200, JSON.stringify(file));
      assert.deepEqual(await changes(), ['?? src/new.txt']);
    }
  });
});
