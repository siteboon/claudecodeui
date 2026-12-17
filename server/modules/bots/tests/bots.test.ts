import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import { closeConnection, getConnection, initializeDatabase, projectsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { AppError, type ProviderRuntimeWriter } from '@/shared/index.js';

test('bot homes survive restarts and fresh chats without overwriting edits or deleting history', async (t) => {
  const root = await mkdtemp(path.join(process.env.WORKSPACES_ROOT || os.homedir(), '.cloudcli-bots-test-'));
  const previousPath = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  t.mock.method(os, 'homedir', () => root);
  t.after(async () => {
    closeConnection();
    if (previousPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousPath;
    await rm(root, { recursive: true, force: true });
  });
  // An existing empty file prevents the legacy database migration from copying local data.
  await writeFile(process.env.DATABASE_PATH, '', { flag: 'wx' });
  const { botsRoutes } = await import('@/modules/bots/index.js');
  await initializeDatabase();
  const owner = Number(userDb.createUser('reviewer', 'hash').id);
  const app = express();
  app.use(express.json());
  app.use('/api/bots', (req, _res, next) => {
    Object.assign(req, { user: { id: Number(req.headers['x-user']) } });
    next();
  }, botsRoutes);
  app.use((error: AppError, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.statusCode ?? 500).json({ error: error.code });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/bots`;
  type BotResponse = { id: string; name: string; sessionId: string; role: string; memory: string; projectIds: string[] };
  async function call<T = BotResponse>(method: string, url = '', body?: unknown, status = 200, user = owner) {
    const response = await fetch(base + url, {
      method, body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'x-user': String(user) },
    });
    const payload = await response.json() as { data: T };
    assert.equal(response.status, status, JSON.stringify(payload));
    return payload.data;
  }

  const profile = { name: 'Reviewer', provider: 'codex', role: 'Review releases', memory: 'Prefer small patches' };
  await call('GET', '', undefined, 401, 0);
  await call('POST', '', { ...profile, name: '  ' }, 400);
  await call('POST', '', { ...profile, provider: 'unknown' }, 400);
  for (const provider of ['claude', 'cursor', 'opencode']) {
    const other = await call('POST', '', { ...profile, provider }, 201);
    assert.equal(sessionsDb.getSessionById(other.sessionId)?.provider, provider);
    await call('DELETE', '/' + other.id);
  }
  const { providerModelsService } = await import('@/modules/providers/index.js');
  const catalog = await providerModelsService.getProviderModels('codex');
  const model = catalog.OPTIONS.find((item) =>
    ['high', 'low'].every((level) => item.effort?.values.some((entry) => entry.value === level)))?.value;
  assert.ok(model);
  await call('POST', '', { ...profile, model: 'not-a-model' }, 400);
  await call('POST', '', { ...profile, model, effort: 'unsupported' }, 400);
  const bot = await call('POST', '', { ...profile, model, effort: 'high' }, 201);
  assert.equal(sessionsDb.getSessionById(bot.sessionId)?.model, model);
  assert.equal(sessionsDb.getSessionById(bot.sessionId)?.effort, 'high');
  const url = '/' + bot.id;
  const home = path.join(root, '.cloudcli-bots', bot.id);
  assert.equal(sessionsDb.getSessionById(bot.sessionId)?.project_path, home);
  assert.match(await readFile(path.join(home, 'AGENTS.md'), 'utf8'), /MEMORY.md/);
  assert.match(await readFile(path.join(home, 'CLAUDE.md'), 'utf8'), /@SOUL.md/);
  const initial = await call('GET', url);
  assert.equal(initial.role, profile.role);
  assert.equal(initial.memory, profile.memory);
  assert.deepEqual(await call('GET', '', undefined, 200, owner + 1), []);
  await call('GET', url, undefined, 404, owner + 1);
  await call('POST', url + '/chat', { fresh: true }, 404, owner + 1);
  await call('DELETE', url, undefined, 404, owner + 1);
  await call('PUT', url, { ...initial, name: 'QA', memory: 'Run tests' });
  await call('PUT', url, initial, 409);
  closeConnection();
  await initializeDatabase();
  assert.equal((await call<BotResponse[]>('GET'))[0].name, 'QA');
  assert.equal((await call('GET', url)).memory, 'Run tests');
  assert.equal((await call('POST', url + '/chat')).sessionId, bot.sessionId);
  const next = await call('POST', url + '/chat', { fresh: true });
  assert.notEqual(next.sessionId, bot.sessionId);
  assert.equal(sessionsDb.getSessionById(next.sessionId)?.provider, 'codex');
  assert.equal(sessionsDb.getSessionById(next.sessionId)?.project_path, home);
  sessionsDb.deleteSessionById(next.sessionId);
  const restored = await call('POST', url + '/chat');
  assert.ok(restored.sessionId && restored.sessionId !== next.sessionId);
  assert.equal(sessionsDb.getSessionById(restored.sessionId)?.effort, 'high');
  const topic = { title: 'Roadmap', provider: 'codex' };
  const inherited = await call('POST', url + '/chats', topic, 201);
  assert.equal(sessionsDb.getSessionById(inherited.sessionId)?.effort, 'high');
  const override = await call('POST', url + '/chats', { ...topic, model, effort: 'low' }, 201);
  assert.equal(sessionsDb.getSessionById(override.sessionId)?.effort, 'low');
  const defaults = await call('GET', url);
  await call('PUT', url, { ...defaults, model, effort: 'low' });
  await call('PUT', url, defaults, 409);
  assert.equal(sessionsDb.getSessionById(restored.sessionId)?.effort, 'high');
  assert.equal(sessionsDb.getSessionById(inherited.sessionId)?.effort, 'high');
  const later = await call('POST', url + '/chats', topic, 201);
  assert.equal(sessionsDb.getSessionById(later.sessionId)?.effort, 'low');
  const side = { title: 'Release notes', provider: 'claude' };
  await call('GET', url + '/chats', undefined, 404, owner + 1);
  await call('POST', url + '/chats', side, 404, owner + 1);
  await call('POST', url + '/chats', { ...side, provider: 'invalid' }, 400);
  await call('POST', url + '/chats', { ...side, title: ' ' }, 400);
  const separate = await call('POST', url + '/chats', side, 201);
  assert.equal(sessionsDb.getSessionById(separate.sessionId)?.model, null);
  assert.notEqual(separate.sessionId, restored.sessionId);
  assert.equal(sessionsDb.getSessionById(separate.sessionId)?.project_path, home);
  assert.equal((await call('POST', url + '/chat')).sessionId, restored.sessionId);
  const chats = await call<Array<{ sessionId: string; home: boolean; title: string }>>('GET', url + '/chats');
  assert.deepEqual(chats.filter((chat) => chat.home).map((chat) => chat.sessionId), [restored.sessionId]);
  assert.equal(chats.find((chat) => chat.sessionId === separate.sessionId)?.title, side.title);

  const first = projectsDb.createProjectPath(path.join(root, 'repo-one')).project;
  const second = projectsDb.createProjectPath(path.join(root, 'repo-two')).project;
  assert.ok(first && second);
  await t.test('same-titled chats, profile edits and archives stay within the selected bot', async () => {
    const create = (name: string, projectId: string) => call('POST', '', {
      ...profile, name, memory: 'Notes for ' + name, model, projectIds: [projectId],
    }, 201);
    const a = await create('Alpha', first.project_id);
    const b = await create('Beta', second.project_id);
    const sideA = await call('POST', '/' + a.id + '/chats', topic, 201);
    const sideB = await call('POST', '/' + b.id + '/chats', topic, 201);
    const activeIds = async (id: string) => (await call<{ sessionId: string }[]>('GET', '/' + id + '/chats'))
      .map((chat) => chat.sessionId);
    const originalB = await call('GET', '/' + b.id);
    assert.equal(originalB.memory, 'Notes for Beta');
    assert.deepEqual(originalB.projectIds, [second.project_id]);
    const originalA = await call('GET', '/' + a.id);
    await call('PUT', '/' + a.id, { ...originalA, memory: 'Edited', model: '', effort: 'default' });
    const edited = await call<BotResponse & { model: string }>('GET', '/' + a.id);
    assert.equal(edited.memory, 'Edited');
    assert.equal(edited.model, '');
    assert.deepEqual(edited.projectIds, [first.project_id]);
    for (const [row, chat] of [[a, sideA], [b, sideB]]) {
      assert.deepEqual(await activeIds(row.id), [row.sessionId, chat.sessionId]);
      for (const id of [row.sessionId, chat.sessionId]) {
        const session = sessionsDb.getSessionById(id);
        assert.equal(session?.project_path, path.join(root, '.cloudcli-bots', row.id));
        assert.equal(session?.model, model);
      }
    }
    const count = () => getConnection().prepare('SELECT COUNT(*) FROM sessions').pluck().get();
    const total = count();
    sessionsDb.archiveSessions([sideA.sessionId]);
    assert.equal((await call('POST', '/' + a.id + '/chat')).sessionId, a.sessionId);
    assert.equal(count(), total);
    assert.ok(sessionsDb.getSessionById(sideA.sessionId)?.isArchived);
    assert.deepEqual(await activeIds(a.id), [a.sessionId]);
    assert.deepEqual(await activeIds(b.id), [b.sessionId, sideB.sessionId]);
    assert.deepEqual(await call('GET', '/' + b.id), originalB);
    for (const row of [a, b]) await call('DELETE', '/' + row.id);
  });
  const projectIds = [second.project_id, first.project_id];
  const instructions = path.join(home, 'AGENTS.md');
  const oldInstructions = await readFile(instructions, 'utf8');
  await writeFile(instructions, oldInstructions + 'Local notes');
  const before = await call('GET', url);
  await call('PUT', url, { ...before, projectIds: ['invented'] }, 400);
  await call('PUT', url, { ...before, projectIds: 'bad' }, 400);
  await call('PUT', url, { ...before, projectIds });
  const linked = await call('GET', url);
  assert.deepEqual(linked.projectIds, projectIds);
  assert.match(await readFile(instructions, 'utf8'), /Local notes[\s\S]*repo-two.*repo-one/);
  await call('PUT', url, before, 409);
  await t.test('owner-scoped automation dispatch, change detection and proactive replies', async (automation) => {
    const { botAutomations } = await import('@/modules/bots/services/bot-automations.service.js');
    const { startBotAutomations, stopBotAutomations } = await import('@/modules/bots/index.js');
    const endpoint = url + '/automations';
    type SessionLink = { sessionId: string; title: string };
    type Result = {
      approvals: SessionLink[];
      rules: Array<{ id: string; state: string; enabled: number; nextAt: number; workerSession: string | null }>;
      notices: Array<{ id: string; message: string; kind: string; workerTitle: string | null; workerSession: string | null; dismissed: number }>;
      suggestions: Array<{ id: string; title: string; ask: string; link: string | null }>;
    };
    const list = () => call<Result>('GET', endpoint);
    const add = (body: object) => call<Result>('POST', endpoint, { minutes: 5, prompt: 'Review', ...body }, 201);
    const control = (id: string, action: string) => call<Result>('PUT', endpoint + '/' + id, { action });
    let busy = true;
    let asks = 0;
    let answer = 'NO_UPDATE';
    const runtime = {
      hasBackgroundWork: () => busy,
      askSideQuestion: async () => {
        asks++;
        return { status: 'done', answer };
      },
    } as unknown as ProviderRuntimeGateway;
    const sends: string[] = [];
    const tick = (now: number) => botAutomations.tick(runtime, now, async (input) => {
      assert.equal(input.sessionId, restored.sessionId);
      assert.equal(input.userId, owner);
      assert.equal(input.options?.effort, 'high');
      assert.ok(!input.interruptActiveRun);
      sends.push(input.content);
      return { started: true, error: null };
    });
    await call('GET', endpoint, undefined, 404, owner + 1);
    await call('POST', endpoint, { kind: 'interval', prompt: 'Wait', minutes: 1 }, 400);
    await call('POST', endpoint, { kind: 'once', prompt: 'Wait', at: 1 }, 400);
    const at = Date.now() + 10000;
    const once = (await add({ kind: 'once', at })).rules[0];
    await call('PUT', endpoint + '/' + once.id, { action: 'run' }, 404, owner + 1);
    await tick(at - 1);
    assert.equal((await list()).rules[0].state, 'waiting');
    await tick(at);
    assert.equal((await list()).rules[0].state, 'busy');
    busy = false;
    await Promise.all([tick(at + 60000), tick(at + 60000)]);
    assert.deepEqual(sends, ['Review']);
    assert.equal((await list()).rules[0].enabled, 0);
    await call('PUT', endpoint + '/' + once.id, { action: 'run' }, 400);
    const notice = (await list()).notices[0];
    assert.equal(notice.message, 'Review');
    const dismiss = url + '/notices/' + notice.id + '/dismiss';
    await call('POST', dismiss, {}, 404, owner + 1);
    assert.deepEqual(await call('GET', '/activity', undefined, 200, owner + 1), []);
    assert.equal((await call<unknown[]>('GET', '/activity')).length, 1);
    await call('POST', dismiss, {});
    assert.deepEqual(await call('GET', '/activity'), []);
    const recurring = (await add({ kind: 'interval' })).rules[0];
    await control(recurring.id, 'pause');
    await tick(recurring.nextAt);
    assert.equal(sends.length, 1);
    await control(recurring.id, 'resume');
    await control(recurring.id, 'run');
    await tick(at);
    assert.equal(sends.length, 2);
    getConnection().prepare("UPDATE bot_automations SET state = 'running' WHERE id = ?").run(recurring.id);
    startBotAutomations(runtime);
    stopBotAutomations();
    assert.equal((await list()).rules[0].state, 'interrupted');
    await control(recurring.id, 'remove');

    await mkdir(first.project_path, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org',
      '-c', 'commit.gpgsign=false', ...args], { cwd: first.project_path, stdio: 'ignore' });
    git('init');
    git('commit', '--allow-empty', '-m', 'baseline');
    const commit = (await add({ kind: 'commit' })).rules[0];
    await tick(at);
    assert.equal(sends.length, 2);
    git('commit', '--allow-empty', '-m', 'new revision');
    await tick(at + 300000);
    await tick(at + 600000);
    assert.equal(sends.length, 3);
    assert.match(sends[2], /Git observations/);
    assert.doesNotMatch(sends[2], /new revision/);
    await control(commit.id, 'remove');

    const passive = (await add({ kind: 'look', prompt: '' })).rules[0];
    await tick(at);
    assert.ok((await list()).notices.some((item) => item.message.includes('tracked files')));
    assert.equal(asks, 0);
    await control(passive.id, 'remove');
    const look = (await add({ kind: 'look', proactive: true })).rules[0];
    await call('POST', endpoint, { kind: 'look', prompt: '', minutes: 10 }, 400);
    await tick(at);
    assert.equal((await list()).rules[0].state, 'needsChat');
    sessionsDb.assignProviderSessionId(restored.sessionId, 'provider-home');
    await tick(at + 300000);
    assert.equal((await list()).rules[0].state, 'quiet');
    await tick(at + 600000);
    assert.equal(asks, 1);
    answer = JSON.stringify([{ title: 'Review changes', why: 'New revision', ask: 'Review this change.' }]);
    await writeFile(path.join(home, 'TASKS.md'), 'private task contents');
    await tick(at + 900000);
    await tick(at + 1200000);
    assert.equal(asks, 2);
    assert.equal(sends.length, 3);
    const checked = await list();
    assert.equal(checked.suggestions.length, 1);
    assert.equal(checked.suggestions[0].ask, 'Review this change.');
    const decide = url + '/suggestions/' + checked.suggestions[0].id;
    await call('POST', decide, { action: 'start' }, 404, owner + 1);
    await call('POST', decide, { action: 'dismiss' });
    await call('POST', decide, { action: 'start' }, 404);
    assert.equal((await list()).suggestions.length, 0);
    assert.doesNotMatch(JSON.stringify(checked), /private task contents/);
    await control(look.id, 'remove');
    const { nextCalendarRun } = await import('@/modules/bots/services/bot-calendar.service.js');
    const schedule = { time: '09:00', days: [1, 2, 3, 4, 5], zone: 'Asia/Seoul' };
    const friday = Date.parse('2026-12-18T09:00:00+09:00');
    assert.equal(nextCalendarRun(JSON.stringify(schedule), friday), Date.parse('2026-12-21T09:00:00+09:00'));
    await call('POST', endpoint, { ...schedule, kind: 'calendar', days: [], prompt: 'Wait' }, 400);
    const { botLook } = await import('@/modules/bots/services/bot-look.service.js');
    const lookSchedule = { ...schedule, hours: botLook.hours('4h') };
    assert.equal(nextCalendarRun(JSON.stringify(lookSchedule), friday), Date.parse('2026-12-18T12:00:00+09:00'));
    const config = { kind: 'look', prompt: 'Review', cadence: '4h', zone: 'Asia/Seoul', proactive: true, sessions: true };
    await call('POST', endpoint, { ...config, github: 'https://example.org/invalid' }, 400);
    await call('POST', endpoint, { ...config, cadence: 'unexpected' }, 400);
    assert.equal(botLook.settings(owner, { github: 'example/project#123' }).github, 'example/project#123');
    const scheduled = (await add({ ...config, github: 'example/project' })).rules[0];
    assert.ok(scheduled.nextAt > Date.now());
    sessionsDb.createAppSession('idle-project', 'codex', first.project_path, 'Code review');
    getConnection().prepare("UPDATE sessions SET updated_at=datetime('now', '-2 days') WHERE session_id='idle-project'").run();
    let invalidChecks = false;
    const fetchRemote = t.mock.method(globalThis, 'fetch', async (address: string) => {
      assert.ok(address.startsWith('https://api.github.com/repos/example/project/'));
      if (invalidChecks && address.includes('actions')) return Response.json(null);
      return Response.json(address.includes('actions') ? { workflow_runs: [] } : [{ number: 123, title: 'New issue', comments: 2 }]);
    });
    try {
      const { sources } = await botLook.gather(owner, bot.id, scheduled.id, projectIds, Date.now());
      assert.equal(sources[0].link, '/session/idle-project');
      assert.match(sources[0].label, /idle over a day/);
      assert.equal(sources[1].link, 'https://github.com/example/project/issues/123');
      invalidChecks = true;
      const partial = await botLook.gather(owner, bot.id, scheduled.id, projectIds, Date.now());
      assert.deepEqual(partial.errors, ['GitHub CI']);
      assert.deepEqual(partial.sources, sources);
      const cards = botLook.parse(JSON.stringify([
        { title: 'Review changes', why: 'Repeat', ask: 'Already dismissed' },
        { title: 'Follow up', why: 'Waiting', ask: 'Check status', source: 0, link: 'https://example.org' },
        { title: 'Follow up', why: 'Duplicate', ask: 'Check status' },
      ]), sources);
      assert.equal(botLook.publish(bot.id, cards, Date.now()), 1);
      assert.equal(botLook.pending(bot.id)[0].link, '/session/idle-project');
      assert.equal(botLook.parse('[]', []).length, 0);
      assert.equal(botLook.parse(JSON.stringify(new Array(10).fill(cards[0])), []).length, 5);
    } finally {
      fetchRemote.mock.restore();
    }
    const item = (await list()).suggestions[0];
    await call('POST', url + '/suggestions/' + item.id, { action: 'start' });
    assert.equal(sends.length, 3);
    assert.deepEqual(botLook.history(bot.id, Date.now()).started, ['Follow up']);
    assert.deepEqual(botLook.history(bot.id, Date.now() + 15 * 86400000).started, []);
    assert.deepEqual(botLook.history(bot.id, Date.now() + 15 * 86400000).dismissed, ['Review changes']);
    assert.deepEqual(botLook.history(bot.id, Date.now() + 31 * 86400000).dismissed, []);
    await control(scheduled.id, 'remove');
    const daily = (await add({ kind: 'calendar', ...schedule })).rules[0];
    await tick(daily.nextAt);
    assert.equal(sends.length, 4);
    assert.ok((await list()).rules[0].nextAt > daily.nextAt);
    await control(daily.id, 'remove');

    answer = 'Use a separate test branch.';
    const memory = (await add({ kind: 'memory', ...schedule, prompt: '' })).rules[0];
    await tick(memory.nextAt);
    const proposal = (await list()).notices.find((entry) => entry.message === answer);
    assert.ok(proposal);
    const review = url + '/notices/' + proposal.id + '/memory';
    assert.equal((await call('GET', url)).memory, 'Run tests');
    await call('POST', review, { action: 'apply' }, 404, owner + 1);
    await call('POST', review, { action: 'apply' });
    assert.equal((await call('GET', url)).memory, 'Run tests\n\n' + answer);
    await call('POST', review, { action: 'apply' }, 400);
    await call('POST', review, { action: 'undo' });
    assert.equal((await call('GET', url)).memory, 'Run tests');
    await tick((await list()).rules[0].nextAt);
    assert.equal(asks, 3);
    await control(memory.id, 'remove');

    // Simulate a pre-link database, then reopen with the migration applied twice.
    const legacy = (await list()).notices;
    getConnection().exec('ALTER TABLE bot_notices DROP COLUMN worker_session');
    for (let i = 0; i < 2; i++) {
      closeConnection();
      await initializeDatabase();
      assert.deepEqual((await list()).notices, legacy);
    }

    await call('POST', endpoint, { kind: 'worker', projectId: 'unknown', prompt: 'Check' }, 400);
    const { chatRunRegistry, onRunSettled } = await import('@/modules/websocket/index.js');
    automation.after(() => chatRunRegistry.clearAll());
    const startRun = (sessionId: string) => {
      const run = chatRunRegistry.startRun({
        appSessionId: sessionId, provider: 'codex', providerSessionId: null, connection: null, userId: owner,
      });
      assert.ok(run);
      return run;
    };
    const report = (sessionId: string, ...texts: string[]) => {
      const run = startRun(sessionId);
      run.writer.send({ kind: 'text', role: 'user', content: 'Task' });
      for (const content of texts) run.writer.send({ kind: 'text', role: 'assistant', content });
      chatRunRegistry.completeRunIfCurrent(run, { exitCode: 0 });
      return { started: true, error: null };
    };
    const inlineMarker = 'Documented NEEDS_YOU: in the guide.';
    const delegate = async (prompt: string) => (await add({ kind: 'worker', projectId: first.project_id, prompt })).rules[0];
    const worker = await delegate('Review A');
    let workerId = '';
    await botAutomations.tick(runtime, worker.nextAt, async ({ sessionId, content }) => {
      assert.match(content, /Review/);
      assert.notEqual(sessionId, restored.sessionId);
      workerId = sessionId;
      return report(sessionId, inlineMarker);
    });
    assert.equal((await list()).rules[0].state, 'sent');
    const worktree = sessionsDb.getSessionById(workerId)?.project_path;
    assert.ok(worktree && worktree !== first.project_path && worktree !== home);
    assert.equal(execFileSync('git', ['branch', '--show-current'], { cwd: worktree, encoding: 'utf8' }).trim(), 'bot/' + worker.id);
    await call('PUT', endpoint + '/' + worker.id, { action: 'run' }, 400);
    const pending = { ...runtime, getPendingApprovalsForSession: (id: string) => id === workerId ? [{}] : [] };
    startBotAutomations(pending);
    try {
      assert.deepEqual((await list()).approvals.map((entry) => entry.sessionId), [workerId]);
      await control(worker.id, 'remove');
      assert.deepEqual((await list()).approvals, []);
    } finally {
      stopBotAutomations();
    }
    assert.ok(sessionsDb.getSessionById(workerId));
    git('worktree', 'remove', worktree);

    const other = await delegate('Review B');
    await botAutomations.tick(runtime, other.nextAt, async ({ sessionId }) => report(sessionId, 'Done'));
    const otherId = (await list()).rules[0].workerSession;
    assert.ok(otherId && otherId !== workerId);
    closeConnection();
    await initializeDatabase();
    await call('GET', endpoint, undefined, 404, owner + 1);
    const results = async () => (await list()).notices.filter(item => item.kind === 'worker');
    assert.deepEqual((await results()).map(item => [item.message, item.workerTitle, item.workerSession]), [
      ['Done', 'QA · Review B', otherId], [inlineMarker, 'QA · Review A', workerId],
    ]);
    type Activity = { botId: string; approvals: number; decisions: number; unread: number; workers: SessionLink[] };
    const activity = () => call<Activity[]>('GET', '/activity');
    const workers = async () => (await activity()).flatMap(row => row.workers);
    assert.deepEqual(await workers(), [{ sessionId: otherId, title: 'QA · Review B', status: 'sent' }]);
    assert.deepEqual(await call('GET', '/activity', undefined, 200, owner + 1), []);
    sessionsDb.updateSessionIsArchived(otherId, true);
    assert.deepEqual(await workers(), []);
    assert.equal((await list()).rules[0].workerSession, null);
    assert.equal((await results())[0].workerSession, null);
    assert.equal((await results())[0].workerTitle, null);
    sessionsDb.updateSessionIsArchived(otherId, false);
    sessionsDb.deleteSessionById(workerId);
    assert.deepEqual((await results()).map(item => [item.message, item.workerSession]), [['Done', otherId], [inlineMarker, null]]);

    const failed = await delegate('Review C');
    await botAutomations.tick(runtime, failed.nextAt, async () => { throw new Error('Lost connection'); });
    const failedId = (await list()).rules[0].workerSession;
    assert.ok(failedId);
    const failures = async () => (await list()).notices.filter(item => item.kind === 'workerFailure');
    assert.equal((await failures())[0].workerSession, failedId);
    const incomplete = await delegate('Review D');
    getConnection().prepare("UPDATE bot_automations SET state = 'running', enabled = 1 WHERE id IN (?, ?)").run(other.id, incomplete.id);
    for (let i = 0; i < 2; i++) {
      startBotAutomations(runtime);
      stopBotAutomations();
      const notices = await failures();
      assert.equal(notices.length, 3);
      assert.equal(notices.find(item => item.message === 'Review B')?.workerSession, otherId);
      assert.equal(notices.find(item => item.message === 'Review D')?.workerSession, null);
    }
    for (const rule of [other, failed, incomplete]) {
      await call('PUT', endpoint + '/' + rule.id, { action: 'run' }, 400);
    }
    const acknowledged = (await failures())[0].id;
    await call('POST', url + '/notices/' + acknowledged + '/dismiss', {});
    assert.equal((await failures()).find(item => item.id === acknowledged)?.dismissed, 1);
    const questions = async () => (await list()).notices.filter(item => item.kind === 'decision' && !item.dismissed);
    const workspaces = [];
    const questionRules: string[] = [];
    for (const task of ['Release', 'Rollback']) {
      const next = await delegate(task);
      await botAutomations.tick(runtime, next.nextAt, async ({ content, sessionId }) => {
        assert.match(content, /NEEDS_YOU:/);
        return report(sessionId, 'NEEDS_YOU: ' + task + '?');
      });
      const session = (await list()).rules[0].workerSession;
      assert.ok(session);
      workspaces.push(sessionsDb.getSessionById(session)!.project_path!);
      questionRules.push(next.id);
    }
    const waiting = await questions();
    assert.equal(waiting.length, 2);
    assert.equal(waiting[0].message, 'Rollback?');
    assert.equal(waiting[1].message, 'Release?');
    const releaseId = waiting[1].workerSession;
    const rollbackId = waiting[0].workerSession;
    assert.ok(releaseId && rollbackId && rollbackId !== releaseId);
    await automation.test('pending approvals follow open questions after worker rules are removed', async () => {
      const pendingIds = new Set([releaseId]);
      const expected = [{ sessionId: releaseId, title: waiting[1].workerTitle }];
      const assertNoApprovals = async () => {
        assert.deepEqual((await list()).approvals, []);
        assert.equal((await activity())[0].approvals, 0);
      };
      startBotAutomations({ ...runtime, getPendingApprovalsForSession: (id) => pendingIds.has(id) ? [{}] : [] });
      try {
        assert.deepEqual((await list()).approvals, expected);
        const [before] = await activity();
        assert.equal(before.approvals, 1);
        for (const id of questionRules) await control(id, 'remove');
        const inbox = await list();
        const [summary] = await activity();
        assert.deepEqual([inbox.approvals.length, summary.approvals, summary.decisions], [1, 1, 2]);
        assert.deepEqual(inbox.approvals, expected);
        assert.equal(summary.unread, before.unread);
        assert.ok(!summary.workers.some(worker => worker.sessionId === releaseId || worker.sessionId === rollbackId));
        await call('GET', endpoint, undefined, 404, owner + 1);
        assert.deepEqual(await call('GET', '/activity', undefined, 200, owner + 1), []);
        const sibling = await call('POST', '', { ...profile, name: 'Sibling' }, 201);
        assert.deepEqual((await call<Result>('GET', '/' + sibling.id + '/automations')).approvals, []);
        assert.deepEqual((await activity()).map(row => row.botId), [bot.id]);
        await call('DELETE', '/' + sibling.id);

        sessionsDb.updateSessionIsArchived(releaseId, true);
        await assertNoApprovals();
        sessionsDb.updateSessionIsArchived(releaseId, false);
        assert.deepEqual((await list()).approvals, expected);
        pendingIds.clear();
        await assertNoApprovals();
        assert.deepEqual(await questions(), waiting);

        pendingIds.add(rollbackId);
        const resolveUrl = url + '/notices/' + waiting[0].id + '/dismiss';
        await call('POST', resolveUrl, { resolve: true }, 404, owner + 1);
        await call('POST', resolveUrl, {});
        assert.equal((await activity())[0].decisions, 2);
        await call('POST', resolveUrl, { resolve: true });
        closeConnection();
        await initializeDatabase();
        assert.equal((await activity())[0].decisions, 1);
        assert.deepEqual(await questions(), [waiting[1]]);
        await assertNoApprovals();
        pendingIds.add(releaseId);
        sessionsDb.deleteSessionById(releaseId);
        await assertNoApprovals();
        assert.equal((await questions())[0].workerSession, null);
      } finally {
        stopBotAutomations();
      }
    });

    for (const [scenario, texts] of Object.entries({
      'no reply': [], 'empty text': [''], 'whitespace': [' \n\t '], 'empty text after progress': ['Checking…', ''],
      'decision marker only': ['NEEDS_YOU:'],
      'whitespace after decision marker': ['NEEDS_YOU: \t\r\n '],
    })) {
      await automation.test(`worker with ${scenario} requires review without replay`, async () => {
        const prompt = 'Check the release';
        const previous = await list();
        const rule = await delegate(prompt);
        const dispatched: string[] = [];
        const dispatch = () => botAutomations.tick(runtime, rule.nextAt, async ({ sessionId }) => {
          dispatched.push(sessionId);
          return report(sessionId, ...texts);
        });
        await dispatch();
        await dispatch();
        assert.equal(dispatched.length, 1);
        const [session] = dispatched;
        workspaces.push(sessionsDb.getSessionById(session)!.project_path!);
        const { rules, notices } = await list();
        assert.deepEqual(rules.filter(item => item.id !== rule.id), previous.rules);
        assert.equal(notices.length, previous.notices.length + 1);
        const current = rules.find(item => item.id === rule.id);
        assert.equal(current?.workerSession, session);
        const reports = notices.filter(item => item.workerSession === session);
        assert.deepEqual(reports.map(item => [item.kind, item.message]), [
          ['workerFailure', 'No final report. Review the worker session.'],
        ]);
        assert.equal(current.state, 'error');
        assert.equal(current.enabled, 0);
        await call('PUT', endpoint + '/' + rule.id, { action: 'run' }, 400);
      });
    }
    const final = { kind: 'text', role: 'assistant', responsePhase: 'final_answer', content: 'Verified' };
    const progress = { ...final, responsePhase: 'commentary', content: 'Checking…' };
    const reportsFor = async (session: string) => (await list()).notices
      .filter(item => item.workerSession === session).map(item => [item.kind, item.message]);

    for (const scenario of ['report', 'question', 'error', 'abort', 'nonzero exit', 'progress only',
      'unlabelled', 'empty final', 'replacement', 'lost registry']) {
      await automation.test(`worker after early send error: ${scenario}`, async () => {
        const rule = await delegate('Check after disconnect');
        const dispatched: string[] = [];
        const dispatch = () => botAutomations.tick(runtime, rule.nextAt, async ({ sessionId }) => {
          dispatched.push(sessionId);
          startRun(sessionId).writer.send(progress);
          if (scenario === 'question') return { started: true, error: 'Disconnected' };
          throw new Error('Lost connection');
        });
        await dispatch();
        const [session] = dispatched;
        workspaces.push(sessionsDb.getSessionById(session)!.project_path!);
        const run = chatRunRegistry.getRun(session);
        assert.ok(run && run.status === 'running' && chatRunRegistry.isProcessing(session));
        await dispatch();
        assert.equal((await list()).rules[0].state, 'running');
        assert.deepEqual(await reportsFor(session), []);

        if (scenario === 'question') {
          // Restart the scheduler with the same live registry. Its settle callback must
          // publish without another tick, even if the session immediately gets a new run.
          closeConnection();
          await initializeDatabase();
          startBotAutomations({ ...runtime, getPendingApprovalsForSession: () => [] });
          try {
            assert.deepEqual(await reportsFor(session), []);
            run.writer.send({ ...final, content: 'NEEDS_YOU: Which release?' });
            chatRunRegistry.completeRunIfCurrent(run, { exitCode: 0 });
            report(session, 'Later turn');
            assert.deepEqual(await reportsFor(session), [['decision', 'Which release?']]);
          } finally {
            stopBotAutomations();
          }
        } else if (scenario === 'replacement') {
          chatRunRegistry.clearAll();
          const otherRun = startRun(session);
          otherRun.writer.send({ ...final, content: 'Unrelated answer' });
          chatRunRegistry.completeRunIfCurrent(otherRun, { exitCode: 0 });
        } else if (scenario === 'lost registry') {
          chatRunRegistry.clearAll();
          closeConnection();
          await initializeDatabase();
          startBotAutomations(runtime);
          stopBotAutomations();
        } else {
          if (scenario === 'empty final') run.writer.send({ ...final, content: ' ' });
          else if (scenario === 'unlabelled') run.writer.send({ ...final, responsePhase: undefined });
          else if (scenario !== 'progress only') run.writer.send(final);
          if (scenario === 'error') run.writer.send({ kind: 'error', content: 'Runtime failed' });
          chatRunRegistry.completeRunIfCurrent(run, {
            exitCode: scenario === 'nonzero exit' ? 1 : 0, aborted: scenario === 'abort',
          });
          if (scenario === 'progress only') run.writer.send(final);
        }
        await dispatch();
        await dispatch();
        assert.deepEqual(dispatched, [session]);
        const current = (await list()).rules[0];
        assert.equal(current.workerSession, session);
        assert.equal(current.enabled, 0);
        const expected = scenario === 'question' ? ['decision', 'Which release?']
          : scenario === 'report' ? ['worker', 'Verified']
          : ['workerFailure', 'No final report. Review the worker session.'];
        assert.deepEqual(await reportsFor(session), [expected]);
        assert.equal(current.state, expected[0] === 'workerFailure' ? 'error' : 'sent');
      });
    }
    for (const scenario of ['report', 'question', 'background only', 'inactive', 'failed before throw',
      'error', 'abort', 'failed exit', 'progress only', 'empty final', 'lost activity', 'stuck activity',
      'synthetic success', 'synthetic before throw', 'replacement']) {
      await automation.test(`detached worker after runtime disconnect: ${scenario}`, async (testCase) => {
        const { sessionsService } = await import('@/modules/providers/index.js');
        testCase.mock.method(sessionsService, 'getExternalSessionActivity', async () => null);
        const rule = await delegate('Recover report');
        const writers: ProviderRuntimeWriter[] = [];
        const settled: string[] = [];
        testCase.after(onRunSettled(id => settled.push(id)));
        let activeSession = '';
        const synthetic: ProviderRuntimeGateway = {
          ...runtime,
          hasRuntime: () => true,
          hasBackgroundWork: id => id === activeSession && scenario !== 'inactive',
          getPendingApprovalsForSession: () => [],
          run: async (_provider, _command, options, writer) => {
            activeSession = options.sessionId;
            writers.push(writer);
            if (scenario !== 'background only') writer.send(progress);
            if (scenario === 'failed before throw') writer.send({ kind: 'complete', exitCode: 1 });
            if (scenario === 'synthetic before throw') {
              writer.send(final);
              chatRunRegistry.completeRun(activeSession, { exitCode: 0 });
            }
            throw new Error('Lost connection');
          },
        };
        const poll = () => botAutomations.tick(synthetic, rule.nextAt);
        await poll();
        const session = activeSession;
        const run = chatRunRegistry.getRun(session);
        assert.ok(run && run.writer === writers[0]);
        workspaces.push(sessionsDb.getSessionById(session)!.project_path!);
        await poll();
        const failure = ['workerFailure', 'No final report. Review the worker session.'];
        const immediate = ['background only', 'inactive', 'failed before throw', 'synthetic before throw'].includes(scenario);
        assert.deepEqual(await reportsFor(session), immediate ? [failure] : []);
        assert.equal(chatRunRegistry.isProcessing(session), !immediate);

        if (scenario === 'question') {
          closeConnection();
          await initializeDatabase();
          startBotAutomations(synthetic);
          testCase.after(stopBotAutomations);
          assert.deepEqual(await reportsFor(session), []);
        }
        if (scenario === 'replacement') {
          chatRunRegistry.clearAll();
          const other = startRun(session);
          other.writer.send({ ...final, content: 'Different turn' });
        }
        if (scenario === 'lost activity') {
          activeSession = '';
          await poll();
        }
        if (scenario === 'stuck activity') {
          await botAutomations.tick(synthetic, Date.now() + chatRunRegistry.replayWindowMs);
        }
        const [writer] = writers;
        if (scenario === 'question') writer.send({ ...final, content: 'NEEDS_YOU: Which release?' });
        else if (scenario === 'empty final') writer.send({ ...final, content: ' ' });
        else if (scenario !== 'progress only') writer.send(final);
        if (scenario === 'error') writer.send({ kind: 'error', content: 'Provider error' });
        if (scenario === 'synthetic success') chatRunRegistry.completeRunIfCurrent(run, { exitCode: 0 });
        writer.send({ kind: 'complete', exitCode: scenario === 'failed exit' ? 1 : 0, aborted: scenario === 'abort' });
        activeSession = '';
        writer.send(final);
        writer.send({ kind: 'complete', exitCode: 0 });
        if (scenario === 'question') assert.deepEqual(await reportsFor(session), [['decision', 'Which release?']]);
        await poll();
        await poll();
        const expected = scenario === 'question' ? ['decision', 'Which release?']
          : scenario === 'report' ? ['worker', 'Verified'] : failure;
        assert.deepEqual(await reportsFor(session), [expected]);
        const current = (await list()).rules[0];
        assert.equal(current.workerSession, session);
        assert.equal(current.enabled, 0);
        assert.equal(current.state, expected === failure ? 'error' : 'sent');
        assert.equal(writers.length, 1);
        assert.equal(run.events.filter(event => event.kind === 'complete').length, 1);
        assert.deepEqual(settled, [session]);
        if (scenario === 'replacement') assert.ok(chatRunRegistry.isProcessing(session));
      });
    }
    await automation.test('detached dispatch reads the reserved run even after a follow-up starts', async (testCase) => {
      const { sessionsService } = await import('@/modules/providers/index.js');
      testCase.mock.method(sessionsService, 'getExternalSessionActivity', async () => null);
      const rule = await delegate('Normal dispatch');
      const synthetic: ProviderRuntimeGateway = {
        ...runtime,
        hasRuntime: () => true,
        run: async (_provider, _command, options, writer) => {
          writer.send(final);
          chatRunRegistry.completeRun(options.sessionId, { exitCode: 0 });
          report(options.sessionId, 'Different turn');
        },
      };
      await botAutomations.tick(synthetic, rule.nextAt);
      const session = (await list()).rules[0].workerSession;
      assert.ok(session);
      workspaces.push(sessionsDb.getSessionById(session)!.project_path!);
      assert.deepEqual(await reportsFor(session), [['worker', 'Verified']]);
    });
    await automation.test('detached dispatch without a terminal event fails even after final text', async (testCase) => {
      const { sessionsService } = await import('@/modules/providers/index.js');
      testCase.mock.method(sessionsService, 'getExternalSessionActivity', async () => null);
      const rule = await delegate('Runtime ended unexpectedly');
      let sends = 0;
      const synthetic: ProviderRuntimeGateway = {
        ...runtime,
        hasRuntime: () => true,
        run: async (_provider, _command, _options, writer) => {
          sends++;
          writer.send(final);
        },
      };
      await botAutomations.tick(synthetic, rule.nextAt);
      await botAutomations.tick(synthetic, rule.nextAt);
      const session = (await list()).rules[0].workerSession;
      assert.ok(session);
      workspaces.push(sessionsDb.getSessionById(session)!.project_path!);
      assert.equal(sends, 1);
      assert.equal(chatRunRegistry.getRun(session)?.events.at(-1)?.exitCode, 1);
      assert.deepEqual(await reportsFor(session), [['workerFailure', 'No final report. Review the worker session.']]);
    });
    const beforeRestart = await list();
    closeConnection();
    await initializeDatabase();
    startBotAutomations(runtime);
    stopBotAutomations();
    assert.deepEqual(await list(), beforeRestart);
    for (const dir of workspaces) git('worktree', 'remove', dir);
    for (const id of [otherId, failedId]) git('worktree', 'remove', sessionsDb.getSessionById(id)!.project_path!);
  });
  await call('PUT', url, { ...linked, projectIds: [] });
  assert.doesNotMatch(await readFile(instructions, 'utf8'), /repo-one/);
  assert.match(await readFile(instructions, 'utf8'), /Local notes/);
  const file = path.join(home, 'MEMORY.md');
  await rm(file);
  await call('POST', url + '/chat', { fresh: true }, 409);
  await call('POST', url + '/chat', {}, 409);
  await call('POST', url + '/chats', side, 409);
  assert.equal((await call<BotResponse[]>('GET'))[0].sessionId, restored.sessionId);
  assert.equal((await call<BotResponse[]>('GET', url + '/chats')).length, chats.length);
  await writeFile(file, 'Run tests');
  const settings = await call('GET', url);
  await writeFile(file, 'Edited outside CloudCLI');
  await call('PUT', url, settings, 409);
  assert.equal((await call('GET', url)).memory, 'Edited outside CloudCLI');
  if (process.platform !== 'win32') {
    await rm(file);
    await symlink(path.join(home, 'SOUL.md'), file);
    await call('GET', url, undefined, 409);
    await call('PUT', url, settings, 409);
  }
  await call('DELETE', url);
  assert.deepEqual(await call('GET'), []);
  assert.ok(sessionsDb.getSessionById(bot.sessionId));
  assert.equal(await readFile(path.join(home, 'SOUL.md'), 'utf8'), profile.role);
});
