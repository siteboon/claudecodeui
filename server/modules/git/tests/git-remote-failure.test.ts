import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import express from 'express';

import { describeRemoteCredentialFailure } from '@/modules/git/git-remote-failure.service.js';
import { createGitRouter } from '@/modules/git/git.routes.js';

// git's stderr as measured with git 2.47 against Forgejo 17.0.3, and against GitHub.
const NO_CREDENTIAL = "fatal: could not read Username for 'https://git.example.com': terminal prompts disabled";
const FORGEJO_REJECTED_TOKEN = 'remote: Credentials are incorrect or have expired. Retry your command or see '
  + 'https://codeberg.org/forgejo/forgejo/issues/2809 for more information\n'
  + "fatal: Authentication failed for 'https://git.example.com/team/repo.git/'";
const GITHUB_REJECTED_TOKEN = 'remote: Invalid username or token. Password authentication is not supported for Git operations.\n'
  + "fatal: Authentication failed for 'https://github.com/owner/repo/'";
const FORGEJO_READ_ONLY_TOKEN = 'remote: Forbidden\n'
  + "fatal: unable to access 'https://git.example.com/team/repo.git/': The requested URL returned error: 403";
const GITHUB_NO_WRITE_ACCESS = 'remote: Permission to owner/repo.git denied to someone-else.\n'
  + "fatal: unable to access 'https://github.com/owner/repo.git/': The requested URL returned error: 403";

test('a remote that got no credential points at the Forgejo token settings and the credential helper', () => {
  const failure = describeRemoteCredentialFailure(NO_CREDENTIAL);

  assert.equal(failure?.title, 'Authentication failed');
  assert.match(failure?.details ?? '', /none were available/);
  assert.match(failure?.details ?? '', /add a token for its instance in Settings > API & Tokens/);
  assert.match(failure?.details ?? '', /credential helper or use an SSH remote\.$/);
  // No request was answered, so there is nothing of the remote's to quote.
  assert.equal(failure?.details.includes('The remote said'), false);
});

test('a rejected credential says to replace the stored Forgejo token, for Forgejo and GitHub output alike', () => {
  for (const gitOutput of [FORGEJO_REJECTED_TOKEN, GITHUB_REJECTED_TOKEN]) {
    const failure = describeRemoteCredentialFailure(gitOutput);

    assert.equal(failure?.title, 'Authentication failed');
    assert.match(failure?.details ?? '', /rejected the credentials \(wrong, expired or revoked\)/);
    assert.match(failure?.details ?? '', /replace the token stored for its instance in Settings > API & Tokens/);
  }
});

test('a valid credential without write access is a permission problem that names the scope', () => {
  const failure = describeRemoteCredentialFailure(FORGEJO_READ_ONLY_TOKEN);

  assert.equal(failure?.title, 'Permission denied');
  assert.match(failure?.details ?? '', /write:repository scope to push/);
});

test('the advice is followed by what the remote itself said, which it never replaces', () => {
  // GitHub names the account it refused: the one fact the advice cannot know.
  assert.match(
    describeRemoteCredentialFailure(GITHUB_NO_WRITE_ACCESS)?.details ?? '',
    /scope to push\. The remote said: Permission to owner\/repo\.git denied to someone-else\.$/,
  );
  assert.match(
    describeRemoteCredentialFailure(GITHUB_REJECTED_TOKEN)?.details ?? '',
    /credential helper\. The remote said: Invalid username or token\. Password authentication is not supported/,
  );
  assert.match(
    describeRemoteCredentialFailure(FORGEJO_REJECTED_TOKEN)?.details ?? '',
    /The remote said: Credentials are incorrect or have expired\./,
  );
  // As the routes pass it: the runner's own message sits in front of git's first line.
  assert.match(
    describeRemoteCredentialFailure(`Command failed: git push origin main ${FORGEJO_READ_ONLY_TOKEN}`)?.details ?? '',
    /The remote said: Forbidden$/,
  );
});

test('a long remote message is quoted up to a limit and several lines are joined', () => {
  const details = describeRemoteCredentialFailure(
    `remote: first line\nremote: ${'x'.repeat(500)}\nfatal: Authentication failed for 'https://git.example.com/team/repo.git/'`,
  )?.details ?? '';
  const quoted = details.slice(details.indexOf('The remote said: ') + 'The remote said: '.length);

  assert.match(quoted, /^first line x+$/);
  assert.equal(quoted.length, 300);
});

test('git output that is not about credentials is left to the caller', () => {
  for (const gitOutput of [
    '',
    ' ! [rejected]        main -> main (non-fast-forward)',
    "fatal: unable to access 'https://git.example.com/team/repo.git/': Could not resolve host: git.example.com",
    "remote: Repository not found\nfatal: repository 'https://git.example.com/team/missing.git/' not found",
    // 4030 is not the 403 status.
    'fatal: unable to access: The requested URL returned error: 4030',
  ]) {
    assert.equal(describeRemoteCredentialFailure(gitOutput), null, gitOutput);
  }
});

/**
 * Sends `POST /api/git/<operation>` to a router whose git stand-in answers the
 * read-only commands of a checkout on `main` tracking `origin/main`, and fails
 * the network command (`fetch`, `pull` or `push`) with `networkStderr`.
 */
async function runFailingRemoteOperation(
  operation: 'fetch' | 'pull' | 'push' | 'publish',
  networkStderr: string,
): Promise<{ status: number; body: { error: string; details: string } }> {
  const spawnProcess = ((_command: string, args: string[]) => {
    const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    process.nextTick(() => {
      const isNetworkCommand = args[0] === 'fetch' || args[0] === 'pull' || args[0] === 'push';
      if (args.includes('--is-inside-work-tree')) child.stdout.write('true\n');
      if (args.includes('--show-toplevel')) child.stdout.write('/workspace/repo\n');
      if (args[0] === 'symbolic-ref') child.stdout.write('main\n');
      if (args.includes('main@{upstream}')) child.stdout.write('origin/main\n');
      if (args[0] === 'remote' && args[1] === 'get-url') child.stdout.write('https://git.example.com/team/repo.git\n');
      if (args[0] === 'remote' && args.length === 1) child.stdout.write('origin\n');
      if (isNetworkCommand) child.stderr.write(networkStderr);
      child.stdout.end();
      child.stderr.end();
      child.emit('close', isNetworkCommand ? 128 : 0);
    });
    return child;
  }) as unknown as Parameters<typeof createGitRouter>[0]['spawnProcess'];
  const unexpectedProvider = async (): Promise<never> => { throw new Error('unexpected provider call'); };
  const router = createGitRouter({
    fileSystem: { access: async () => undefined } as unknown as Parameters<typeof createGitRouter>[0]['fileSystem'],
    spawnProcess,
    resolveProjectPathById: () => '/workspace/repo',
    resolveRemoteEnvironment: () => ({ CLOUDCLI_GIT_TOKEN: 'forgejo_secret' }),
    queryClaude: unexpectedProvider,
    queryCursor: unexpectedProvider,
  });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as express.Request & { user: { id: number } }).user = { id: 7 };
    next();
  });
  app.use('/api/git', router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/api/git/${operation}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'project-1', branch: 'main' }),
    });
    return { status: response.status, body: await response.json() as { error: string; details: string } };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// The Source Control panel logs every failure; these tests assert on responses.
test('Source Control explains each way a Forgejo remote refuses a fetch, pull, push or publish', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  t.mock.method(console, 'log', () => undefined);

  for (const operation of ['fetch', 'pull', 'push', 'publish'] as const) {
    const missing = await runFailingRemoteOperation(operation, NO_CREDENTIAL);
    assert.equal(missing.status, 500, operation);
    assert.match(missing.body.details, /add a token for its instance in Settings > API & Tokens/, operation);

    const rejected = await runFailingRemoteOperation(operation, FORGEJO_REJECTED_TOKEN);
    assert.equal(rejected.status, 500, operation);
    assert.match(rejected.body.details, /replace the token stored for its instance in Settings > API & Tokens/, operation);

    const forbidden = await runFailingRemoteOperation(operation, FORGEJO_READ_ONLY_TOKEN);
    assert.equal(forbidden.status, 500, operation);
    assert.match(forbidden.body.details, /write:repository scope/, operation);

    // fetch keeps its fixed headline; the others name the kind of failure.
    if (operation !== 'fetch') {
      assert.equal(missing.body.error, 'Authentication failed', operation);
      assert.equal(rejected.body.error, 'Authentication failed', operation);
      assert.equal(forbidden.body.error, 'Permission denied', operation);
    }
  }
});

test('Source Control keeps git\'s own explanation for a failure that is not about credentials', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  t.mock.method(console, 'log', () => undefined);
  const notFound = "remote: Repository not found\nfatal: repository 'https://git.example.com/team/repo.git/' not found";

  const result = await runFailingRemoteOperation('push', notFound);

  assert.equal(result.status, 500);
  assert.equal(result.body.error, 'Push failed');
  assert.match(result.body.details, /Repository not found/);
});
