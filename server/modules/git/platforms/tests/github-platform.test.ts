import assert from 'node:assert/strict';
import test from 'node:test';

import { githubPlatform } from '@/modules/git/platforms/github-platform.js';

const TOKEN = 'ghp_supersecrettoken1234567890abcd';

test('parseUrl handles https and scp-like ssh forms', () => {
  assert.deepEqual(githubPlatform.parseUrl('https://github.com/owner/repo.git'), {
    owner: 'owner',
    repo: 'repo',
    host: 'github.com',
    port: null,
    protocol: 'https:',
  });
  assert.deepEqual(githubPlatform.parseUrl('git@github.com:owner/repo.git'), {
    owner: 'owner',
    repo: 'repo',
    host: 'github.com',
    port: null,
    protocol: 'ssh',
  });
  assert.equal(githubPlatform.parseUrl('https://github.com/owner/repo').repo, 'repo');
});

test('parseUrl rejects non-github hosts', () => {
  assert.throws(() => githubPlatform.parseUrl('https://gitlab.com/owner/repo.git'), /Invalid GitHub URL/);
  assert.throws(() => githubPlatform.parseUrl('https://example.com/owner/repo.git'), /Invalid GitHub URL/);
});

test('normalizeUrl maps ssh and https onto one form', () => {
  assert.equal(
    githubPlatform.normalizeUrl('git@github.com:owner/repo.git'),
    githubPlatform.normalizeUrl('https://github.com/owner/repo'),
  );
});

test('buildCloneEnvironment hands the token through the github.com-scoped credential helper', () => {
  const environment = githubPlatform.buildCloneEnvironment(TOKEN, 'https://github.com/owner/repo.git');

  assert.equal(environment.CLOUDCLI_GITHUB_TOKEN, TOKEN);
  assert.equal(environment.GIT_CONFIG_COUNT, '2');
  assert.equal(environment.GIT_CONFIG_KEY_0, 'credential.helper');
  assert.equal(environment.GIT_CONFIG_VALUE_0, '');
  assert.equal(environment.GIT_CONFIG_KEY_1, 'credential.https://github.com.helper');
  assert.match(environment.GIT_CONFIG_VALUE_1 ?? '', /\$CLOUDCLI_GITHUB_TOKEN/);
  assert.equal(environment.GIT_TERMINAL_PROMPT, '0');

  for (const [name, value] of Object.entries(environment)) {
    if (name === 'CLOUDCLI_GITHUB_TOKEN') {
      continue;
    }
    assert.ok(!(value ?? '').includes(TOKEN), `token leaked into ${name}`);
  }
});

test('buildCloneEnvironment leaves the helper unset when no token was given', () => {
  const environment = githubPlatform.buildCloneEnvironment(null, 'https://github.com/owner/repo.git');
  assert.equal(environment.GIT_CONFIG_COUNT, undefined);
  assert.equal(environment.CLOUDCLI_GITHUB_TOKEN, undefined);
  assert.equal(environment.GIT_TERMINAL_PROMPT, '0');
});

test('createPullRequest creates the pull request through the injected client', async () => {
  const created: Array<Record<string, string>> = [];
  const result = await githubPlatform.createPullRequest(
    {
      repoUrl: 'https://github.com/owner/repo',
      owner: 'owner',
      repo: 'repo',
      branchName: 'feature/xyz',
      title: 'Add feature',
      body: '## Changes',
      baseBranch: 'main',
      token: TOKEN,
    },
    {
      octokit: {
        pulls: {
          create: async (input) => {
            created.push(input);
            return { data: { number: 7, html_url: 'https://github.com/owner/repo/pull/7' } };
          },
        },
      },
    },
  );

  assert.deepEqual(created, [
    {
      owner: 'owner',
      repo: 'repo',
      title: 'Add feature',
      head: 'feature/xyz',
      base: 'main',
      body: '## Changes',
    },
  ]);
  assert.deepEqual(result, { number: 7, url: 'https://github.com/owner/repo/pull/7' });
});

test('createPullRequest requires an injected client', async () => {
  await assert.rejects(
    () =>
      githubPlatform.createPullRequest(
        {
          repoUrl: 'https://github.com/owner/repo',
          owner: 'owner',
          repo: 'repo',
          branchName: 'feature/xyz',
          title: 't',
          body: 'b',
          baseBranch: 'main',
          token: TOKEN,
        },
        {},
      ),
    /GitHub API client is required/,
  );
});

test('getBranchUrl builds the github tree url', () => {
  assert.equal(
    githubPlatform.getBranchUrl('owner', 'repo', 'feature/xyz', 'https://github.com/owner/repo'),
    'https://github.com/owner/repo/tree/feature/xyz',
  );
});
