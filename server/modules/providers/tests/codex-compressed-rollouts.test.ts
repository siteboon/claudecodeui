import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fsp, { access, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import { closeConnection, initializeDatabase, scanStateDb, sessionsDb } from '@/modules/database/index.js';

// The synchronizers resolve `os.homedir()` when the registry module is first
// imported, so HOME has to point at a fixture home before that import runs.
const fixtureHome = await mkdtemp(path.join(os.tmpdir(), 'codex-compressed-home-'));
const previousHome = process.env.HOME;
const previousUserProfile = process.env.USERPROFILE;
process.env.HOME = fixtureHome;
process.env.USERPROFILE = fixtureHome;

const { sessionSynchronizerService } = await import('@/modules/providers/services/session-synchronizer.service.js');
const { CodexSessionsProvider } = await import('@/modules/providers/list/codex/codex-sessions.provider.js');
const { providerTokenUsageService } = await import('@/modules/providers/services/provider-token-usage.service.js');
const { searchConversations } = await import('@/modules/providers/services/session-conversations-search.service.js');
const { sessionsService } = await import('@/modules/providers/services/sessions.service.js');
const { deleteSessionJsonlFilesForProjectPath } = await import('@/modules/projects/index.js');

process.on('exit', () => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
});

type Row = Record<string, unknown>;

const PROJECT_PATH = '/tmp/codex-compressed-project';
const SESSIONS_DIRECTORY = path.join(fixtureHome, '.codex', 'sessions', '2026', '10', '08');
const WEEK_OLD = new Date('2026-10-08T14:00:00.000Z');

test.beforeEach(async () => {
  closeConnection();
  process.env.DATABASE_PATH = path.join(await mkdtemp(path.join(fixtureHome, 'db-')), 'auth.db');
  await initializeDatabase();
  await rm(path.join(fixtureHome, '.codex'), { recursive: true, force: true });
  await mkdir(SESSIONS_DIRECTORY, { recursive: true });
});

test.after(async () => {
  closeConnection();
  delete process.env.DATABASE_PATH;
  await rm(fixtureHome, { recursive: true, force: true });
});

function turn(id: string, prompt: string): Row[] {
  return [
    { type: 'event_msg', payload: { type: 'task_started', turn_id: id } },
    { type: 'event_msg', payload: { type: 'user_message', message: prompt } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: `answer: ${prompt}` }] } },
    { type: 'event_msg', payload: { type: 'token_count', info: {
      total_token_usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 }, model_context_window: 100_000 } } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: id } },
  ];
}

function encode(rows: Row[]): string {
  return rows.map((row) => `${JSON.stringify({ timestamp: '2026-10-08T14:00:00Z', ...row })}\n`).join('');
}

/** Writes a rollout last changed a week ago, as one is when Codex compresses it. */
async function writeRollout(id: string, rows: Row[] = turn('turn-a', `prompt of ${id}`), meta: Row = {}): Promise<string> {
  const filePath = path.join(SESSIONS_DIRECTORY, `rollout-2026-10-08T14-00-00-${id}.jsonl`);
  await writeFile(filePath, encode([{ type: 'session_meta', payload: { id, cwd: PROJECT_PATH, ...meta } }, ...rows]));
  await utimes(filePath, WEEK_OLD, WEEK_OLD);
  return filePath;
}

/** Node 22.0 to 22.14 has no Zstandard, so the tests that read a compressed rollout cannot run there. */
const needsZstd = {
  skip: typeof zlib.zstdCompressSync !== 'function' && 'Zstandard needs Node 22.15 or later',
};

/** Replaces a rollout with its compressed form the way Codex does, keeping its modification time. */
async function compress(filePath: string, content?: string): Promise<string> {
  const compressedPath = `${filePath}.zst`;
  await writeFile(compressedPath, content ?? zlib.zstdCompressSync(await readFile(filePath)));
  await utimes(compressedPath, WEEK_OLD, WEEK_OLD);
  await rm(filePath);
  return compressedPath;
}

async function writeCompressedRollout(...args: Parameters<typeof writeRollout>): Promise<string> {
  return compress(await writeRollout(...args));
}

async function synchronize() {
  const result = await sessionSynchronizerService.synchronizeSessions();
  assert.deepEqual(result.failures, []);
  return result;
}

async function exists(filePath: string): Promise<boolean> {
  return access(filePath).then(() => true, () => false);
}

test('a session keeps its row when Codex compresses its rollout and when it restores it', needsZstd, async () => {
  const plainPath = await writeRollout('kept');
  sessionsDb.createAppSession('app-kept', 'codex', PROJECT_PATH, 'My name');
  sessionsDb.assignProviderSessionId('app-kept', 'kept');
  await synchronize();
  sessionsDb.updateSessionIsArchived('app-kept', true);
  const before = sessionsDb.getSessionById('app-kept');
  assert.equal(before?.jsonl_path, plainPath);

  const content = await readFile(plainPath);
  const compressedPath = await compress(plainPath);
  assert.equal((await synchronize()).prunedOrphans, 0);
  assert.deepEqual(sessionsDb.getSessionById('app-kept'), { ...before, jsonl_path: compressedPath });

  // Resuming the thread turns it back into a plain file, with the same modification time.
  await writeFile(plainPath, content);
  await utimes(plainPath, WEEK_OLD, WEEK_OLD);
  await rm(compressedPath);
  assert.equal((await synchronize()).prunedOrphans, 0);
  assert.deepEqual(sessionsDb.getSessionById('app-kept'), before);
  await sessionSynchronizerService.synchronizeProviderFile('codex', plainPath);
  assert.deepEqual(sessionsDb.getSessionById('app-kept'), before);

  await rm(plainPath);
  assert.equal((await synchronize()).prunedOrphans, 1, 'a rollout gone in both forms is still pruned');
});

test('a session an edit moved during the scan is not pointed back at its old rollout', needsZstd, async (t) => {
  const oldPath = await writeRollout('before-edit');
  sessionsDb.createAppSession('app-edited', 'codex', PROJECT_PATH, 'My name');
  sessionsDb.assignProviderSessionId('app-edited', 'before-edit');
  await synchronize();
  await compress(oldPath);
  const forkPath = await writeRollout('after-edit');
  const listRows = sessionsDb.getSessionsWithTranscriptPath;
  // The scan lists the rows twice: for the Codex synchronizer, then for the
  // orphan pass. The edit lands right after the second listing, as it can
  // while the orphan pass waits on a file check.
  const listing = t.mock.method(sessionsDb, 'getSessionsWithTranscriptPath', () => {
    const rows = listRows();
    if (listing.mock.callCount() === 1) {
      sessionsDb.repointSessionToProviderSession('app-edited', { providerSessionId: 'after-edit', jsonlPath: forkPath });
    }
    return rows;
  });

  await synchronize();

  assert.equal(sessionsDb.getSessionById('app-edited')?.jsonl_path, forkPath);
});

test('the watcher path points an archived session at the compressed rollout without restoring it', needsZstd, async () => {
  const plainPath = await writeRollout('watched');
  sessionsDb.createSession('watched', 'codex', PROJECT_PATH, 'Watched', undefined, '2026-01-01T00:00:00.000Z', plainPath);
  sessionsDb.updateSessionIsArchived('watched', true);
  const before = sessionsDb.getSessionById('watched');

  const compressedPath = await compress(plainPath);
  const result = await sessionSynchronizerService.synchronizeProviderFile('codex', compressedPath);

  assert.equal(result.sessionId, 'watched');
  assert.deepEqual(sessionsDb.getSessionById('watched'), { ...before, jsonl_path: compressedPath });
});

test('compressed rollouts without a row are indexed even when they are older than the last scan', needsZstd, async () => {
  const compressedPath = await writeCompressedRollout('lost');
  await writeCompressedRollout('agent', [], { thread_source: 'subagent' });
  await writeCompressedRollout('superseded');
  sessionsDb.markProviderSessionSuperseded({
    providerSessionId: 'superseded', provider: 'codex', sessionId: 'other', jsonlPath: null,
  });
  scanStateDb.updateLastScannedAt(new Date(Date.now() + 60_000));

  await synchronize();

  assert.deepEqual(sessionsDb.getAllSessions().map((session) => session.session_id), ['lost']);
  assert.equal(sessionsDb.getSessionById('lost')?.jsonl_path, compressedPath);

  const added = await writeCompressedRollout('added');
  assert.equal((await sessionSynchronizerService.synchronizeProviderFile('codex', added)).sessionId, 'added');
});

test('a rollout present in both forms is one session on the plain file', needsZstd, async () => {
  const plainPath = await writeRollout('both');
  const compressedPath = `${plainPath}.zst`;
  await writeFile(compressedPath, zlib.zstdCompressSync(await readFile(plainPath)));

  await synchronize();
  await sessionSynchronizerService.synchronizeProviderFile('codex', compressedPath);

  assert.deepEqual(sessionsDb.getAllSessions().map((session) => session.jsonl_path), [plainPath]);
});

test('history, edit anchors, token usage and search read a compressed rollout like a plain one', needsZstd, async () => {
  // Larger than the 4 MB tail the token usage lookup reads.
  const filler = { type: 'event_msg', payload: { type: 'agent_reasoning_section_break', text: 'x'.repeat(5 * 1024 * 1024) } };
  const plainPath = await writeRollout('read', [
    ...turn('turn-a', 'find the 한글 needle'), filler, ...turn('turn-b', 'second prompt'),
  ]);
  await synchronize();
  const provider = new CodexSessionsProvider();
  const read = async () => ({
    history: (await provider.fetchHistory('read')).messages.map(({ kind, role, content, transcriptAnchorId }) =>
      ({ kind, role, content, transcriptAnchorId })),
    anchor: await provider.resolveEditAnchor('read', 'turn-b'),
    usage: await providerTokenUsageService.getSessionTokenUsage('read'),
    search: (await searchConversations('needle')).results,
    phrase: (await searchConversations('한글 needle')).results,
    noMatch: (await searchConversations('haystack')).results,
  });

  const plain = await read();
  assert.equal(plain.history.length, 4);
  assert.deepEqual(plain.anchor, { found: true, resumeThroughId: 'turn-a' });
  assert.equal(plain.usage.used, 14);
  assert.equal(plain.search.length, 1);

  await compress(plainPath);
  assert.deepEqual(await read(), plain, 'before the next scan, while the row still has the plain path');
  await synchronize();
  assert.deepEqual(await read(), plain, 'after the scan');
});

test('history is read when Codex compresses the rollout right after it was found', needsZstd, async (t) => {
  const plainPath = await writeRollout('swapped');
  await synchronize();
  const realpath = fsp.realpath;
  // The plain file has been found by now, and is gone before it is resolved.
  t.mock.method(fsp, 'realpath', async (target: string) => {
    await compress(plainPath);
    return realpath(target);
  }, { times: 1 });

  const { messages } = await new CodexSessionsProvider().fetchHistory('swapped');
  assert.deepEqual(messages.map((message) => message.content), ['prompt of swapped', 'answer: prompt of swapped']);
});

test('token usage falls back to the whole compressed rollout when its tail has none', needsZstd, async () => {
  const filler = { type: 'event_msg', payload: { type: 'other', text: 'x'.repeat(1024 * 1024) } };
  await writeCompressedRollout('early-usage', [...turn('turn-a', 'hello'), ...Array.from({ length: 6 }, () => filler)]);
  await synchronize();
  assert.equal((await providerTokenUsageService.getSessionTokenUsage('early-usage')).used, 14);
});

test('a fork reads its compressed source up to the uncompressed offset', needsZstd, async () => {
  const source = await writeRollout('source', turn('turn-a', '한글 원본'));
  const { size } = await stat(source);
  await writeFile(source, encode(turn('turn-later', 'must stay on the source')), { flag: 'a' });
  const fork = (id: string, offset: number) =>
    writeRollout(id, [], { history_base: { thread_id: 'source', end_byte_offset: offset } });
  await fork('fork', size);
  await fork('too-long', (await stat(source)).size + 1);
  await compress(source);
  await synchronize();

  const provider = new CodexSessionsProvider();
  const contents = async () => (await provider.fetchHistory('fork')).messages.map((message) => message.content);
  assert.deepEqual(await contents(), ['한글 원본', 'answer: 한글 원본']);
  await assert.rejects(provider.fetchHistory('too-long'), { code: 'CODEX_HISTORY_SOURCE_INVALID' });

  sessionsDb.deleteSessionById('source');
  assert.deepEqual(await contents(), ['한글 원본', 'answer: 한글 원본'], 'found on disk without a row');

  await writeFile(`${source}.zst`, 'not zstd');
  await assert.rejects(provider.fetchHistory('fork'), { code: 'CODEX_HISTORY_SOURCE_INVALID' });
});

test('a spawned agent is read from its compressed rollout, and a damaged one leaves the parent readable', needsZstd, async () => {
  await writeRollout('parent', [
    { type: 'response_item', payload: { type: 'function_call', name: 'spawn_agent', call_id: 'spawn-1', arguments: '{}' } },
    { type: 'event_msg', payload: { type: 'sub_agent_activity', kind: 'started', event_id: 'spawn-1',
      agent_thread_id: 'agent-1', agent_path: '/root/helper' } },
  ]);
  const agentPath = await writeCompressedRollout('agent-1', [
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'working' }] } },
  ], { thread_source: 'subagent', agent_nickname: 'Hegel' });
  await synchronize();

  const readTask = async () => (await new CodexSessionsProvider().fetchHistory('parent')).messages
    .find((message) => message.toolName === 'Task');
  const task = await readTask();
  assert.equal(task?.subagent?.name, 'Hegel');
  assert.deepEqual(task?.subagentTools?.map((activity) => activity.content), ['working']);

  await writeFile(agentPath, 'not zstd');
  assert.equal((await readTask())?.subagent?.name, 'helper');
});

test('damaged compressed rollouts do not stop the scan, a search or the server', needsZstd, async () => {
  const whole = await readFile(await writeCompressedRollout('damaged',
    Array.from({ length: 2000 }, (_, index) => turn(`turn-${index}`, `needle ${Math.random()}`)).flat()));
  const damagedPath = path.join(SESSIONS_DIRECTORY, 'rollout-2026-10-08T14-00-00-damaged.jsonl.zst');
  await writeFile(damagedPath, whole.subarray(0, whole.length / 2));
  await writeFile(path.join(SESSIONS_DIRECTORY, 'rollout-garbage.jsonl.zst'), 'not zstd');
  await writeFile(path.join(SESSIONS_DIRECTORY, 'rollout-empty.jsonl.zst'), '');
  await writeCompressedRollout('healthy', turn('turn-a', 'needle'));

  await synchronize();

  // The first row of the cut file is still readable, so it is listed.
  assert.deepEqual(sessionsDb.getAllSessions().map((session) => session.session_id).sort(), ['damaged', 'healthy']);
  assert.deepEqual((await new CodexSessionsProvider().fetchHistory('damaged')).messages, []);
  await assert.rejects(providerTokenUsageService.getSessionTokenUsage('damaged'));
  const { results } = await searchConversations('needle');
  assert.ok(results[0].sessions.some((session) => session.sessionId === 'healthy'));
});

test('matches in a damaged compressed rollout do not count towards the search limit', needsZstd, async () => {
  const damagedPath = await writeCompressedRollout('cut', [
    { type: 'event_msg', payload: { type: 'user_message', message: 'needle' } },
    { type: 'event_msg', payload: { type: 'other', text: randomBytes(1024 * 1024).toString('hex') } },
  ]);
  const whole = await readFile(damagedPath);
  await writeFile(damagedPath, whole.subarray(0, whole.length / 2));
  await writeCompressedRollout('intact', turn('turn-a', 'needle'));
  await synchronize();
  // Projects list their latest session first, so the damaged one is read first.
  sessionsDb.createSession('cut', 'codex', PROJECT_PATH, undefined, undefined, '2026-11-01T00:00:00.000Z', damagedPath);

  const { results, totalMatches } = await searchConversations('needle', 1);
  assert.deepEqual(results.flatMap((project) => project.sessions).map((session) => session.sessionId), ['intact']);
  assert.equal(totalMatches, 1);
});

test('a Node version without Zstandard keeps the session and reports why it cannot be read', async (t) => {
  const plainPath = await writeRollout('old-node');
  await synchronize();
  const compressedPath = await compress(plainPath, 'never decompressed');

  const zstd = Object.getOwnPropertyDescriptor(zlib, 'createZstdDecompress');
  if (zstd) Object.defineProperty(zlib, 'createZstdDecompress', { ...zstd, value: undefined });
  const warn = t.mock.method(console, 'warn', () => {});
  try {
    const unreadPath = await compress(await writeRollout('unread'), 'never decompressed');
    assert.equal((await synchronize()).prunedOrphans, 0);
    assert.equal(sessionsDb.getSessionById('old-node')?.jsonl_path, compressedPath);
    // The scan cannot index the rollout it has no row for, and says why once.
    assert.deepEqual(
      warn.mock.calls.map((call) => String(call.arguments[0])).filter((message) => message.startsWith('Skipping')),
      [`Skipping compressed Codex rollout ${unreadPath}: Reading a compressed Codex conversation requires Node.js 22.15 or later.`],
    );
    await assert.rejects(new CodexSessionsProvider().fetchHistory('old-node'), {
      code: 'CODEX_HISTORY_SOURCE_UNSUPPORTED',
    });
  } finally {
    if (zstd) Object.defineProperty(zlib, 'createZstdDecompress', zstd);
  }
});

test('deleting a session or its project removes a rollout compressed since the last scan', needsZstd, async () => {
  const first = await writeRollout('delete-session');
  const second = await writeRollout('delete-project');
  await synchronize();
  const compressed = [await compress(first), await compress(second)];

  const result = await sessionsService.deleteOrArchiveSessionById('delete-session', { force: true, deletedFromDisk: true });
  assert.equal(result.deletedFromDisk, true);
  await deleteSessionJsonlFilesForProjectPath(PROJECT_PATH);

  assert.deepEqual(await Promise.all(compressed.map(exists)), [false, false]);
});
