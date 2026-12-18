import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

import Database from 'better-sqlite3';

import type { RealtimeClientConnection } from '@/shared/index.js';

const home = await mkdtemp(path.join(os.tmpdir(), 'native-session-forks-'));
const projectPath = path.join(home, 'project');
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.DATABASE_PATH = path.join(home, 'cloudcli.db');
// An existing empty file prevents legacy-database migration into this fixture.
await writeFile(process.env.DATABASE_PATH, '');
const { closeConnection, getConnection, initializeDatabase, scanStateDb, sessionsDb } = await import('@/modules/database/index.js');
// Stop before any schema/migration statements if an import opens the wrong database.
assert.equal(getConnection().name, process.env.DATABASE_PATH);
const { sessionSynchronizerService } = await import('@/modules/providers/services/session-synchronizer.service.js');
const { getProjectsWithSessions } = await import('@/modules/projects/index.js');
const { connectedClients, WS_OPEN_STATE } = await import('@/modules/websocket/index.js');
const { opencodeSideQuestionForks } = await import('@/modules/providers/list/opencode/opencode-side-question-forks.js');

// Each selected test gets its own app database and provider artifacts.
beforeEach(async () => {
  closeConnection();
  await rm(home, { force: true, recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(process.env.DATABASE_PATH!, '');
  assert.equal(getConnection().name, process.env.DATABASE_PATH);
  await initializeDatabase();
});

async function openCodeFixture(legacy = false): Promise<{ filePath: string; db: Database.Database }> {
  const directory = path.join(home, '.local', 'share', 'opencode');
  await mkdir(directory, { recursive: true });
  const filePath = path.join(directory, 'opencode.db');
  const db = new Database(filePath);
  db.pragma('journal_mode = WAL');
  db.exec(`CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT);
    CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT,
      title TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER
      ${legacy ? '' : ', fork_session_id TEXT, agent TEXT'});`);
  return { filePath, db };
}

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
  assert.deepEqual(update.linkedForkIds, ['codex-child', 'codex-grandchild']);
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

  const updates: Array<{ kind: string; sessionId?: string; session?: { forkedFromSessionId: string | null } }> = [];
  const client = { readyState: WS_OPEN_STATE, send: (payload: string) => updates.push(JSON.parse(payload)) } as unknown as RealtimeClientConnection;
  connectedClients.add(client);
  let projects;
  try {
    [projects] = await Promise.all([getProjectsWithSessions(), getProjectsWithSessions()]);
  } finally {
    connectedClients.delete(client);
  }
  assert.equal(updates.find((event) => event.kind === 'session_upserted' && event.sessionId === 'claude-child')?.session?.forkedFromSessionId, 'claude-root');
  assert.equal(updates.filter((event) => event.kind === 'session_upserted' && event.sessionId === 'claude-child').length, 1);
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

test('clearing a Claude fork during indexing recovers its parent without reviving the transcript', async (t) => {
  const child = await writeClaudeTranscript('native-child', 'native-root');
  sessionsDb.createSession('native-root', 'claude', projectPath);
  sessionsDb.createAppSession('app-child', 'claude', projectPath);
  sessionsDb.assignProviderSessionId('app-child', 'native-child');

  // Clear after the initial retirement check but before the final upsert.
  const findSession = sessionsDb.getSessionByProviderSessionId;
  const lookup = t.mock.method(sessionsDb, 'getSessionByProviderSessionId', (id: string) => {
    const session = findSession(id);
    sessionsDb.clearProviderSessionContext('app-child');
    return session;
  }, { times: 1 });
  const result = await sessionSynchronizerService.synchronizeProviderFile('claude', child);
  lookup.mock.restore();

  assert.equal(result.indexed, false);
  assert.deepEqual(result.recoveredSessionIds, ['app-child']);
  assert.deepEqual(result.linkedForkIds, ['app-child']);
  assert.equal(sessionsDb.getSessionById('native-child'), null);
  assert.equal(sessionsDb.getSessionById('app-child')?.forked_from_session_id, 'native-root');
  assert.equal(sessionsDb.getClearedContextSegments('app-child')[0]?.jsonlPath, child);
});

test('OpenCode links forks from its explicit column and keeps subagents excluded', async () => {
  await initializeDatabase();
  const { filePath, db } = await openCodeFixture(true);
  try {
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


test('OpenCode WAL import brings in an unindexed native parent', async () => {
  sessionsDb.createAppSession('pending-opencode', 'opencode', projectPath);
  const { filePath, db } = await openCodeFixture();
  try {
    const insert = db.prepare(`INSERT INTO session (id, project_id, parent_id, directory, title, time_created, time_updated, time_archived, fork_session_id) VALUES (?, 'project', NULL, ?, ?, ?, ?, NULL, ?)`);
    insert.run('cold-parent', projectPath, 'Cold parent', 3000, 3000, null);
    insert.run('cold-child', projectPath, 'Cold child', 4000, 4000, 'cold-parent');
    const result = await sessionSynchronizerService.synchronizeProviderFile('opencode', `${filePath}-wal`);
    assert.equal(sessionsDb.getSessionById('cold-child')?.forked_from_session_id, 'cold-parent');
    assert.ok(result.linkedForkIds.includes('cold-child'));
    assert.ok(result.updatedSessionIds.includes('cold-parent'));
    assert.equal(sessionsDb.getSessionById('pending-opencode')?.provider_session_id, null, 'an old ancestor must not consume a pending app session');
  } finally {
    db.close();
  }
});

test('OpenCode WAL import finds a late parent behind a newer unrelated session', async () => {
  const { filePath, db } = await openCodeFixture();
  try {
    const insert = db.prepare(`INSERT INTO session (id, project_id, parent_id, directory, title, time_created, time_updated, time_archived, fork_session_id) VALUES (?, 'project', NULL, ?, ?, ?, ?, NULL, ?)`);
    insert.run('late-child', projectPath, 'Late child', 5000, 5000, 'late-parent');
    await sessionSynchronizerService.synchronizeProviderFile('opencode', `${filePath}-wal`);
    assert.equal(sessionsDb.getSessionById('late-child')?.forked_from_session_id, null);
    insert.run('late-parent', projectPath, 'Late parent', 1000, 1000, null);
    insert.run('unrelated-root', projectPath, 'Unrelated root', 6000, 6000, null);
    const result = await sessionSynchronizerService.synchronizeProviderFile('opencode', `${filePath}-wal`);
    assert.equal(result.sessionId, sessionsDb.getSessionByProviderSessionId('unrelated-root')?.session_id);
    assert.equal(sessionsDb.getSessionById('late-child')?.forked_from_session_id, 'late-parent');
    assert.ok(result.linkedForkIds.includes('late-child'));
    assert.ok(result.updatedSessionIds.includes('late-parent'));
    assert.deepEqual((await sessionSynchronizerService.synchronizeProviderFile('opencode', filePath)).linkedForkIds, []);
  } finally {
    db.close();
  }
});


test('OpenCode ancestor and pending-parent lookups preserve every visibility exclusion', async () => {
  const { filePath, db } = await openCodeFixture();
  const excluded = ['excluded-agent', 'excluded-registered', 'excluded-window', 'excluded-subagent', 'excluded-archived'];
  opencodeSideQuestionForks.add('excluded-registered');
  const token = opencodeSideQuestionForks.registerPending(projectPath, 10000);
  try {
    const insert = db.prepare(`INSERT INTO session VALUES (?, 'project', ?, ?, ?, 10000, ?, ?, ?, ?)`);
    for (const [index, id] of excluded.entries()) {
      insert.run(id, id === 'excluded-subagent' ? 'open-root' : null, projectPath,
        id === 'excluded-window' ? 'Question (fork #1)' : 'Excluded', 10000, id === 'excluded-archived' ? 1 : null,
        null, id === 'excluded-agent' ? 'sidequestion' : null);
      insert.run(`visible-child-${index}`, null, projectPath, 'Visible child', 11000 + index, null, id, null);
      await sessionSynchronizerService.synchronizeProviderFile('opencode', filePath);
      assert.equal(sessionsDb.getSessionById(id), null, id);
      assert.equal(sessionsDb.getSessionById(`visible-child-${index}`)?.forked_from_session_id, null);
    }
  } finally {
    opencodeSideQuestionForks.delete('excluded-registered');
    opencodeSideQuestionForks.clearPending(token);
    db.close();
  }
});

test('OpenCode WAL recovery pages past missing parents and bounds deep ancestry', async () => {
  const { filePath, db } = await openCodeFixture();
  try {
    const insert = db.prepare(`INSERT INTO session VALUES (?, 'project', NULL, ?, 'Paged fixture', 20000, ?, NULL, ?, NULL)`);
    for (let index = 0; index < 40; index += 1) {
      sessionsDb.createSession(`missing-child-${index}`, 'opencode', projectPath, 'Missing parent', undefined, undefined, null, `a-missing-${index}`);
    }
    sessionsDb.createSession('paged-child', 'opencode', projectPath, 'Paged child', undefined, undefined, null, 'z-paged-parent');
    insert.run('z-paged-parent', projectPath, 20000, null);
    for (let index = 0; index < 80; index += 1) {
      insert.run(`deep-${index}`, projectPath, 21000 + index, index === 0 ? null : `deep-${index - 1}`);
    }
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const result = await sessionSynchronizerService.synchronizeProviderFile('opencode', filePath);
      assert.ok(result.updatedSessionIds.length <= 64, 'bounded rows per WAL event');
    }
    assert.equal(sessionsDb.getSessionById('paged-child')?.forked_from_session_id, 'z-paged-parent');
    assert.equal(sessionsDb.getForkAncestors('deep-79').length, 79);
  } finally {
    db.close();
  }
});


test('detached OpenCode children retain eligibility for bounded late-parent imports', async () => {
  const { filePath, db } = await openCodeFixture();
  try {
    sessionsDb.createSession('detached-child', 'opencode', projectPath, 'Detached', undefined, undefined, null, 'detached-parent');
    assert.equal(sessionsDb.clearProviderSessionContext('detached-child'), true);
    assert.deepEqual(sessionsDb.getPendingNativeForkParentIds('opencode', '', 32), ['detached-parent']);
    db.prepare(`INSERT INTO session VALUES ('detached-parent', 'project', NULL, ?, 'Parent', 1000, 1000, NULL, NULL, NULL)`).run(projectPath);
    sessionsDb.createSession('newest-existing', 'opencode', projectPath);
    db.prepare(`INSERT INTO session VALUES ('newest-existing', 'project', NULL, ?, 'Newest', 2000, 2000, NULL, NULL, NULL)`).run(projectPath);
    const result = await sessionSynchronizerService.synchronizeProviderFile('opencode', filePath);
    assert.ok(result.linkedForkIds.includes('detached-child'));
    assert.equal(sessionsDb.getSessionById('detached-child')?.forked_from_session_id, 'detached-parent');
    assert.equal(sessionsDb.getSessionById('detached-child')?.provider_session_id, null);
  } finally {
    db.close();
  }
});

for (const provider of ['claude', 'codex'] as const) {
  test(`${provider} watcher recovery links a retired transcript without normal upserts`, async () => {
    const parentId = `${provider}-recovery-parent`;
    const nativeId = `${provider}-retired-child`;
    const canonicalId = `${provider}-canonical-child`;
    const write = provider === 'claude' ? writeClaudeTranscript : writeRollout;
    await sessionSynchronizerService.synchronizeProviderFile(provider, await write(parentId));
    sessionsDb.createAppSession(canonicalId, provider, projectPath, 'Kept name');
    sessionsDb.assignProviderSessionId(canonicalId, nativeId);
    sessionsDb.clearProviderSessionContext(canonicalId);
    const result = await sessionSynchronizerService.synchronizeProviderFile(provider, await write(nativeId, parentId));
    assert.equal(result.indexed, false);
    assert.equal(result.sessionId, null);
    assert.deepEqual(result.updatedSessionIds, []);
    assert.deepEqual(result.recoveredSessionIds, [canonicalId]);
    assert.deepEqual(result.linkedForkIds, [canonicalId]);
    assert.equal(sessionsDb.getSessionById(canonicalId)?.forked_from_session_id, parentId);
    assert.equal(sessionsDb.getSessionById(canonicalId)?.provider_session_id, null);
    assert.equal(sessionsDb.getSessionById(canonicalId)?.custom_name, 'Kept name');
    assert.equal(sessionsDb.getSessionById(nativeId), null);
    const again = await sessionSynchronizerService.synchronizeProviderFile(provider, await write(nativeId, parentId));
    assert.deepEqual(again.recoveredSessionIds, []);
    assert.deepEqual(again.linkedForkIds, []);
  });
}

test('full scan refreshes an already linked descendant after Claude parent recovery', async () => {
  sessionsDb.createAppSession('child', 'claude', projectPath);
  sessionsDb.assignProviderSessionId('child', 'retired');
  sessionsDb.clearProviderSessionContext('child');
  const leaf = await writeClaudeTranscript('leaf', 'retired');
  await sessionSynchronizerService.synchronizeProviderFile('claude', leaf);
  assert.deepEqual(sessionsDb.getForkAncestors('leaf').map(({ id }) => id), ['child']);

  await writeClaudeTranscript('root');
  await writeClaudeTranscript('retired', 'root');
  const ancestry: string[][] = [];
  const client = {
    readyState: WS_OPEN_STATE,
    send(payload: string) {
      const event = JSON.parse(payload);
      if (event.kind === 'session_upserted' && event.sessionId === 'leaf') {
        ancestry.push(event.session.forkAncestors.map(({ id }: { id: string }) => id));
      }
    },
  } as unknown as RealtimeClientConnection;
  connectedClients.add(client);
  try {
    await sessionSynchronizerService.synchronizeSessions();
    assert.equal(sessionsDb.getSessionById('child')?.forked_from_session_id, 'root');
    assert.deepEqual(ancestry, [['child', 'root']]);
    await sessionSynchronizerService.synchronizeSessions();
    assert.equal(ancestry.length, 1);
  } finally {
    connectedClients.delete(client);
  }
});

test('Claude recovery re-emits descendants after linking a retired parent', async () => {
  const parentId = 'claude-recovery-tree-parent';
  const nativeId = 'claude-recovery-tree-child';
  const canonicalId = 'claude-recovery-tree-canonical';
  const descendantId = 'claude-recovery-tree-descendant';
  const parent = await writeClaudeTranscript(parentId);
  await sessionSynchronizerService.synchronizeProviderFile('claude', parent);
  sessionsDb.createAppSession(canonicalId, 'claude', projectPath, 'Kept name');
  sessionsDb.assignProviderSessionId(canonicalId, nativeId);
  sessionsDb.clearProviderSessionContext(canonicalId);
  sessionsDb.createSession(descendantId, 'claude', projectPath, 'Descendant', undefined, undefined, null, nativeId);
  assert.deepEqual(sessionsDb.reconcileNativeForks(descendantId), [descendantId]);

  const result = await sessionSynchronizerService.synchronizeProviderFile(
    'claude',
    await writeClaudeTranscript(nativeId, parentId),
  );

  assert.deepEqual(result.recoveredSessionIds, [canonicalId]);
  assert.deepEqual(result.linkedForkIds, [canonicalId, descendantId]);
  assert.equal(sessionsDb.getSessionById(canonicalId)?.forked_from_session_id, parentId);
  assert.deepEqual(sessionsDb.getForkAncestors(descendantId).map(({ id }) => id), [canonicalId, parentId]);
});

for (const provider of ['claude', 'codex'] as const) {
  test(`${provider} backfill rejects parents in the same edited app session`, async () => {
    const write = provider === 'claude' ? writeClaudeTranscript : writeRollout;
    const canonicalId = `${provider}-edited`;
    sessionsDb.createAppSession(canonicalId, provider, projectPath);
    sessionsDb.assignProviderSessionId(canonicalId, 'fork-1');
    sessionsDb.clearProviderSessionContext(canonicalId);
    sessionsDb.assignProviderSessionId(canonicalId, 'fork-2');
    sessionsDb.clearProviderSessionContext(canonicalId);
    sessionsDb.assignProviderSessionId(canonicalId, 'fork-3');
    // The retired intermediate fork points at another version of itself.
    const intermediate = await write('fork-2', 'fork-1');
    assert.deepEqual((await sessionSynchronizerService.synchronizeProviderFile(provider, intermediate)).recoveredSessionIds, []);
    // Also reject a parent which is the current provider mapping of the same app row.
    const currentParent = await write('fork-2', 'fork-3');
    assert.deepEqual((await sessionSynchronizerService.synchronizeProviderFile(provider, currentParent)).recoveredSessionIds, []);
    await sessionSynchronizerService.synchronizeProviderFile(provider, await write('original-parent'));
    const original = await write('fork-1', 'original-parent');
    const result = await sessionSynchronizerService.synchronizeProviderFile(provider, original);
    assert.deepEqual(result.linkedForkIds, [canonicalId]);
    assert.equal(sessionsDb.getSessionById(canonicalId)?.forked_from_session_id, 'original-parent');
    assert.equal(sessionsDb.getSessionById(canonicalId)?.provider_session_id, 'fork-3');
    assert.equal(sessionsDb.getSessionById('fork-1'), null);
    assert.equal(sessionsDb.getSessionById('fork-2'), null);
  });
}

test('OpenCode WAL import resolves retired ancestors without recreating them', async () => {
  const { filePath, db } = await openCodeFixture();
  try {
    sessionsDb.createAppSession('canonical-open-parent', 'opencode', projectPath, 'Kept parent');
    sessionsDb.assignProviderSessionId('canonical-open-parent', 'retired-open-parent');
    sessionsDb.clearProviderSessionContext('canonical-open-parent');
    sessionsDb.assignProviderSessionId('canonical-open-parent', 'resumed-open-parent');
    const insert = db.prepare(`INSERT INTO session VALUES (?, 'project', NULL, ?, ?, 1000, ?, NULL, ?, NULL)`);
    insert.run('retired-open-parent', projectPath, 'Retired parent', 1000, null);
    insert.run('open-fork', projectPath, 'Newest fork', 3000, 'retired-open-parent');
    await sessionSynchronizerService.synchronizeProviderFile('opencode', filePath);
    assert.equal(sessionsDb.getSessionById('retired-open-parent'), null);
    assert.equal(sessionsDb.getSessionById('canonical-open-parent')?.provider_session_id, 'resumed-open-parent');
    assert.equal(sessionsDb.getSessionById('canonical-open-parent')?.custom_name, 'Kept parent');
    assert.equal(sessionsDb.getSessionById('open-fork')?.forked_from_session_id, 'canonical-open-parent');
    // The retired record can itself become newest; full scans must also preserve retirement.
    db.prepare('UPDATE session SET time_updated = 4000 WHERE id = ?').run('retired-open-parent');
    await sessionSynchronizerService.synchronizeProviderFile('opencode', filePath);
    await sessionSynchronizerService.synchronizeSessions();
    assert.equal(sessionsDb.getSessionById('retired-open-parent'), null);
    assert.equal(sessionsDb.getSessionById('canonical-open-parent')?.provider_session_id, 'resumed-open-parent');
  } finally {
    db.close();
  }
});
