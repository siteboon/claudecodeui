import assert from 'node:assert/strict';
import test from 'node:test';

import { gitlabPlatform } from '@/modules/git/platforms/gitlab-platform.js';
import type { CreatePullRequestInput } from '@/modules/git/platforms/types.js';

const TOKEN = 'glpat_supersecrettoken1234567890';

test('parseGitlabUrl handles https urls with nested groups', () => {
  const parsed = gitlabPlatform.parseUrl('https://gitlab.com/group/subgroup/project.git');
  assert.deepEqual(parsed, {
    owner: 'group/subgroup',
    repo: 'project',
    host: 'gitlab.com',
    port: null,
    protocol: 'https:',
  });
});

test('parseGitlabUrl strips the .git suffix and trailing slashes', () => {
  const parsed = gitlabPlatform.parseUrl('https://gitlab.example.com/team/app.git/');
  assert.equal(parsed.owner, 'team');
  assert.equal(parsed.repo, 'app');
});

test('parseGitlabUrl handles scp-like ssh urls', () => {
  const parsed = gitlabPlatform.parseUrl('git@gitlab.com:group/project.git');
  assert.deepEqual(parsed, {
    owner: 'group',
    repo: 'project',
    host: 'gitlab.com',
    port: null,
    protocol: 'ssh',
  });
});

test('parseGitlabUrl handles ssh urls with a port', () => {
  const parsed = gitlabPlatform.parseUrl('ssh://git@gitlab.example.com:2222/team/app.git');
  assert.equal(parsed.host, 'gitlab.example.com');
  assert.equal(parsed.port, '2222');
  assert.equal(parsed.owner, 'team');
  assert.equal(parsed.repo, 'app');
});

test('parseGitlabUrl rejects a single-segment path', () => {
  // A GitLab project always lives under at least one owner segment.
  assert.throws(() => gitlabPlatform.parseUrl('https://gitlab.com/project.git'), /Invalid GitLab URL/);
});

test('normalizeGitlabUrl maps every url shape onto one https form', () => {
  assert.equal(
    gitlabPlatform.normalizeUrl('git@gitlab.com:group/project.git'),
    gitlabPlatform.normalizeUrl('https://gitlab.com/group/project.git'),
  );
  assert.equal(
    gitlabPlatform.normalizeUrl('ssh://git@gitlab.example.com:2222/team/app.git'),
    gitlabPlatform.normalizeUrl('https://gitlab.example.com:2222/team/app.git'),
  );
  assert.equal(gitlabPlatform.normalizeUrl('https://gitlab.com/group/project/').endsWith('/'), false);
});

test('buildCloneEnvironment hands the token to git through a credential helper scoped to the url host', () => {
  const environment = gitlabPlatform.buildCloneEnvironment(TOKEN, 'https://gitlab.example.com/team/app.git');

  assert.equal(environment.CLOUDCLI_GITLAB_TOKEN, TOKEN);
  assert.equal(environment.GIT_CONFIG_COUNT, '2');
  assert.equal(environment.GIT_CONFIG_KEY_0, 'credential.helper');
  assert.equal(environment.GIT_CONFIG_VALUE_0, '');
  assert.equal(environment.GIT_CONFIG_KEY_1, 'credential.https://gitlab.example.com.helper');
  assert.match(environment.GIT_CONFIG_VALUE_1 ?? '', /\$CLOUDCLI_GITLAB_TOKEN/);
  assert.match(environment.GIT_CONFIG_VALUE_1 ?? '', /username=oauth2/);
  assert.equal(environment.GIT_TERMINAL_PROMPT, '0');

  // The helper text is itself a process argv, so the token must be read from
  // the environment variable there, never pasted in.
  for (const [name, value] of Object.entries(environment)) {
    if (name === 'CLOUDCLI_GITLAB_TOKEN') {
      continue;
    }
    assert.ok(!(value ?? '').includes(TOKEN), `token leaked into ${name}`);
  }
});

test('buildCloneEnvironment scopes the helper to gitlab.com for the hosted instance', () => {
  const environment = gitlabPlatform.buildCloneEnvironment(TOKEN, 'https://gitlab.com/group/project.git');
  assert.equal(environment.GIT_CONFIG_KEY_1, 'credential.https://gitlab.com.helper');
});

test('buildCloneEnvironment leaves the helper unset when no token was given', () => {
  const environment = gitlabPlatform.buildCloneEnvironment(null, 'https://gitlab.com/group/project.git');
  assert.equal(environment.GIT_CONFIG_COUNT, undefined);
  assert.equal(environment.CLOUDCLI_GITLAB_TOKEN, undefined);
  assert.equal(environment.GIT_TERMINAL_PROMPT, '0');
});

type FetchCall = { url: string; init: RequestInit };

async function captureMergeRequestFetch(overrides: Partial<CreatePullRequestInput> = {}): Promise<FetchCall> {
  const input: CreatePullRequestInput = {
    repoUrl: 'https://gitlab.example.com/team/app',
    owner: 'team',
    repo: 'app',
    branchName: 'feature/xyz',
    title: 'Add feature',
    body: '## Changes',
    baseBranch: 'main',
    token: TOKEN,
    ...overrides,
  };

  const calls: FetchCall[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(
      JSON.stringify({ iid: 42, web_url: 'https://gitlab.example.com/team/app/-/merge_requests/42' }),
      { status: 201 },
    );
  }) as typeof fetch;

  try {
    const result = await gitlabPlatform.createPullRequest(input, {});
    assert.deepEqual(result, { number: 42, url: 'https://gitlab.example.com/team/app/-/merge_requests/42' });
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(calls.length, 1);
  return calls[0];
}

test('createPullRequest posts a merge request to the url host over API v4', async () => {
  const { url, init } = await captureMergeRequestFetch();

  // The project path is addressed URL-encoded, groups included.
  assert.equal(url, 'https://gitlab.example.com/api/v4/projects/team%2Fapp/merge_requests');

  const headers = init.headers as Record<string, string>;
  assert.equal(headers['PRIVATE-TOKEN'], TOKEN);
  assert.equal(headers['Content-Type'], 'application/json');

  const payload = JSON.parse(String(init.body)) as Record<string, string>;
  assert.equal(payload.source_branch, 'feature/xyz');
  assert.equal(payload.target_branch, 'main');
  assert.equal(payload.title, 'Add feature');
  assert.equal(payload.description, '## Changes');
});

test('createPullRequest addresses a nested group as one encoded project path', async () => {
  const { url } = await captureMergeRequestFetch({ repoUrl: 'https://gitlab.com/a/b/c', owner: 'a/b', repo: 'c' });
  assert.equal(url, 'https://gitlab.com/api/v4/projects/a%2Fb%2Fc/merge_requests');
});

test('createPullRequest refuses to run without a token', async () => {
  await assert.rejects(
    () =>
      gitlabPlatform.createPullRequest(
        {
          repoUrl: 'https://gitlab.com/team/app',
          owner: 'team',
          repo: 'app',
          branchName: 'feature/xyz',
          title: 't',
          body: 'b',
          baseBranch: 'main',
          token: null,
        },
        {},
      ),
    /GitLab token required/,
  );
});

test('createPullRequest surfaces the api error message', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ message: '403 Forbidden' }), { status: 403 })) as typeof fetch;
  try {
    await assert.rejects(
      () =>
        gitlabPlatform.createPullRequest(
          {
            repoUrl: 'https://gitlab.com/team/app',
            owner: 'team',
            repo: 'app',
            branchName: 'feature/xyz',
            title: 't',
            body: 'b',
            baseBranch: 'main',
            token: TOKEN,
          },
          {},
        ),
      /403 Forbidden/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('getBranchUrl builds a web url on the url host with the GitLab tree path', () => {
  assert.equal(
    gitlabPlatform.getBranchUrl('team', 'app', 'feature/xyz', 'https://gitlab.example.com/team/app'),
    'https://gitlab.example.com/team/app/-/tree/feature/xyz',
  );
  assert.equal(
    gitlabPlatform.getBranchUrl('group', 'project', 'fix', 'https://gitlab.com/group/project'),
    'https://gitlab.com/group/project/-/tree/fix',
  );
});
