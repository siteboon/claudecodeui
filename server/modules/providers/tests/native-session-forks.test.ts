import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import Database from 'better-sqlite3';

import { closeConnection, getConnection, initializeDatabase, scanStateDb, sessionsDb } from '@/modules/database/index.js';

const home = await mkdtemp(path.join(os.tmpdir(), 'native-session-forks-'));
const projectPath = path.join(home, 'project');
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.DATABASE_PATH = path.join(home, 'cloudcli.db');
const { sessionSynchronizerService } = await import('@/modules/providers/services/session-synchronizer.service.js');
const { getProjectsWithSessions } = await import('@/modules/projects/index.js');

after(async () => {
  closeConnection();
  await rm(home, { force: true, recursive: true });
});

async function writeRollout(id: string, parentId?: string, cwd = projectPath): Promise<string> {
  const directory = path.join(home, '.codex', 'sessions');
  await mkdir(directory, { recursive: true });
  const filePath = path.join(directory, `${id}.jsonl`);
  await writeFile(filePath, JSON.stringify({
    type: 'session_meta',
    payload: { id, cwd, forked_from_id: parentId, thread_source: 'user' },
  }) + '\n');
  return filePath;
}

async function writeClaudeTranscript(id: string, parentId?: string): Promise<string> {
  const directory = path.join(home, '.claude', 'projects', 'project');
  await mkdir(directory, { recursive: true });
  const filePath = path.join(directory, `${id}.jsonl`);
  await writeFile(filePath, JSON.stringify({
    type: 'user', sessionId: id, cwd: projectPath, uuid: `message-${id}`, parentUuid: 'previous-message',
    ...(parentId ? { forkedFrom: { sessionId: parentId, messageUuid: `message-${parentId}` } } : {}),
    message: { role: 'user', content: 'Fixture prompt' },
  }) + '\n');
  return filePath;
}

test('the file synchronizer links late-arriving Codex parents and keeps canonical app ids', async () => {
  await initializeDatabase();
  const child = await writeRollout('codex-child', 'codex-root');
  const grandchild = await writeRollout('codex-grandchild', 'codex-child');
  const otherProject = await writeRollout('codex-other-project', 'codex-root', path.join(home, 'other'));
  for (const filePath of [grandchild, otherProject, child]) {
    await sessionSynchronizerService.synchronizeProviderFile('codex', filePath);
  }
  assert.equal(sessionsDb.getSessionById('codex-child')?.forked_from_session_id, null);
  assert.equal(sessionsDb.getSessionById('codex-grandchild')?.forked_from_session_id, 'codex-child');

  sessionsDb.createSession('codex-root', 'claude', projectPath, 'Overlapping provider id');
  assert.deepEqual((await sessionSynchronizerService.synchronizeProviderFile('codex', child)).linkedForkIds, []);
  sessionsDb.createAppSession('app-root', 'codex', projectPath, 'Canonical');
  sessionsDb.assignProviderSessionId('app-root', 'codex-root');
  const root = await writeRollout('codex-root');
  const update = await sessionSynchronizerService.synchronizeProviderFile('codex', root);
  assert.equal(update.sessionId, 'app-root');
  assert.deepEqual(update.linkedForkIds, ['codex-child']);
  assert.equal(sessionsDb.getSessionById('codex-other-project')?.forked_from_session_id, null);
  assert.deepEqual(sessionsDb.getForkAncestors('codex-grandchild').map(({ id }) => id).sort(), ['app-root', 'codex-child']);
  assert.deepEqual((await sessionSynchronizerService.synchronizeProviderFile('codex', root)).linkedForkIds, []);

  const earlyParent = await writeRollout('early-parent');
  const earlyChild = await writeRollout('early-child', 'early-parent');
  await sessionSynchronizerService.synchronizeProviderFile('codex', earlyParent);
  await sessionSynchronizerService.synchronizeProviderFile('codex', earlyChild);
  assert.equal(sessionsDb.getSessionById('early-child')?.forked_from_session_id, 'early-parent');
  sessionsDb.createAppSession('app-early-parent', 'codex', projectPath);
  sessionsDb.assignProviderSessionId('app-early-parent', 'early-parent');
  assert.equal(sessionsDb.getSessionById('early-child')?.forked_from_session_id, 'app-early-parent');
});

test('the first scan after upgrading backfills existing Codex and Claude forks', async () => {
  await initializeDatabase();
  const original = await writeClaudeTranscript('claude-root');
  const child = await writeClaudeTranscript('claude-child', 'claude-root');
  const previousCodex = await writeRollout('old-codex-child', 'previous-codex-root');
  sessionsDb.createSession('claude-child', 'claude', projectPath, 'Existing child', undefined, undefined, child);
  sessionsDb.createSession('old-codex-child', 'codex', projectPath, 'Existing child', undefined, undefined, previousCodex);
  sessionsDb.createAppSession('repointed-root', 'codex', projectPath);
  sessionsDb.assignProviderSessionId('repointed-root', 'current-codex-root');
  sessionsDb.markProviderSessionSuperseded({ provider: 'codex', providerSessionId: 'previous-codex-root', sessionId: 'repointed-root', jsonlPath: null });
  sessionsDb.repointSessionToProviderSession('old-codex-child', {
    providerSessionId: 'current-codex-child', jsonlPath: await writeRollout('current-codex-child', 'old-codex-child'),
  });
  sessionsDb.markProviderSessionSuperseded({ provider: 'codex', providerSessionId: 'old-codex-child', sessionId: 'old-codex-child', jsonlPath: previousCodex });

  scanStateDb.updateLastScannedAt(new Date('2099-01-01T00:00:00Z'));
  getConnection().exec('DROP INDEX idx_sessions_pending_native_fork; ALTER TABLE sessions DROP COLUMN native_fork_parent_id');
  await initializeDatabase();
  assert.equal(scanStateDb.getLastScannedAt(), null);

  const projects = await getProjectsWithSessions();
  const project = projects.find((row) => row.path === projectPath);
  assert.equal(project?.sessions.find(({ id }) => id === 'claude-child')?.forkedFromSessionId, 'claude-root');
  assert.equal(project?.sessions.find(({ id }) => id === 'old-codex-child')?.forkedFromSessionId, 'repointed-root');
  assert.equal(sessionsDb.getSessionById('claude-root')?.jsonl_path, original);
  assert.equal(sessionsDb.getSessionById('claude-root')?.forked_from_session_id, null);
  const cursor = scanStateDb.getLastScannedAt();
  assert.ok(cursor);
  await initializeDatabase();
  assert.deepEqual(scanStateDb.getLastScannedAt(), cursor);
});

test('OpenCode links forks from its explicit column and keeps subagents excluded', async () => {
  await initializeDatabase();
  const dataDirectory = path.join(home, '.local', 'share', 'opencode');
  await mkdir(dataDirectory, { recursive: true });
  const filePath = path.join(dataDirectory, 'opencode.db');
  const db = new Database(filePath);
  try {
    db.pragma('journal_mode = WAL');
    db.exec(`CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT);
      CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT,
        title TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER);`);
    const insert = db.prepare(`INSERT INTO session VALUES (?, 'project', ?, ?, ?, 1000, 1000, NULL)`);
    insert.run('open-root', null, projectPath, 'OpenCode root');
    await sessionSynchronizerService.synchronizeProviderFile('opencode', filePath);
    assert.equal(sessionsDb.getSessionById('open-root')?.forked_from_session_id, null);

    db.exec('ALTER TABLE session ADD COLUMN fork_session_id TEXT');
    const insertFork = db.prepare(`INSERT INTO session VALUES (?, 'project', ?, ?, ?, 2000, 2000, NULL, ?)`);
    insertFork.run('open-agent', 'open-root', projectPath, 'OpenCode subagent', null);
    insertFork.run('open-child', null, projectPath, 'OpenCode fork', 'open-root');
    sessionsDb.createAppSession('pending-opencode', 'opencode', projectPath);
    const result = await sessionSynchronizerService.synchronizeProviderFile('opencode', `${filePath}-wal`);
    assert.deepEqual(result.linkedForkIds, ['open-child']);
    assert.equal(sessionsDb.getSessionById('open-child')?.forked_from_session_id, 'open-root');
    assert.equal(sessionsDb.getSessionById('open-agent'), null);
    assert.equal(sessionsDb.getSessionById('pending-opencode')?.provider_session_id, null);
  } finally {
    db.close();
  }
});
