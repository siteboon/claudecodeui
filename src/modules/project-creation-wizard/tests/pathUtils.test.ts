import assert from 'node:assert/strict';

import { test } from 'vitest';

import {
  detectGitPlatform,
  isCloneWorkflow,
  isSshGitUrl,
  shouldShowGithubAuthentication,
} from '@/modules/project-creation-wizard/utils/pathUtils';

test('detectGitPlatform recognises github.com over every URL shape', () => {
  assert.equal(detectGitPlatform('https://github.com/username/repository.git'), 'github');
  assert.equal(detectGitPlatform('git@github.com:username/repository.git'), 'github');
  assert.equal(detectGitPlatform('ssh://git@github.com/username/repository.git'), 'github');
});

test('detectGitPlatform treats any host containing gitlab as GitLab', () => {
  assert.equal(detectGitPlatform('https://gitlab.com/group/project.git'), 'gitlab');
  assert.equal(detectGitPlatform('https://gitlab.example.com/team/app.git'), 'gitlab');
  assert.equal(detectGitPlatform('git@gitlab.com:group/subgroup/project.git'), 'gitlab');
  assert.equal(detectGitPlatform('ssh://git@gitlab.example.com:2222/team/app.git'), 'gitlab');
});

test('detectGitPlatform keeps unknown hosts on the historic GitHub default', () => {
  assert.equal(detectGitPlatform('https://git.selfhosted.example/team/app.git'), 'github');
  assert.equal(detectGitPlatform('https://bitbucket.org/workspace/repo.git'), 'github');
  assert.equal(detectGitPlatform('git@github.com.evil.example:username/repository.git'), 'github');
});

test('detectGitPlatform falls back to github for empty or unparseable input', () => {
  assert.equal(detectGitPlatform(''), 'github');
  assert.equal(detectGitPlatform('   '), 'github');
  assert.equal(detectGitPlatform('not a url'), 'github');
});

test('ssh detection still gates authentication UI', () => {
  assert.equal(isSshGitUrl('git@github.com:user/repo.git'), true);
  assert.equal(isSshGitUrl('ssh://git@github.com/user/repo.git'), true);
  assert.equal(isSshGitUrl('https://github.com/user/repo.git'), false);
  assert.equal(shouldShowGithubAuthentication('git@github.com:user/repo.git'), false);
  assert.equal(shouldShowGithubAuthentication('https://github.com/user/repo.git'), true);
  assert.equal(shouldShowGithubAuthentication('  '), false);
});

test('any non-empty URL starts the clone workflow', () => {
  assert.equal(isCloneWorkflow(''), false);
  assert.equal(isCloneWorkflow('   '), false);
  assert.equal(isCloneWorkflow('https://gitlab.com/group/project.git'), true);
});
