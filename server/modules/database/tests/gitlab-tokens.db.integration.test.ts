import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  getConnection,
  gitlabTokensDb,
  githubTokensDb,
  initializeDatabase,
} from '@/modules/database/index.js';

const USER_ID = 1;

async function withDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'gitlab-tokens-db-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await writeFile(databasePath, '');
  await initializeDatabase();

  // user_credentials cascades from users(id), so a user row has to exist first.
  getConnection()
    .prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)')
    .run(USER_ID, 'tester', 'hash');

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('createGitlabToken stores the token under the gitlab_token credential type', async () => {
  await withDatabase(() => {
    const result = gitlabTokensDb.createGitlabToken(USER_ID, 'work', 'glpat_token1234567890');
    assert.ok(result);

    const row = getConnection()
      .prepare('SELECT credential_type FROM user_credentials WHERE id = ?')
      .get(result.id) as { credential_type: string };
    assert.equal(row.credential_type, 'gitlab_token');
  });
});

test('getGitlabTokens returns the safe shape without the credential value', async () => {
  await withDatabase(() => {
    gitlabTokensDb.createGitlabToken(USER_ID, 'work', 'glpat_token1234567890');
    const tokens = gitlabTokensDb.getGitlabTokens(USER_ID);
    assert.equal(tokens.length, 1);
    assert.equal(tokens[0].credential_name, 'work');
    assert.ok(!('credential_value' in tokens[0]), 'the raw token must not be exposed');
    assert.ok(JSON.stringify(tokens).includes('glpat_token1234567890') === false);
  });
});

test('getActiveGitlabToken returns the active token value only', async () => {
  await withDatabase(() => {
    assert.equal(gitlabTokensDb.getActiveGitlabToken(USER_ID), null);

    const created = gitlabTokensDb.createGitlabToken(USER_ID, 'work', 'glpat_active1234567890');
    assert.equal(gitlabTokensDb.getActiveGitlabToken(USER_ID), 'glpat_active1234567890');

    gitlabTokensDb.updateGitlabToken(USER_ID, Number(created.id), false);
    assert.equal(gitlabTokensDb.getActiveGitlabToken(USER_ID), null);
  });
});

test('getGitlabTokenById returns the gitlab_token compatibility field', async () => {
  await withDatabase(() => {
    const created = gitlabTokensDb.createGitlabToken(USER_ID, 'work', 'glpat_lookup1234567890');

    const row = gitlabTokensDb.getGitlabTokenById(USER_ID, Number(created.id));
    assert.ok(row);
    assert.equal(row.gitlab_token, 'glpat_lookup1234567890');
    assert.equal(row.credential_type, 'gitlab_token');
    assert.equal(row.is_active, 1);
  });
});

test('getGitlabTokenById filters on credential_type = gitlab_token', async () => {
  await withDatabase(() => {
    // The historical bug: a lookup that ignored the credential type answered
    // a GitLab token request with the user's GitHub token.
    const githubToken = githubTokensDb.createGithubToken(USER_ID, 'gh', 'ghp_github1234567890');

    const row = gitlabTokensDb.getGitlabTokenById(USER_ID, Number(githubToken.id));
    assert.equal(row, null, 'a github_token row must never satisfy a GitLab token lookup');
    assert.equal(gitlabTokensDb.getActiveGitlabToken(USER_ID), null);
  });
});

test('gitlab and github tokens live in separate credential namespaces', async () => {
  await withDatabase(() => {
    const gitlabToken = gitlabTokensDb.createGitlabToken(USER_ID, 'gl', 'glpat_gitlab1234567890');

    assert.equal(gitlabTokensDb.getGitlabTokens(USER_ID).length, 1);
    assert.equal(githubTokensDb.getGithubTokens(USER_ID).length, 0);
    assert.equal(gitlabTokensDb.getActiveGitlabToken(USER_ID), 'glpat_gitlab1234567890');
    assert.equal(githubTokensDb.getActiveGithubToken(USER_ID), null);

    assert.equal(gitlabTokensDb.deleteGitlabToken(USER_ID, Number(gitlabToken.id)), true);
    assert.equal(gitlabTokensDb.getGitlabTokens(USER_ID).length, 0);
  });
});
