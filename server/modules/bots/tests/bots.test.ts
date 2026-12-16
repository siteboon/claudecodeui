import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import { closeConnection, initializeDatabase, projectsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { AppError } from '@/shared/index.js';

test('bot homes survive restarts and fresh chats without overwriting edits or deleting history', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-bots-'));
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
