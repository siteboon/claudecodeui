import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import express from 'express';

import { createGitRouter } from '@/modules/git/git.routes.js';

type GitAnswer = { stdout?: string; stderr?: string };

/** Calls one git route while the named git subcommand fails with `answer`; every other command succeeds. */
async function callWithFailingGit(route: string, failing: string, answer: GitAnswer) {
  const spawnProcess = ((_command: string, args: string[]) => {
    const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    process.nextTick(() => {
      // `rev-parse HEAD` fails too, so the initial commit route goes on to commit.
      const fails = args[0] === failing || (args[0] === 'rev-parse' && args[1] === 'HEAD');
      if (args[0] === failing) {
        child.stdout.write(answer.stdout ?? '');
        child.stderr.write(answer.stderr ?? '');
      } else if (args.includes('--is-inside-work-tree')) {
        child.stdout.write('true\n');
      } else if (args.includes('--show-toplevel')) {
        child.stdout.write('/workspace/repo\n');
      } else if (args.includes('--abbrev-ref')) {
        child.stdout.write('origin/main\n');
      } else if (args[0] === 'remote') {
        child.stdout.write('origin\n');
      } else if (!fails) {
        child.stdout.write('main\n');
      }
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit('close', fails ? 1 : 0));
    });
    return child;
  }) as Parameters<typeof createGitRouter>[0]['spawnProcess'];
  const unexpectedProvider = async (): Promise<never> => { throw new Error('unexpected provider call'); };
  const app = express();
  app.use(express.json());
  app.use('/api/git', createGitRouter({
    fileSystem: { access: async () => undefined } as unknown as Parameters<typeof createGitRouter>[0]['fileSystem'],
    spawnProcess,
    resolveProjectPathById: () => '/workspace/repo',
    queryClaude: unexpectedProvider,
    queryCursor: unexpectedProvider,
  }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/api/git/${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'project-1', branch: 'main', message: 'x', files: ['a.txt'] }),
    });
    return await response.json() as { error: string; details: string };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// Answers below are what git 2.x prints, shortened to the lines that matter.
const cases: { name: string; route: string; git: string; answer: GitAnswer; error: string; details: RegExp }[] = [
  {
    name: 'push behind the remote asks for a pull',
    route: 'push', git: 'push',
    answer: { stderr: ' ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs\n' },
    error: 'Push rejected', details: /Pull first/,
  },
  {
    name: 'push refused by a server hook shows the refusal instead of asking for a pull',
    route: 'push', git: 'push',
    answer: { stderr: 'remote: secret found\n ! [remote rejected] main -> main (pre-receive hook declined)\n' },
    error: 'Push failed', details: /remote: secret found[\s\S]*pre-receive hook declined/,
  },
  {
    name: 'push without a remote',
    route: 'push', git: 'push',
    answer: { stderr: "fatal: 'origin' does not appear to be a git repository\n" },
    error: 'Remote not configured', details: /git remote add origin/,
  },
  {
    name: 'publish without access',
    route: 'publish', git: 'push',
    answer: { stderr: 'git@example.com: Permission denied (publickey).\n' },
    error: 'Authentication failed', details: /SSH keys/,
  },
  {
    name: 'pull with merge conflicts, which git reports on stdout',
    route: 'pull', git: 'pull',
    answer: { stdout: 'CONFLICT (content): Merge conflict in a.txt\n', stderr: 'From example.com:repo\n' },
    error: 'Merge conflicts detected', details: /resolve conflicts/,
  },
  {
    name: 'pull that rebases into conflicts says how to finish the rebase',
    route: 'pull', git: 'pull',
    answer: { stdout: 'CONFLICT (content): Merge conflict in a.txt\n', stderr: 'Rebasing (1/1)error: could not apply 64378bd... change\n' },
    error: 'Merge conflicts detected', details: /git rebase --continue/,
  },
  {
    name: 'pull of a branch that went another way',
    route: 'pull', git: 'pull',
    answer: { stderr: 'fatal: Need to specify how to reconcile divergent branches.\n' },
    error: 'Branches have diverged', details: /Merge or rebase/,
  },
  {
    name: 'pull whose remote mentions a conflict is not taken for a conflict',
    route: 'pull', git: 'pull',
    answer: { stderr: 'remote: CONFLICT policy: see the wiki\nfatal: Need to specify how to reconcile divergent branches.\n' },
    error: 'Branches have diverged', details: /Merge or rebase/,
  },
  {
    name: 'fetch over https without a network',
    route: 'fetch', git: 'fetch',
    answer: { stderr: "fatal: unable to access 'https://example.com/x.git/': Could not resolve host: example.com\n" },
    error: 'Fetch failed', details: /internet connection/,
  },
  {
    name: 'commit stopped by a hook shows what the hook printed',
    route: 'commit', git: 'commit',
    answer: { stderr: 'eslint: 2 errors\n' },
    error: 'Commit failed', details: /^eslint: 2 errors$/,
  },
  {
    name: 'initial commit in an empty folder',
    route: 'initial-commit', git: 'commit',
    answer: { stdout: 'nothing to commit (create/copy files and use "git add" to track)\n' },
    error: 'Nothing to commit', details: /Add some files first/,
  },
];

for (const { name, route, git, answer, error, details } of cases) {
  test(name, async () => {
    const body = await callWithFailingGit(route, git, answer);
    assert.equal(body.error, error);
    assert.match(body.details, details);
  });
}
