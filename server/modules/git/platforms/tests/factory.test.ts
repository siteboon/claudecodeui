import assert from 'node:assert/strict';
import test from 'node:test';

import { PLATFORMS } from '@/modules/git/platforms/constants.js';
import { createGitPlatform, detectGitPlatform } from '@/modules/git/platforms/factory.js';
import { githubPlatform } from '@/modules/git/platforms/github-platform.js';
import { gitlabPlatform } from '@/modules/git/platforms/gitlab-platform.js';

test('detectGitPlatform recognises github.com over https and ssh and scp-like forms', () => {
  assert.equal(detectGitPlatform('https://github.com/owner/repo.git'), PLATFORMS.GITHUB);
  assert.equal(detectGitPlatform('https://github.com/owner/repo'), PLATFORMS.GITHUB);
  assert.equal(detectGitPlatform('ssh://git@github.com/owner/repo.git'), PLATFORMS.GITHUB);
  assert.equal(detectGitPlatform('git@github.com:owner/repo.git'), PLATFORMS.GITHUB);
});

test('detectGitPlatform recognises gitlab.com by host', () => {
  assert.equal(detectGitPlatform('https://gitlab.com/group/project.git'), PLATFORMS.GITLAB);
  assert.equal(detectGitPlatform('git@gitlab.com:group/project.git'), PLATFORMS.GITLAB);
  assert.equal(detectGitPlatform('ssh://git@gitlab.com:2222/group/project.git'), PLATFORMS.GITLAB);
});

test('detectGitPlatform recognises a self-hosted host containing gitlab', () => {
  assert.equal(detectGitPlatform('https://gitlab.example.com/group/project.git'), PLATFORMS.GITLAB);
  assert.equal(detectGitPlatform('git@gitlab.internal:group/project.git'), PLATFORMS.GITLAB);
});

test('detectGitPlatform defaults an unknown host to github', () => {
  // Before GitLab support every URL was treated as GitHub's; an unknown host
  // must keep that behaviour, not guess at GitLab.
  assert.equal(detectGitPlatform('https://bitbucket.org/owner/repo.git'), PLATFORMS.GITHUB);
  assert.equal(detectGitPlatform('https://git.example.com/team/repo.git'), PLATFORMS.GITHUB);
  assert.equal(detectGitPlatform('git@git.foo.com:team/repo.git'), PLATFORMS.GITHUB);
});

test('detectGitPlatform defaults empty input to github', () => {
  assert.equal(detectGitPlatform(''), PLATFORMS.GITHUB);
});

test('detectGitPlatform is case-insensitive about the host', () => {
  assert.equal(detectGitPlatform('https://GitHub.COM/owner/repo.git'), PLATFORMS.GITHUB);
  assert.equal(detectGitPlatform('https://GitLab.Example.COM/group/project.git'), PLATFORMS.GITLAB);
});

test('createGitPlatform returns the implementation for each platform id', () => {
  assert.equal(createGitPlatform(PLATFORMS.GITHUB), githubPlatform);
  assert.equal(createGitPlatform(PLATFORMS.GITLAB), gitlabPlatform);
});

test('platforms carry the credential type their tokens are stored under', () => {
  assert.equal(githubPlatform.credentialType, 'github_token');
  assert.equal(gitlabPlatform.credentialType, 'gitlab_token');
  assert.notEqual(githubPlatform.credentialType, gitlabPlatform.credentialType);
});
