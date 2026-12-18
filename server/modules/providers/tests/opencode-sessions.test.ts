import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { OpenCodeSessionSynchronizer } from '@/modules/providers/list/opencode/opencode-session-synchronizer.provider.js';
import { beginOpenCodeSessionCreation } from '@/modules/providers/list/opencode/opencode-session-creation.provider.js';
import { OpenCodeSessionsProvider } from '@/modules/providers/list/opencode/opencode-sessions.provider.js';
import { appendImagesInputTag } from '@/shared/image-attachments.js';

const patchHomeDir = (nextHomeDir: string) => {
  const original = os.homedir;
  (os as any).homedir = () => nextHomeDir;
  return () => {
    (os as any).homedir = original;
  };
};

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'opencode-provider-db-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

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

const createOpenCodeDatabase = async (homeDir: string, workspacePath: string): Promise<void> => {
  const dataDir = path.join(homeDir, '.local', 'share', 'opencode');
  await mkdir(dataDir, { recursive: true });

  const db = new Database(path.join(dataDir, 'opencode.db'));
  try {
    db.exec(`
      CREATE TABLE project (
        id TEXT PRIMARY KEY,
        worktree TEXT NOT NULL,
        vcs TEXT,
        name TEXT,
        icon_url TEXT,
        icon_color TEXT,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        time_initialized INTEGER,
        sandboxes TEXT NOT NULL,
        commands TEXT,
        icon_url_override TEXT
      );

      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        parent_id TEXT,
        slug TEXT NOT NULL,
        directory TEXT NOT NULL,
        title TEXT NOT NULL,
        version TEXT NOT NULL,
        share_url TEXT,
        summary_additions INTEGER,
        summary_deletions INTEGER,
        summary_files INTEGER,
        summary_diffs TEXT,
        revert TEXT,
        permission TEXT,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        time_compacting INTEGER,
        time_archived INTEGER,
        workspace_id TEXT,
        path TEXT,
        agent TEXT,
        model TEXT,
        cost REAL NOT NULL DEFAULT 0,
        tokens_input INTEGER NOT NULL DEFAULT 0,
        tokens_output INTEGER NOT NULL DEFAULT 0,
        tokens_reasoning INTEGER NOT NULL DEFAULT 0,
        tokens_cache_read INTEGER NOT NULL DEFAULT 0,
        tokens_cache_write INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE
      );

      CREATE TABLE message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE
      );

      CREATE TABLE part (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL,
        FOREIGN KEY (message_id) REFERENCES message(id) ON DELETE CASCADE
      );

      CREATE INDEX part_session_idx ON part (session_id);
      CREATE INDEX session_project_idx ON session (project_id);
      CREATE INDEX message_session_time_created_id_idx ON message (session_id, time_created, id);
      CREATE INDEX part_message_id_id_idx ON part (message_id, id);
    `);

    db.prepare(
      'INSERT INTO project (id, worktree, time_created, time_updated, sandboxes) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'project-1',
      workspacePath,
      1_700_000_000_000,
      1_700_000_001_000,
      '[]',
    );
    db.prepare(`
      INSERT INTO session (
        id, project_id, slug, directory, title, version, time_created, time_updated, time_archived,
        tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'open-session-1',
      'project-1',
      'open-session-1',
      workspacePath,
      'OpenCode indexed title',
      '0.0.0',
      1_700_000_000_000,
      1_700_000_004_000,
      null,
      10,
      20,
      7,
      3,
      2,
    );
    db.prepare(`
      INSERT INTO session (
        id, project_id, parent_id, slug, directory, title, version, time_created, time_updated,
        time_archived, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read,
        tokens_cache_write
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'open-child-session-1',
      'project-1',
      'open-session-1',
      'open-child-session-1',
      workspacePath,
      'OpenCode child session',
      '0.0.0',
      1_700_000_002_000,
      1_700_000_005_000,
      null,
      5,
      10,
      2,
      1,
      1,
    );

    const userMessageData = JSON.stringify({
      role: 'user',
      time: { created: 1_700_000_001_000 },
      agent: 'test',
      model: { providerID: 'anthropic', modelID: 'claude' },
    });
    const assistantMessageData = JSON.stringify({
      role: 'assistant',
      time: { created: 1_700_000_002_000, completed: 1_700_000_003_000 },
      parentID: 'message-user',
      modelID: 'anthropic/claude-sonnet-4-5',
      providerID: 'anthropic',
      mode: 'default',
      agent: 'test',
      path: { cwd: '.', root: '.' },
      cost: 0.01,
      tokens: {
        input: 10,
        output: 20,
        reasoning: 0,
        cache: { read: 3, write: 2 },
      },
    });

    db.prepare(
      'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)',
    ).run('message-user', 'open-session-1', 1_700_000_001_000, 1_700_000_001_500, userMessageData);
    db.prepare(
      'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)',
    ).run('message-assistant', 'open-session-1', 1_700_000_002_000, 1_700_000_003_000, assistantMessageData);

    const insertPart = db.prepare(`
      INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    insertPart.run(
      'part-user-text',
      'message-user',
      'open-session-1',
      1_700_000_001_000,
      1_700_000_001_000,
      JSON.stringify({
        type: 'text',
        text: JSON.stringify('Build the OpenCode integration.'),
      }),
    );
    insertPart.run(
      'part-reasoning',
      'message-assistant',
      'open-session-1',
      1_700_000_002_000,
      1_700_000_002_000,
      JSON.stringify({
        type: 'reasoning',
        text: 'I will inspect the provider shape first.',
        time: { start: 0, end: 1 },
      }),
    );
    insertPart.run(
      'part-assistant-text',
      'message-assistant',
      'open-session-1',
      1_700_000_002_500,
      1_700_000_002_500,
      JSON.stringify({
        type: 'text',
        text: 'The provider is wired.',
      }),
    );
    insertPart.run(
      'part-tool',
      'message-assistant',
      'open-session-1',
      1_700_000_003_000,
      1_700_000_003_000,
      JSON.stringify({
        type: 'tool',
        tool: 'bash',
        callID: 'tool-call-1',
        state: {
          status: 'completed',
          input: { command: 'npm test' },
          output: 'ok',
          title: 'bash',
          metadata: {},
          time: { start: 0, end: 1 },
        },
      }),
    );
  } finally {
    db.close();
  }
};

test('OpenCode session synchronizer indexes sqlite sessions without deletable transcript paths', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'opencode-session-sync-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    await createOpenCodeDatabase(tempRoot, workspacePath);
    await withIsolatedDatabase(() => {
      sessionsDb.createAppSession('app-child-session-1', 'opencode', workspacePath);
      sessionsDb.assignProviderSessionId('app-child-session-1', 'open-child-session-1');

      const synchronizer = new OpenCodeSessionSynchronizer();
      const processed = synchronizer.synchronize();

      return Promise.resolve(processed).then(async (count) => {
        assert.equal(count, 1);
        const indexed = sessionsDb.getSessionById('open-session-1');
        assert.equal(indexed?.provider, 'opencode');
        assert.equal(indexed?.project_path, workspacePath);
        assert.equal(indexed?.custom_name, 'OpenCode indexed title');
        assert.equal(indexed?.jsonl_path, null);
        assert.equal(sessionsDb.getSessionById('app-child-session-1'), null);
        assert.equal(sessionsDb.getSessionByProviderSessionId('open-child-session-1'), null);

        sessionsDb.createAppSession('app-child-session-2', 'opencode', workspacePath);
        sessionsDb.assignProviderSessionId('app-child-session-2', 'open-child-session-1');
        await synchronizer.synchronize(new Date(1_700_000_004_500));
        assert.equal(
          sessionsDb.getSessionById('app-child-session-2')?.provider_session_id,
          'open-child-session-1',
        );
      });
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('OpenCode session synchronizer returns the app session id once provider mapping exists', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'opencode-session-sync-mapped-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    await createOpenCodeDatabase(tempRoot, workspacePath);
    await withIsolatedDatabase(() => {
      sessionsDb.createAppSession('app-session-1', 'opencode', workspacePath);
      sessionsDb.assignProviderSessionId('app-session-1', 'open-session-1');

      const synchronizer = new OpenCodeSessionSynchronizer();
      return synchronizer.synchronizeFile(path.join(tempRoot, '.local', 'share', 'opencode', 'opencode.db')).then((sessionId) => {
        assert.equal(sessionId, 'app-session-1');
        assert.equal(sessionsDb.getAllSessions().length, 1);
        assert.equal(sessionsDb.getSessionById('app-session-1')?.provider_session_id, 'open-session-1');
        assert.equal(sessionsDb.getSessionById('open-child-session-1'), null);
      });
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('OpenCode indexing returns immediately and reconciles the exact app mapping from fresh activity', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'opencode-session-sync-race-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    await createOpenCodeDatabase(tempRoot, workspacePath);
    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-session-race', 'opencode', workspacePath);
      const finishCreation = beginOpenCodeSessionCreation(workspacePath);
      const synchronizer = new OpenCodeSessionSynchronizer();
      let settled = false;
      const syncing = synchronizer.synchronizeFile(path.join(tempRoot, '.local', 'share', 'opencode', 'opencode.db'))
        .then((id) => { settled = true; return id; });
      await new Promise<void>((resolve) => setImmediate(resolve));
      const settledBeforeCreation = settled;
      const activity = Date.now() + 1_000;
      try {
        const native = new Database(path.join(tempRoot, '.local/share/opencode/opencode.db'));
        try { native.prepare('UPDATE session SET time_updated = ? WHERE id = ?').run(activity, 'open-session-1'); }
        finally { native.close(); }
        // The SDK response supplies the exact native id, captured by the writer.
        sessionsDb.assignProviderSessionId('app-session-race', 'open-session-1');
      } finally { finishCreation(); }
      assert.equal(await syncing, null, 'unconfirmed native ids are deferred, not guessed');
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(settledBeforeCreation, true);
      assert.equal(sessionsDb.getAllSessions().length, 1);
      assert.equal(sessionsDb.getSessionById('app-session-race')?.provider_session_id, 'open-session-1');
      assert.equal(sessionsDb.getSessionById('app-session-race')?.updated_at, new Date(activity).toISOString());
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('an unrelated OpenCode chat cannot claim an unsent context fork, even during another app creation', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'opencode-unsent-fork-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    await createOpenCodeDatabase(tempRoot, workspacePath);
    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('planning', 'claude', workspacePath);
      sessionsDb.createAppSession('unsent-fork', 'opencode', workspacePath, 'Execution', {
        forkedFromSessionId: 'planning', model: 'provider/model', permissionMode: 'default',
      });
      sessionsDb.createAppSession('active-creation', 'opencode', workspacePath);
      const finishCreation = beginOpenCodeSessionCreation(workspacePath);
      const syncing = new OpenCodeSessionSynchronizer().synchronize();
      try {
        // This operation created a different native session from the DB snapshot.
        sessionsDb.assignProviderSessionId('active-creation', 'actual-sdk-session');
      } finally { finishCreation(); }
      await syncing;
      assert.equal(sessionsDb.getSessionById('unsent-fork')?.provider_session_id, null);
      assert.equal(sessionsDb.getSessionById('unsent-fork')?.forked_from_session_id, 'planning');
      assert.equal(sessionsDb.getSessionByProviderSessionId('open-session-1')?.session_id, 'open-session-1');
      assert.equal(sessionsDb.getSessionById('active-creation')?.provider_session_id, 'actual-sdk-session');
      assert.equal(sessionsDb.getAllSessions().length, 4);
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('a failed OpenCode creation releases watcher indexing without claiming the unsent app session', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'opencode-failed-creation-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    await createOpenCodeDatabase(tempRoot, workspacePath);
    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('unsent', 'opencode', workspacePath);
      const finishCreation = beginOpenCodeSessionCreation(workspacePath);
      const syncing = new OpenCodeSessionSynchronizer().synchronize();
      finishCreation();
      await syncing;
      assert.equal(sessionsDb.getSessionById('unsent')?.provider_session_id, null);
      assert.equal(sessionsDb.getAllSessions().length, 2);
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('known sessions and other projects remain available while a creation is pending', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'opencode-nonblocking-index-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  const otherPath = path.join(tempRoot, 'other');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    await createOpenCodeDatabase(tempRoot, workspacePath);
    const native = new Database(path.join(tempRoot, '.local/share/opencode/opencode.db'));
    try {
      native.prepare(`INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated)
        VALUES ('other-native', 'project-1', 'other-native', ?, 'Other project', '0.0.0', ?, ?)`)
        .run(otherPath, 1_700_000_000_000, 1_700_000_003_000);
    } finally { native.close(); }
    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('creating', 'opencode', workspacePath);
      const finishCreation = beginOpenCodeSessionCreation(workspacePath);
      const syncing = new OpenCodeSessionSynchronizer().synchronize();
      let completedBeforeCreation = false;
      let otherWasVisible = false;
      try {
        completedBeforeCreation = await Promise.race([syncing.then(() => true), new Promise<boolean>((resolve) => setImmediate(() => resolve(false)))]);
        otherWasVisible = Boolean(sessionsDb.getSessionByProviderSessionId('other-native'));
        sessionsDb.assignProviderSessionId('creating', 'open-session-1');
      } finally { finishCreation(); await syncing; }
      assert.equal(completedBeforeCreation, true);
      assert.equal(otherWasVisible, true);
      assert.equal(sessionsDb.getSessionById('creating')?.provider_session_id, 'open-session-1');

      const finishAnother = beginOpenCodeSessionCreation(workspacePath);
      const known = new OpenCodeSessionSynchronizer().synchronizeFile(path.join(tempRoot, '.local/share/opencode/opencode.db'));
      let knownCompleted = false;
      try {
        knownCompleted = await Promise.race([known.then(() => true), new Promise<boolean>((resolve) => setImmediate(() => resolve(false)))]);
      } finally { finishAnother(); await known; }
      assert.equal(knownCompleted, true, 'an already mapped native session never waits for another creation');
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('OpenCode scans cannot replace newer indexed activity with an older native snapshot', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'opencode-monotonic-index-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    await createOpenCodeDatabase(tempRoot, workspacePath);
    await withIsolatedDatabase(async () => {
      const newer = new Date(1_700_000_009_000).toISOString();
      sessionsDb.createSession('open-session-1', 'opencode', workspacePath, 'Newer title', undefined, newer, null);
      await new OpenCodeSessionSynchronizer().synchronize();
      const row = sessionsDb.getSessionByProviderSessionId('open-session-1')!;
      assert.equal(row.updated_at, newer);
      assert.equal(row.custom_name, 'Newer title');
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('OpenCode sessions provider strips <images_input> from user turns and exposes attachments', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'opencode-session-images-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    await createOpenCodeDatabase(tempRoot, workspacePath);

    // Rewrite the user text part with the tagged prompt the runtime sends.
    const taggedPrompt = appendImagesInputTag('Look at this screenshot.', [
      { path: 'C:/Users/x/.cloudcli/assets/shot.png' },
    ]);
    const db = new Database(path.join(tempRoot, '.local', 'share', 'opencode', 'opencode.db'));
    try {
      db.prepare('UPDATE part SET data = ? WHERE id = ?').run(
        JSON.stringify({ type: 'text', text: taggedPrompt }),
        'part-user-text',
      );
    } finally {
      db.close();
    }

    const provider = new OpenCodeSessionsProvider();
    const history = await provider.fetchHistory('open-session-1');
    const userMessage = history.messages.find((message) => message.kind === 'text' && message.role === 'user');

    assert.equal(userMessage?.content, 'Look at this screenshot.');
    assert.deepEqual(userMessage?.images, [{ path: 'C:/Users/x/.cloudcli/assets/shot.png' }]);
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('OpenCode sessions provider normalizes quoted live text and skips user echoes', () => {
  const provider = new OpenCodeSessionsProvider();
  const normalized = provider.normalizeMessage({
    type: 'text',
    sessionID: 'open-session-live',
    text: JSON.stringify('hello bro'),
  }, null);

  assert.equal(normalized.length, 1);
  assert.equal(normalized[0]?.kind, 'stream_delta');
  assert.equal(normalized[0]?.content, 'hello bro');

  const userEcho = provider.normalizeMessage({
    type: 'text',
    sessionID: 'open-session-live',
    role: 'user',
    text: 'hello bro',
  }, null);

  assert.deepEqual(userEcho, []);
});

// `opencode run --format json` (1.18) nests each event payload under `part`.
const normalizeLiveEvent = (event: Record<string, unknown>) =>
  new OpenCodeSessionsProvider().normalizeMessage(event, 'app-session');

test('OpenCode sessions provider shows live text nested in part as an assistant row', () => {
  const [message] = normalizeLiveEvent({
    type: 'text',
    sessionID: 'ses_1',
    part: { type: 'text', text: 'ok', messageID: 'msg_1' },
  });

  assert.equal(message?.kind, 'text');
  assert.equal(message?.role, 'assistant');
  assert.equal(message?.content, 'ok');
});

test('OpenCode sessions provider keeps two text parts of one step as separate rows', () => {
  const textPart = (id: string, text: string) => normalizeLiveEvent({
    type: 'text',
    part: { id, messageID: 'msg_1', sessionID: 'ses_1', type: 'text', text },
  });
  const [first] = textPart('prt_1', 'Checking.');
  const [second] = textPart('prt_2', 'Done.');

  assert.deepEqual(
    [first, second].map((message) => [message?.kind, message?.id, message?.content]),
    [['text', 'msg_1_prt_1', 'Checking.'], ['text', 'msg_1_prt_2', 'Done.']],
  );
});

test('OpenCode sessions provider shows live reasoning nested in part as thinking', () => {
  const [message] = normalizeLiveEvent({
    type: 'reasoning',
    sessionID: 'ses_1',
    part: { type: 'reasoning', text: 'multiplying first' },
  });

  assert.equal(message?.kind, 'thinking');
  assert.equal(message?.content, 'multiplying first');
});

test('OpenCode sessions provider gives a finished live tool its name, input and output', () => {
  const [message] = normalizeLiveEvent({
    type: 'tool_use',
    sessionID: 'ses_1',
    part: {
      type: 'tool',
      tool: 'bash',
      callID: 'call_1',
      state: { status: 'completed', input: { command: 'echo hi' }, output: 'hi\n' },
    },
  });

  assert.equal(message?.kind, 'tool_use');
  assert.equal(message?.toolName, 'bash');
  assert.equal(message?.toolId, 'call_1');
  assert.deepEqual(message?.toolInput, { command: 'echo hi' });
  assert.deepEqual(message?.toolResult, { content: 'hi\n', isError: false });
});

test('OpenCode sessions provider reports a failed live tool as an error result', () => {
  const [message] = normalizeLiveEvent({
    type: 'tool_use',
    sessionID: 'ses_1',
    part: {
      type: 'tool',
      tool: 'read',
      callID: 'call_2',
      state: { status: 'error', input: { filePath: '/tmp/x' }, error: 'File not found: /tmp/x' },
    },
  });

  assert.equal(message?.toolName, 'read');
  assert.deepEqual(message?.toolResult, { content: 'File not found: /tmp/x', isError: true });
});

test('OpenCode sessions provider shows the message of an error event object', () => {
  const [message] = normalizeLiveEvent({
    type: 'error',
    sessionID: 'ses_1',
    error: { name: 'UnknownError', data: { message: 'Unexpected server error.', ref: 'err_1' } },
  });

  assert.equal(message?.kind, 'error');
  assert.equal(message?.content, 'Unexpected server error.');
});

test('OpenCode sessions provider falls back to the name of an error event without a message', () => {
  const [byName] = normalizeLiveEvent({ type: 'error', error: { name: 'ProviderAuthError' } });
  const [byModel] = normalizeLiveEvent({
    type: 'error',
    error: { name: 'ProviderModelNotFoundError', data: { providerID: 'openai', modelID: 'gpt-old' } },
  });
  const [byData] = normalizeLiveEvent({ type: 'error', error: { name: 'APIError', data: { statusCode: 429 } } });

  assert.equal(byName?.content, 'ProviderAuthError');
  assert.equal(byModel?.content, 'ProviderModelNotFoundError: openai/gpt-old');
  assert.equal(byData?.content, 'APIError: {"statusCode":429}');
});

test('OpenCode sessions provider gives live parts the id the history reader gives them', () => {
  const part = { id: 'prt_1', messageID: 'msg_1', sessionID: 'ses_1' };
  const [text] = normalizeLiveEvent({ type: 'text', part: { ...part, type: 'text', text: 'ok' } });
  const [reasoning] = normalizeLiveEvent({ type: 'reasoning', part: { ...part, type: 'reasoning', text: 'hmm' } });
  const [tool] = normalizeLiveEvent({
    type: 'tool_use',
    part: { ...part, type: 'tool', tool: 'bash', callID: 'call_1', state: { status: 'completed', output: '' } },
  });

  assert.equal(text?.id, 'msg_1_prt_1');
  assert.equal(reasoning?.id, 'msg_1_prt_1');
  assert.equal(tool?.id, 'msg_1_prt_1');
});

test('OpenCode sessions provider keeps reading flat live events', () => {
  const [text] = normalizeLiveEvent({ type: 'text', text: 'flat' });
  const [error] = normalizeLiveEvent({ type: 'error', error: 'flat error' });

  assert.equal(text?.kind, 'stream_delta');
  assert.equal(text?.content, 'flat');
  assert.equal(error?.content, 'flat error');
});

test('OpenCode sessions provider reads sqlite history and token usage', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'opencode-session-history-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    await createOpenCodeDatabase(tempRoot, workspacePath);
    const provider = new OpenCodeSessionsProvider();
    const history = await provider.fetchHistory('open-session-1');

    assert.equal(history.total, 4);
    assert.equal(history.messages[0]?.kind, 'text');
    assert.equal(history.messages[0]?.role, 'user');
    assert.equal(history.messages[0]?.content, 'Build the OpenCode integration.');
    assert.equal(history.messages[1]?.kind, 'thinking');
    assert.equal(history.messages[2]?.content, 'The provider is wired.');
    assert.equal(history.messages[3]?.kind, 'tool_use');
    assert.deepEqual(history.messages[3]?.toolResult, { content: 'ok', isError: false });
    assert.deepEqual(history.tokenUsage, {
      used: 42,
      inputTokens: 13,
      outputTokens: 20,
      breakdown: {
        input: 13,
        output: 20,
      },
    });

    const paged = await provider.fetchHistory('open-session-1', { limit: 2, offset: 0 });
    assert.equal(paged.messages.length, 2);
    assert.equal(paged.hasMore, true);
    assert.equal(paged.messages[0]?.content, 'The provider is wired.');
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

const QUESTION_TOOL_STATE = {
  status: 'completed',
  input: {
    questions: [
      { question: 'Which color?', header: 'Color', options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }] },
      {
        question: 'Which sizes?',
        header: 'Sizes',
        multiple: true,
        options: [{ label: 'Small', description: '' }, { label: 'Large, wide', description: '' }],
      },
    ],
  },
  output: 'User has answered your questions: "Which color?"="Red", "Which sizes?"="Small, Large, wide".',
  title: 'Asked 2 questions',
  // OpenCode keeps the picked labels as one list per question.
  metadata: { answers: [['Red'], ['Small', 'Large, wide']] },
  time: { start: 0, end: 1 },
};

test('OpenCode sessions provider shows a live question call as the question card with its answers', () => {
  const [message] = normalizeLiveEvent({
    type: 'tool_use',
    sessionID: 'ses_1',
    part: { type: 'tool', tool: 'question', callID: 'call_q', state: QUESTION_TOOL_STATE },
  });

  assert.equal(message?.toolName, 'AskUserQuestion');
  const input = message?.toolInput as { questions: Array<{ multiSelect?: boolean }>; answers?: unknown } | undefined;
  assert.equal(input?.questions[1]?.multiSelect, true);
  assert.deepEqual(input?.answers, { 'Which color?': 'Red', 'Which sizes?': 'Small, Large, wide' });
  assert.equal(message?.toolResult?.isError, false);
});

test('OpenCode history hides the error of a stopped turn and shows question calls as question cards', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'opencode-session-stopped-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    await createOpenCodeDatabase(tempRoot, workspacePath);
    const db = new Database(path.join(tempRoot, '.local', 'share', 'opencode', 'opencode.db'));
    try {
      const insertMessage = db.prepare(
        'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)',
      );
      const insertPart = db.prepare(
        'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)',
      );
      // Stopping a turn aborts the session, which stores this on the message it interrupted.
      insertMessage.run('message-stopped', 'open-session-1', 1_700_000_005_000, 1_700_000_005_000, JSON.stringify({
        role: 'assistant',
        error: { name: 'MessageAbortedError', data: { message: 'The operation was aborted.' } },
      }));
      insertMessage.run('message-failed', 'open-session-1', 1_700_000_006_000, 1_700_000_006_000, JSON.stringify({
        role: 'assistant',
        error: { name: 'APIError', data: { message: 'Rate limit exceeded' } },
      }));
      insertPart.run('part-question', 'message-failed', 'open-session-1', 1_700_000_006_000, 1_700_000_006_000, JSON.stringify({
        type: 'tool',
        tool: 'question',
        callID: 'call_q',
        state: QUESTION_TOOL_STATE,
      }));
    } finally {
      db.close();
    }

    const history = await new OpenCodeSessionsProvider().fetchHistory('open-session-1');
    const errors = history.messages.filter((message) => message.kind === 'error');
    assert.equal(errors.length, 1, 'only the real failure shows as an error');
    assert.match(String(errors[0]?.content), /Rate limit exceeded/);

    const card = history.messages.find((message) => message.toolId === 'call_q');
    assert.equal(card?.toolName, 'AskUserQuestion');
    const cardInput = card?.toolInput as { answers?: unknown } | undefined;
    assert.deepEqual(cardInput?.answers, { 'Which color?': 'Red', 'Which sizes?': 'Small, Large, wide' });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

/**
 * Seeds a single OpenCode session with a controllable stored title and first
 * user message. Uses a minimal schema (only the columns the synchronizer reads)
 * with a plain-text user part so the derived name is unambiguous.
 */
const seedOpenCodeSession = async (
  homeDir: string,
  workspacePath: string,
  options: { sessionId: string; title: string | null; firstUserText: string },
): Promise<void> => {
  const dataDir = path.join(homeDir, '.local', 'share', 'opencode');
  await mkdir(dataDir, { recursive: true });

  const db = new Database(path.join(dataDir, 'opencode.db'));
  try {
    db.exec(`
      CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT);
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        parent_id TEXT,
        directory TEXT,
        title TEXT,
        time_created INTEGER,
        time_updated INTEGER,
        time_archived INTEGER
      );
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    `);

    db.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)').run('project-1', workspacePath);
    db.prepare(`
      INSERT INTO session (id, project_id, directory, title, time_created, time_updated, time_archived)
      VALUES (?, ?, ?, ?, ?, ?, NULL)
    `).run(options.sessionId, 'project-1', workspacePath, options.title, 1_700_000_000_000, 1_700_000_001_000);
    db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)')
      .run('message-user', options.sessionId, 1_700_000_001_000, JSON.stringify({ role: 'user' }));
    db.prepare('INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?, ?, ?, ?, ?)')
      .run(
        'part-user',
        'message-user',
        options.sessionId,
        1_700_000_001_000,
        // OpenCode persists the prompt as a JSON string literal inside the text
        // field, so double-encode it here to exercise the unwrap on read.
        JSON.stringify({ type: 'text', text: JSON.stringify(options.firstUserText) }),
      );
  } finally {
    db.close();
  }
};

test('OpenCode synchronizer preserves the title assigned when CloudCLI creates a session', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'opencode-session-sync-app-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    // Both provider-owned values differ from the CloudCLI title so either one
    // leaking through would change the assertion below.
    await seedOpenCodeSession(tempRoot, workspacePath, {
      sessionId: 'oc-app-1',
      title: 'OpenCode generated title',
      firstUserText: 'OpenCode first user prompt',
    });
    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-1', 'opencode', workspacePath, 'Fix the checkout crash');
      sessionsDb.assignProviderSessionId('app-1', 'oc-app-1');

      await new OpenCodeSessionSynchronizer().synchronize();

      assert.equal(sessionsDb.getSessionById('app-1')?.custom_name, 'Fix the checkout crash');
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('OpenCode synchronizer keeps the stored title for indexed sessions', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'opencode-session-sync-indexed-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    await seedOpenCodeSession(tempRoot, workspacePath, {
      sessionId: 'oc-indexed-1',
      title: 'OpenCode generated title',
      firstUserText: 'This prompt should be ignored',
    });
    await withIsolatedDatabase(async () => {
      await new OpenCodeSessionSynchronizer().synchronize();

      assert.equal(sessionsDb.getSessionById('oc-indexed-1')?.custom_name, 'OpenCode generated title');
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});
