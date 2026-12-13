import assert from 'node:assert/strict';
import fsp, { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';
import type { NextFunction, Request, Response } from 'express';

import { closeConnection, getConnection, initializeDatabase, sessionDraftsDb, sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import providerRoutes from '@/modules/providers/provider.routes.js';
import { providerModelsService } from '@/modules/providers/services/provider-models.service.js';
import { buildSessionForkContext } from '@/modules/providers/services/session-fork-context.service.js';
import { sessionForkService } from '@/modules/providers/services/session-fork.service.js';
import { sessionHistoryCache } from '@/modules/providers/services/session-history-cache.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import type { LLMProvider, NormalizedMessage } from '@/shared/types.js';
import { createNormalizedMessage } from '@/shared/utils.js';

const message = (id: string, role: 'user' | 'assistant', content: string): NormalizedMessage =>
  createNormalizedMessage({ id, provider: 'claude', sessionId: 'source', kind: 'text', role, content });

async function fixture(run: (input: { directory: string; userId: number; history: NormalizedMessage[] }) => Promise<void>) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-context-fork-'));
  const previousPath = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  closeConnection();
  await initializeDatabase();
  const userId = Number(getConnection().prepare("INSERT INTO users (username, password_hash) VALUES ('fork-user', 'fixture-hash')").run().lastInsertRowid);
  sessionsDb.createSession('source', 'claude', directory, 'Planning');
  sessionsDb.setSessionModel('source', 'claude-high');
  sessionsDb.setSessionEffort('source', 'xhigh');
  sessionsDb.setSessionPermissionMode('source', 'bypassPermissions');
  const history = [message('u1', 'user', 'Build a small parser; keep the public API unchanged.'), message('a1', 'assistant', 'Approved plan: edit parser.ts, add regression coverage, then run tests.')];
  const provider = providerRegistry.resolveProvider('claude');
  const originalHistory = provider.sessions.fetchHistory;
  const originalModels = providerModelsService.getProviderModels;
  const originalSupportedModels = provider.models.getSupportedModels;
  const originalRunning = sessionsService.listRunningSessions;
  sessionsService.listRunningSessions = async () => [];
  provider.sessions.fetchHistory = async () => ({ messages: [...history], total: history.length, hasMore: false, offset: 0, limit: null });
  providerModelsService.getProviderModels = async (id: LLMProvider) => ({ DEFAULT: `${id}-low`, OPTIONS: [{ value: `${id}-low`, label: 'Low' }, { value: `${id}-high`, label: 'High' }] });
  provider.models.getSupportedModels = () => providerModelsService.getProviderModels('claude');
  try { await run({ directory, userId, history }); }
  finally {
    chatRunRegistry.clearAll();
    provider.sessions.fetchHistory = originalHistory;
    providerModelsService.getProviderModels = originalModels;
    provider.models.getSupportedModels = originalSupportedModels;
    sessionsService.listRunningSessions = originalRunning;
    closeConnection();
    if (previousPath === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previousPath;
    await rm(directory, { recursive: true, force: true });
  }
}

test('context forks atomically save the selected target, source lineage and a user-scoped draft', async () => fixture(async ({ userId }) => {
  const original = sessionsDb.getSessionById('source');
  const preview = await sessionForkService.preview('source', { targetProvider: 'codex' });
  assert.equal(preview.mode, 'context');
  assert.equal(preview.permissionMode, 'default');
  assert.match(preview.contextText, /Approved plan/);
  const result = await sessionForkService.fork('source', { targetProvider: 'codex', expectedHistoryDigest: preview.historyDigest!, contextText: preview.contextText + '\nStart implementing the approved plan.' }, userId);
  const child = sessionsDb.getSessionById(result.sessionId)!;
  assert.equal(child.provider, 'codex');
  assert.equal(child.provider_session_id, null);
  assert.equal(child.forked_from_session_id, 'source');
  assert.equal(child.model, 'codex-low');
  assert.equal(child.effort, null);
  assert.equal(child.permission_mode, 'default');
  const draft = sessionDraftsDb.getDrafts(userId).find((entry) => entry.scope === child.session_id);
  assert.match(draft!.text, /Start implementing/);
  assert.equal(draft!.queuedMessage, null);
  assert.equal(sessionDraftsDb.getDrafts(userId + 1).length, 0);
  assert.deepEqual(sessionsDb.getSessionById('source'), original);
}));

test('a failed draft write rolls back the new session', async () => fixture(async ({ userId }) => {
  const original = sessionDraftsDb.saveDraftText;
  sessionDraftsDb.saveDraftText = () => { throw new Error('simulated draft write failure'); };
  try { await assert.rejects(sessionForkService.fork('source', { targetProvider: 'codex' }, userId), /simulated/); }
  finally { sessionDraftsDb.saveDraftText = original; }
  assert.equal((getConnection().prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n, 1);
  assert.equal(sessionDraftsDb.getDrafts(userId).length, 0);
}));

test('reviewed context is rejected when the source changes', async () => fixture(async ({ userId, history }) => {
  const preview = await sessionForkService.preview('source', { targetProvider: 'codex' });
  history.push(message('u2', 'user', 'New constraint: do not edit parser.ts.'));
  await assert.rejects(sessionForkService.fork('source', { targetProvider: 'codex', expectedHistoryDigest: preview.historyDigest! }, userId), { code: 'FORK_SOURCE_CHANGED' });
  assert.equal((getConnection().prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n, 1);
}));

test('context fork validates target model, permissions and draft ownership', async () => fixture(async () => {
  await assert.rejects(sessionForkService.preview('source', { targetProvider: 'codex', model: 'claude-high' }), { code: 'INVALID_FORK_MODEL' });
  await assert.rejects(sessionForkService.preview('source', { targetProvider: 'codex', permissionMode: 'plan' }), { code: 'INVALID_PERMISSION_MODE' });
  await assert.rejects(sessionForkService.fork('source', { targetProvider: 'codex' }), { code: 'UNAUTHORIZED' });
}));

test('a native fork can select a new model without carrying the old reasoning effort', async () => fixture(async ({ directory }) => {
  const provider = providerRegistry.resolveProvider('claude');
  const original = provider.fork;
  const file = path.join(directory, 'source.jsonl');
  await writeFile(file, 'original source');
  getConnection().prepare('UPDATE sessions SET jsonl_path = ? WHERE session_id = ?').run(file, 'source');
  Object.defineProperty(provider, 'fork', { configurable: true, value: { async forkSession() { return { providerSessionId: 'fork-native', jsonlPath: path.join(directory, 'fork.jsonl') }; } } });
  try {
    const result = await sessionForkService.fork('source', { targetProvider: 'claude', model: 'claude-low', permissionMode: 'plan' });
    const child = sessionsDb.getSessionById(result.sessionId)!;
    assert.equal(child.model, 'claude-low'); assert.equal(child.effort, null); assert.equal(child.permission_mode, 'plan');
    assert.equal(sessionsDb.getSessionById('source')?.model, 'claude-high');
  } finally { Object.defineProperty(provider, 'fork', { configurable: true, value: original }); }
}));

test('a running source cannot generate a portable context fork', async () => fixture(async () => {
  const original = chatRunRegistry.isProcessing;
  chatRunRegistry.isProcessing = () => true;
  try { await assert.rejects(sessionForkService.preview('source', { targetProvider: 'codex' }), { code: 'FORK_SOURCE_BUSY' }); }
  finally { chatRunRegistry.isProcessing = original; }
}));

test('native preview inherits the transcript model when the indexed source has no recorded model', async () => fixture(async ({ directory }) => {
  const transcript = path.join(directory, 'external.jsonl');
  await writeFile(transcript, JSON.stringify({ type: 'assistant', uuid: 'external-model', message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'A plan.' }] } }) + '\n');
  getConnection().prepare('UPDATE sessions SET model = NULL, jsonl_path = ? WHERE session_id = ?').run(transcript, 'source');
  const preview = await sessionForkService.preview('source', { targetProvider: 'claude' });
  assert.equal(preview.model, 'claude-sonnet-4-6');
  const resolveModel = providerModelsService.resolveSessionModel;
  providerModelsService.resolveSessionModel = async () => { throw new Error('Transcript resolver unavailable'); };
  try {
    assert.equal((await sessionForkService.preview('source', { targetProvider: 'claude', model: 'claude-low' })).model, 'claude-low');
  } finally { providerModelsService.resolveSessionModel = resolveModel; }
  assert.equal(sessionsDb.getSessionById('source')?.model, null);
  // Confirmation sends the inherited model explicitly, even if it is absent from today's catalog.
  assert.equal((await sessionForkService.preview('source', { targetProvider: 'claude', model: preview.model })).model, preview.model);
}));

test('clearing the source during the final CLI check cannot commit pre-clear context', async () => {
  for (const reattachSameId of [false, true]) await fixture(async ({ userId }) => {
    let scans = 0;
    sessionsService.listRunningSessions = async () => {
      if (++scans === 3) {
        sessionsDb.clearProviderSessionContext('source');
        if (reattachSameId) sessionsDb.assignProviderSessionId('source', 'source');
      }
      return [];
    };
    await assert.rejects(sessionForkService.fork('source', { targetProvider: 'codex' }, userId), { code: 'FORK_SOURCE_CHANGED' });
    assert.equal((getConnection().prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n, 1);
    assert.equal(sessionDraftsDb.getDrafts(userId).length, 0);
  });
});

test('a turn completed during the final CLI scan invalidates the reviewed draft', async () => fixture(async ({ userId, history }) => {
  let scans = 0;
  sessionsService.listRunningSessions = async () => {
    if (++scans === 3) history.push(message('u2', 'user', 'Completed turn: the parser must support streaming.'));
    return [];
  };
  await assert.rejects(sessionForkService.fork('source', { targetProvider: 'codex' }, userId), { code: 'FORK_SOURCE_CHANGED' });
  assert.equal((getConnection().prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n, 1);
  assert.equal(sessionDraftsDb.getDrafts(userId).length, 0);
}));

test('a completed run cannot slip between the final history snapshot and its persistence', async () => fixture(async ({ userId, history }) => {
  const provider = providerRegistry.resolveProvider('claude');
  let reads = 0;
  provider.sessions.fetchHistory = async () => {
    const messages = [...history];
    if (++reads === 2) {
      // The provider captured its snapshot before another tab's turn completed.
      const run = chatRunRegistry.startRun({ appSessionId: 'source', provider: 'claude', providerSessionId: 'source', connection: null, userId });
      assert.ok(run);
      history.push(message('u2', 'user', 'New completed turn.'));
      chatRunRegistry.completeRun('source', { exitCode: 0 });
    }
    return { messages, total: messages.length, hasMore: false, offset: 0, limit: null };
  };
  await assert.rejects(sessionForkService.fork('source', { targetProvider: 'codex' }, userId), { code: 'FORK_SOURCE_CHANGED' });
  assert.equal((getConnection().prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n, 1);
  assert.equal(sessionDraftsDb.getDrafts(userId).length, 0);
}));

test('unchanged history remains forkable when an old completed run is evicted', async () => fixture(async ({ userId }) => {
  assert.ok(chatRunRegistry.startRun({ appSessionId: 'source', provider: 'claude', providerSessionId: 'source', connection: null, userId }));
  chatRunRegistry.completeRun('source', { exitCode: 0 });
  let scans = 0;
  sessionsService.listRunningSessions = async () => {
    if (++scans === 3) chatRunRegistry.clearAll();
    return [];
  };
  const result = await sessionForkService.fork('source', { targetProvider: 'codex', contextText: 'Reviewed and edited plan.' }, userId);
  assert.equal(sessionDraftsDb.getDrafts(userId).find((draft) => draft.scope === result.sessionId)?.text, 'Reviewed and edited plan.');
}));

test('external parent transcript changes during subagent loading invalidate the final snapshot', async () => {
  for (const changed of [false, true]) await fixture(async ({ directory, userId, history }) => {
    const transcript = path.join(directory, 'source.jsonl');
    await writeFile(transcript, 'initial transcript\n');
    getConnection().prepare('UPDATE sessions SET jsonl_path = ? WHERE session_id = ?').run(transcript, 'source');
    sessionHistoryCache.invalidate('source');
    let scans = 0;
    sessionsService.listRunningSessions = async () => {
      if (++scans === 3) sessionHistoryCache.invalidate('source');
      return [];
    };
    let reads = 0;
    providerRegistry.resolveProvider('claude').sessions.fetchHistory = async () => {
      const messages = [...history];
      if (++reads === 2 && changed) {
        // Parent rows have been captured; an external CLI finishes while
        // the history reader is still awaiting subagent discovery/reads.
        await writeFile(transcript, 'initial transcript\nnew external turn\n');
      }
      return { messages, total: messages.length, hasMore: false, offset: 0, limit: null };
    };
    try {
      const forking = sessionForkService.fork('source', { targetProvider: 'codex', contextText: 'Reviewed plan.' }, userId);
      if (changed) {
        await assert.rejects(forking, { code: 'FORK_SOURCE_CHANGED' });
        assert.equal(sessionsDb.getAllSessions().length, 1);
        assert.equal(sessionDraftsDb.getDrafts(userId).length, 0);
      } else {
        const result = await forking;
        assert.equal(sessionDraftsDb.getDrafts(userId).find((draft) => draft.scope === result.sessionId)?.text, 'Reviewed plan.');
      }
      assert.equal(reads, 2);
    } finally { sessionHistoryCache.invalidate('source'); }
  });
});

test('final verification does not join an older in-flight history load', async () => fixture(async ({ directory, userId, history }) => {
  const transcript = path.join(directory, 'source.jsonl');
  await writeFile(transcript, 'initial transcript\n');
  getConnection().prepare('UPDATE sessions SET jsonl_path = ? WHERE session_id = ?').run(transcript, 'source');
  sessionHistoryCache.invalidate('source');
  let release!: () => void;
  let captured!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  const parentCaptured = new Promise<void>((resolve) => { captured = resolve; });
  let reads = 0;
  providerRegistry.resolveProvider('claude').sessions.fetchHistory = async () => {
    const messages = [...history];
    if (++reads === 2) { captured(); await waiting; }
    return { messages, total: messages.length, hasMore: false, offset: 0, limit: null };
  };
  let scans = 0;
  let background: ReturnType<typeof sessionsService.fetchHistory> | undefined;
  let finalRead = false;
  sessionsService.listRunningSessions = async () => {
    if (++scans === 3) {
      sessionHistoryCache.invalidate('source');
      background = sessionsService.fetchHistory('source', { limit: null });
      await parentCaptured;
      history.push(message('u2', 'user', 'An external turn completed after the other request took its snapshot.'));
      await writeFile(transcript, 'initial transcript\nnew external turn\n');
      finalRead = true;
    }
    return [];
  };
  const stat = fsp.stat;
  fsp.stat = (async (...args: Parameters<typeof fsp.stat>) => {
    const result = await stat(...args);
    // Let the cache observe the pending old load before that load finishes.
    if (finalRead && String(args[0]) === transcript) setImmediate(release);
    return result;
  }) as typeof fsp.stat;
  try {
    await assert.rejects(sessionForkService.fork('source', { targetProvider: 'codex' }, userId), { code: 'FORK_SOURCE_CHANGED' });
    assert.equal(sessionsDb.getAllSessions().length, 1);
    assert.equal(sessionDraftsDb.getDrafts(userId).length, 0);
  } finally {
    release(); await background;
    fsp.stat = stat;
    sessionHistoryCache.invalidate('source');
  }
}));

test('an agent without native fork can copy context while retaining its compatible Plan mode', async () => fixture(async ({ history, userId }) => {
  const cursor = providerRegistry.resolveProvider('cursor');
  const original = cursor.sessions.fetchHistory;
  cursor.sessions.fetchHistory = async () => ({ messages: [...history], total: history.length, hasMore: false, offset: 0, limit: null });
  getConnection().prepare("UPDATE sessions SET provider = 'cursor', model = 'cursor-high', permission_mode = 'plan' WHERE session_id = 'source'").run();
  try {
    await assert.rejects(sessionForkService.fork('source', {}), { code: 'FORK_NOT_SUPPORTED' });
    const result = await sessionForkService.fork('source', { targetProvider: 'cursor' }, userId);
    assert.equal(sessionsDb.getSessionById(result.sessionId)?.permission_mode, 'plan');
    assert.equal(sessionsDb.getSessionById(result.sessionId)?.model, 'cursor-high');
  } finally { cursor.sessions.fetchHistory = original; }
}));

test('a context fork does not revive messages retired by clear context', async () => fixture(async ({ history }) => {
  history.unshift(message('old', 'user', 'OLD_PRIVATE_TASK'), createNormalizedMessage({ id: 'cleared', provider: 'claude', sessionId: 'source', kind: 'text', content: 'Context cleared', contextCleared: true }));
  const result = await sessionForkService.preview('source', { targetProvider: 'codex' });
  assert.doesNotMatch(result.contextText, /OLD_PRIVATE_TASK/);
  assert.match(result.contextText, /Approved plan/);
}));

test('portable context is bounded, retains the task and latest plan, and excludes reasoning and attachments', () => {
  const history = [message('task', 'user', 'IMPORTANT_GOAL'), ...Array.from({ length: 80 }, (_, index) => message(`a${index}`, 'assistant', 'x'.repeat(3000))),
    createNormalizedMessage({ id: 'thought', provider: 'claude', kind: 'thinking', content: 'PRIVATE_THOUGHT' }),
    createNormalizedMessage({ id: 'image', provider: 'claude', kind: 'text', role: 'user', images: ['PRIVATE_IMAGE'] }),
    message('plan', 'assistant', 'LATEST_APPROVED_PLAN')];
  const result = buildSessionForkContext(history, 'source', 'Plan');
  assert.ok(result.contextText.length <= 40_000);
  assert.equal(result.truncated, true);
  assert.match(result.contextText, /IMPORTANT_GOAL/); assert.match(result.contextText, /LATEST_APPROVED_PLAN/);
  assert.doesNotMatch(result.contextText, /PRIVATE_THOUGHT|PRIVATE_IMAGE/);
});

test('portable context retains recognized Codex plans without exposing arbitrary tool inputs', () => {
  for (const toolInput of [{ plan: 'APPROVED_CODEX_PLAN' }, JSON.stringify({ plan: 'APPROVED_CODEX_PLAN' })]) {
    const result = buildSessionForkContext([
      message('task', 'user', 'Implement the approved plan.'),
      createNormalizedMessage({ id: 'plan', provider: 'codex', kind: 'tool_use', toolName: 'ExitPlanMode', toolInput }),
      createNormalizedMessage({ id: 'result', provider: 'codex', kind: 'tool_result', content: '' }),
      createNormalizedMessage({ id: 'shell', provider: 'codex', kind: 'tool_use', toolName: 'Bash', toolInput: { command: 'PRIVATE_TOOL_INPUT' } }),
    ], 'source', 'Plan');
    assert.match(result.contextText, /APPROVED_CODEX_PLAN/);
    assert.doesNotMatch(result.contextText, /PRIVATE_TOOL_INPUT/);
    assert.equal(result.truncated, false);
  }
});

test('history fingerprints survive regenerated ids but detect changes to text, roles and ordering', () => {
  const history = [message('user-1', 'user', 'Task'), message('assistant-1', 'assistant', 'Plan')];
  const digest = (messages: NormalizedMessage[]) => buildSessionForkContext(messages, 'source', 'Plan').historyDigest;
  assert.equal(digest(history), digest(history.map((entry, index) => ({ ...entry, id: `new-${index}`, timestamp: new Date().toISOString() }))));
  assert.notEqual(digest(history), digest([history[0], { ...history[1], content: 'Revised plan' }]));
  assert.notEqual(digest(history), digest([history[0], { ...history[1], role: 'user' }]));
  assert.notEqual(digest(history), digest([...history].reverse()));
});

test('a Claude run detected outside CloudCLI prevents copying its mapped app session', async () => fixture(async () => {
  getConnection().prepare('UPDATE sessions SET provider_session_id = ? WHERE session_id = ?').run('native-cli-source', 'source');
  const original = sessionsService.listRunningSessions;
  sessionsService.listRunningSessions = async () => [{ sessionId: 'source', provider: 'claude', startedAt: Date.now(), lastSeq: 0, canInterrupt: false }];
  try {
    await assert.rejects(sessionForkService.preview('source', { targetProvider: 'codex' }), { code: 'FORK_SOURCE_BUSY' });
  } finally { sessionsService.listRunningSessions = original; }
}));

test('fork routes reject invalid input and atomically persist an authenticated context fork', async () => fixture(async ({ userId }) => {
  const app = express();
  app.use(express.json());
  app.use((request: Request, _response: Response, next: NextFunction) => {
    if (!request.headers['x-fixture-anonymous']) (request as Request & { user: { id: number } }).user = { id: userId };
    next();
  });
  app.use(providerRoutes);
  app.use((error: Error & { statusCode?: number; code?: string }, _request: Request, response: Response, _next: NextFunction) => {
    response.status(error.statusCode ?? 500).json({ success: false, error: { code: error.code, message: error.message } });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const post = (route: string, body: unknown, anonymous = false) => fetch(base + route, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(anonymous ? { 'x-fixture-anonymous': '1' } : {}) }, body: JSON.stringify(body),
  });
  try {
    assert.equal((await post('/sessions/source/fork-preview', { targetProvider: 'unknown' })).status, 400);
    assert.equal((await post('/sessions/source/fork', { targetProvider: 'codex', contextText: 'x'.repeat(40_001) })).status, 400);
    assert.equal((await post('/sessions/source/fork', { targetProvider: 'codex' }, true)).status, 401);
    const preview = await (await post('/sessions/source/fork-preview', { targetProvider: 'codex' })).json() as { data: { contextText: string; historyDigest: string } };
    const response = await post('/sessions/source/fork', {
      targetProvider: 'codex', model: 'codex-low', contextText: preview.data.contextText,
      expectedHistoryDigest: preview.data.historyDigest,
    });
    assert.equal(response.status, 201);
    const result = await response.json() as { data: { sessionId: string; provider: string } };
    assert.equal(result.data.provider, 'codex');
    assert.equal(sessionsDb.getSessionById(result.data.sessionId)?.forked_from_session_id, 'source');
    assert.equal(sessionDraftsDb.getDrafts(userId).find((draft) => draft.scope === result.data.sessionId)?.text, preview.data.contextText);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
}));
