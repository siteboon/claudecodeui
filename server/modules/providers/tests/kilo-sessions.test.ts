import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { KiloSessionSynchronizer } from '@/modules/providers/list/kilo/kilo-session-synchronizer.provider.js';
import { KiloSessionsProvider } from '@/modules/providers/list/kilo/kilo-sessions.provider.js';
import { appendImagesInputTag } from '@/shared/image-attachments.js';

const patchHomeDir = (nextHomeDir: string) => {
  const original = os.homedir;
  // Kilo prefers XDG_DATA_HOME for its database and XDG_CONFIG_HOME for its
  // config: leave them inherited and the fixtures would read an unrelated
  // installation's rows instead of the seeded ones.
  const previousXdgDataHome = process.env.XDG_DATA_HOME;
  const previousXdgConfigHome = process.env.XDG_CONFIG_HOME;
  process.env.XDG_DATA_HOME = path.join(nextHomeDir, '.local', 'share');
  process.env.XDG_CONFIG_HOME = path.join(nextHomeDir, '.config');
  (os as any).homedir = () => nextHomeDir;
  return () => {
    (os as any).homedir = original;
    if (previousXdgDataHome === undefined) {
      delete process.env.XDG_DATA_HOME;
    } else {
      process.env.XDG_DATA_HOME = previousXdgDataHome;
    }
    if (previousXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = previousXdgConfigHome;
    }
  };
};

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'kilo-provider-db-'));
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

const createKiloDatabase = async (homeDir: string, workspacePath: string): Promise<void> => {
  const dataDir = path.join(homeDir, '.local', 'share', 'kilo');
  await mkdir(dataDir, { recursive: true });

  const db = new Database(path.join(dataDir, 'kilo.db'));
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
      'kilo-session-1',
      'project-1',
      'kilo-session-1',
      workspacePath,
      'Kilo indexed title',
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
      'kilo-child-session-1',
      'project-1',
      'kilo-session-1',
      'kilo-child-session-1',
      workspacePath,
      'Kilo child session',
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
    ).run('message-user', 'kilo-session-1', 1_700_000_001_000, 1_700_000_001_500, userMessageData);
    db.prepare(
      'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)',
    ).run('message-assistant', 'kilo-session-1', 1_700_000_002_000, 1_700_000_003_000, assistantMessageData);

    const insertPart = db.prepare(`
      INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    insertPart.run(
      'part-user-text',
      'message-user',
      'kilo-session-1',
      1_700_000_001_000,
      1_700_000_001_000,
      JSON.stringify({
        type: 'text',
        text: JSON.stringify('Build the Kilo integration.'),
      }),
    );
    insertPart.run(
      'part-reasoning',
      'message-assistant',
      'kilo-session-1',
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
      'kilo-session-1',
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
      'kilo-session-1',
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

test('Kilo session synchronizer indexes sqlite sessions without deletable transcript paths', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'kilo-session-sync-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    await createKiloDatabase(tempRoot, workspacePath);
    await withIsolatedDatabase(() => {
      sessionsDb.createAppSession('app-kilo-child-1', 'kilo', workspacePath);
      sessionsDb.assignProviderSessionId('app-kilo-child-1', 'kilo-child-session-1');

      const synchronizer = new KiloSessionSynchronizer();
      const processed = synchronizer.synchronize();

      return Promise.resolve(processed).then(async (count) => {
        assert.equal(count, 1);
        const indexed = sessionsDb.getSessionById('kilo-session-1');
        assert.equal(indexed?.provider, 'kilo');
        assert.equal(indexed?.project_path, workspacePath);
        assert.equal(indexed?.custom_name, 'Kilo indexed title');
        assert.equal(indexed?.jsonl_path, null);
        assert.equal(sessionsDb.getSessionById('app-kilo-child-1'), null);
        assert.equal(sessionsDb.getSessionByProviderSessionId('kilo-child-session-1'), null);

        sessionsDb.createAppSession('app-kilo-child-2', 'kilo', workspacePath);
        sessionsDb.assignProviderSessionId('app-kilo-child-2', 'kilo-child-session-1');
        await synchronizer.synchronize(new Date(1_700_000_004_500));
        assert.equal(
          sessionsDb.getSessionById('app-kilo-child-2')?.provider_session_id,
          'kilo-child-session-1',
        );
      });
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Kilo session synchronizer returns the app session id once provider mapping exists', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'kilo-session-sync-mapped-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    await createKiloDatabase(tempRoot, workspacePath);
    await withIsolatedDatabase(() => {
      sessionsDb.createAppSession('app-kilo-1', 'kilo', workspacePath);
      sessionsDb.assignProviderSessionId('app-kilo-1', 'kilo-session-1');

      const synchronizer = new KiloSessionSynchronizer();
      return synchronizer.synchronizeFile(path.join(tempRoot, '.local', 'share', 'kilo', 'kilo.db')).then((sessionId) => {
        assert.equal(sessionId, 'app-kilo-1');
        assert.equal(sessionsDb.getAllSessions().length, 1);
        assert.equal(sessionsDb.getSessionById('app-kilo-1')?.provider_session_id, 'kilo-session-1');
        assert.equal(sessionsDb.getSessionById('kilo-child-session-1'), null);
      });
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Kilo session synchronizer adopts the pending app session before watcher sync creates a duplicate', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'kilo-session-sync-race-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    await createKiloDatabase(tempRoot, workspacePath);
    await withIsolatedDatabase(() => {
      sessionsDb.createAppSession('app-kilo-race', 'kilo', workspacePath);

      const synchronizer = new KiloSessionSynchronizer();
      return synchronizer.synchronizeFile(path.join(tempRoot, '.local', 'share', 'kilo', 'kilo.db')).then((sessionId) => {
        assert.equal(sessionId, 'app-kilo-race');
        assert.equal(sessionsDb.getAllSessions().length, 1);
        assert.equal(sessionsDb.getSessionById('app-kilo-race')?.provider_session_id, 'kilo-session-1');
      });
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('an unrelated external Kilo session does not bind to a stale unmapped chat', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'kilo-session-stale-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    await createKiloDatabase(tempRoot, workspacePath);
    await withIsolatedDatabase(() => {
      // An app chat whose runtime announcement will never come: after this
      // shift, its row is older than the adoption window and still unmapped.
      sessionsDb.createAppSession('stale-kilo-chat', 'kilo', workspacePath);
      const realNow = Date.now;
      Date.now = () => realNow() + 2 * 60 * 60 * 1000;
      return new KiloSessionSynchronizer()
        .synchronizeFile(path.join(tempRoot, '.local', 'share', 'kilo', 'kilo.db'))
        .then((sessionId) => {
          assert.notEqual(sessionId, 'stale-kilo-chat');
          assert.equal(sessionsDb.getSessionById('stale-kilo-chat')?.provider_session_id, null);
          // The external session is indexed as its own row instead.
          assert.equal(sessionsDb.getSessionByProviderSessionId(sessionId ?? '')?.project_path, workspacePath);
        })
        .finally(() => {
          Date.now = realNow;
        });
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Kilo sessions provider strips <images_input> from user turns and exposes attachments', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'kilo-session-images-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    await createKiloDatabase(tempRoot, workspacePath);

    // Rewrite the user text part with the tagged prompt the runtime sends.
    const taggedPrompt = appendImagesInputTag('Look at this screenshot.', [
      { path: 'C:/Users/x/.cloudcli/assets/shot.png' },
    ]);
    const db = new Database(path.join(tempRoot, '.local', 'share', 'kilo', 'kilo.db'));
    try {
      db.prepare('UPDATE part SET data = ? WHERE id = ?').run(
        JSON.stringify({ type: 'text', text: taggedPrompt }),
        'part-user-text',
      );
    } finally {
      db.close();
    }

    const provider = new KiloSessionsProvider();
    const history = await provider.fetchHistory('kilo-session-1');
    const userMessage = history.messages.find((message) => message.kind === 'text' && message.role === 'user');

    assert.equal(userMessage?.content, 'Look at this screenshot.');
    assert.deepEqual(userMessage?.images, [{ path: 'C:/Users/x/.cloudcli/assets/shot.png' }]);
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Kilo sessions provider normalizes quoted live text and skips user echoes', () => {
  const provider = new KiloSessionsProvider();
  const normalized = provider.normalizeMessage({
    type: 'text',
    sessionID: 'kilo-session-live',
    text: JSON.stringify('hello bro'),
  }, null);

  assert.equal(normalized.length, 1);
  assert.equal(normalized[0]?.kind, 'stream_delta');
  assert.equal(normalized[0]?.content, 'hello bro');

  const userEcho = provider.normalizeMessage({
    type: 'text',
    sessionID: 'kilo-session-live',
    role: 'user',
    text: 'hello bro',
  }, null);

  assert.deepEqual(userEcho, []);
});

// `kilo run --format json` (7.10) nests each event payload under `part`.
const normalizeLiveEvent = (event: Record<string, unknown>) =>
  new KiloSessionsProvider().normalizeMessage(event, 'app-session');

test('Kilo sessions provider shows live text nested in part as an assistant row', () => {
  const [message] = normalizeLiveEvent({
    type: 'text',
    sessionID: 'ses_1',
    part: { type: 'text', text: 'ok', messageID: 'msg_1' },
  });

  assert.equal(message?.kind, 'text');
  assert.equal(message?.role, 'assistant');
  assert.equal(message?.content, 'ok');
});

test('Kilo sessions provider keeps two text parts of one step as separate rows', () => {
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

test('Kilo sessions provider shows live reasoning nested in part as thinking', () => {
  const [message] = normalizeLiveEvent({
    type: 'reasoning',
    sessionID: 'ses_1',
    part: { type: 'reasoning', text: 'multiplying first' },
  });

  assert.equal(message?.kind, 'thinking');
  assert.equal(message?.content, 'multiplying first');
});

test('Kilo sessions provider gives a finished live tool its name, input and output', () => {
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

test('Kilo sessions provider reports a failed live tool as an error result', () => {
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

test('Kilo sessions provider shows the message of an error event object', () => {
  const [message] = normalizeLiveEvent({
    type: 'error',
    sessionID: 'ses_1',
    error: { name: 'UnknownError', data: { message: 'Unexpected server error.', ref: 'err_1' } },
  });

  assert.equal(message?.kind, 'error');
  assert.equal(message?.content, 'Unexpected server error.');
});

test('Kilo sessions provider falls back to the name of an error event without a message', () => {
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

test('Kilo sessions provider gives live parts the id the history reader gives them', () => {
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

test('Kilo sessions provider keeps reading flat live events', () => {
  const [text] = normalizeLiveEvent({ type: 'text', text: 'flat' });
  const [error] = normalizeLiveEvent({ type: 'error', error: 'flat error' });

  assert.equal(text?.kind, 'stream_delta');
  assert.equal(text?.content, 'flat');
  assert.equal(error?.content, 'flat error');
});

test('Kilo sessions provider reads sqlite history and token usage', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'kilo-session-history-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    await createKiloDatabase(tempRoot, workspacePath);
    const provider = new KiloSessionsProvider();
    const history = await provider.fetchHistory('kilo-session-1');

    assert.equal(history.total, 4);
    assert.equal(history.messages[0]?.kind, 'text');
    assert.equal(history.messages[0]?.role, 'user');
    assert.equal(history.messages[0]?.content, 'Build the Kilo integration.');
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

    const paged = await provider.fetchHistory('kilo-session-1', { limit: 2, offset: 0 });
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
  // Kilo keeps the picked labels as one list per question.
  metadata: { answers: [['Red'], ['Small', 'Large, wide']] },
  time: { start: 0, end: 1 },
};

test('Kilo sessions provider shows a live question call as the question card with its answers', () => {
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

test('Kilo history hides the error of a stopped turn and shows question calls as question cards', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'kilo-session-stopped-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    await createKiloDatabase(tempRoot, workspacePath);
    const db = new Database(path.join(tempRoot, '.local', 'share', 'kilo', 'kilo.db'));
    try {
      const insertMessage = db.prepare(
        'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)',
      );
      const insertPart = db.prepare(
        'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)',
      );
      // Stopping a turn aborts the session, which stores this on the message it interrupted.
      insertMessage.run('message-stopped', 'kilo-session-1', 1_700_000_005_000, 1_700_000_005_000, JSON.stringify({
        role: 'assistant',
        error: { name: 'MessageAbortedError', data: { message: 'The operation was aborted.' } },
      }));
      insertMessage.run('message-failed', 'kilo-session-1', 1_700_000_006_000, 1_700_000_006_000, JSON.stringify({
        role: 'assistant',
        error: { name: 'APIError', data: { message: 'Rate limit exceeded' } },
      }));
      insertPart.run('part-question', 'message-failed', 'kilo-session-1', 1_700_000_006_000, 1_700_000_006_000, JSON.stringify({
        type: 'tool',
        tool: 'question',
        callID: 'call_q',
        state: QUESTION_TOOL_STATE,
      }));
    } finally {
      db.close();
    }

    const history = await new KiloSessionsProvider().fetchHistory('kilo-session-1');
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
 * Seeds a single Kilo session with a controllable stored title and first
 * user message. Uses a minimal schema (only the columns the synchronizer reads)
 * with a plain-text user part so the derived name is unambiguous.
 */
const seedKiloSession = async (
  homeDir: string,
  workspacePath: string,
  options: { sessionId: string; title: string | null; firstUserText: string },
): Promise<void> => {
  const dataDir = path.join(homeDir, '.local', 'share', 'kilo');
  await mkdir(dataDir, { recursive: true });

  const db = new Database(path.join(dataDir, 'kilo.db'));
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
        // Kilo persists the prompt as a JSON string literal inside the text
        // field, so double-encode it here to exercise the unwrap on read.
        JSON.stringify({ type: 'text', text: JSON.stringify(options.firstUserText) }),
      );
  } finally {
    db.close();
  }
};

test('Kilo synchronizer preserves the title assigned when CloudCLI creates a session', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'kilo-session-sync-app-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    // Both provider-owned values differ from the CloudCLI title so either one
    // leaking through would change the assertion below.
    await seedKiloSession(tempRoot, workspacePath, {
      sessionId: 'kilo-app-1',
      title: 'Kilo generated title',
      firstUserText: 'Kilo first user prompt',
    });
    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-1', 'kilo', workspacePath, 'Fix the checkout crash');
      sessionsDb.assignProviderSessionId('app-1', 'kilo-app-1');

      await new KiloSessionSynchronizer().synchronize();

      assert.equal(sessionsDb.getSessionById('app-1')?.custom_name, 'Fix the checkout crash');
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Kilo synchronizer keeps the stored title for indexed sessions', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'kilo-session-sync-indexed-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    await seedKiloSession(tempRoot, workspacePath, {
      sessionId: 'kilo-indexed-1',
      title: 'Kilo generated title',
      firstUserText: 'This prompt should be ignored',
    });
    await withIsolatedDatabase(async () => {
      await new KiloSessionSynchronizer().synchronize();

      assert.equal(sessionsDb.getSessionById('kilo-indexed-1')?.custom_name, 'Kilo generated title');
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});
