import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getConnection, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { sessionsService } from '@/modules/providers/index.js';
import { AppError, type LLMProvider } from '@/shared/index.js';

type Bot = { id: string; name: string; provider: LLMProvider; sessionId: string | null };
type Profile = { name: string; role: string; memory: string };

const columns = 'id, name, provider, session_id AS sessionId';
const root = () => path.join(os.homedir(), '.cloudcli-bots');

function find(userId: number, id: string): Bot {
  const row = getConnection().prepare(`SELECT ${columns} FROM bots WHERE user_id = ? AND id = ?`)
    .get(userId, id) as Bot | undefined;
  if (!row) throw new AppError('Bot not found.', { statusCode: 404, code: 'BOT_NOT_FOUND' });
  return row;
}

function unavailable(): never {
  throw new AppError('Check the bot home and its role and memory files.', { statusCode: 409, code: 'BOT_HOME_UNAVAILABLE' });
}

// Only server-generated IDs ever reach the filesystem. Never follow a replaced home or profile file.
function homeOf(bot: Bot): string {
  const home = path.join(root(), bot.id);
  if (!lstatSync(root(), { throwIfNoEntry: false })?.isDirectory()
    || !lstatSync(home, { throwIfNoEntry: false })?.isDirectory()) unavailable();
  return home;
}

function readProfile(bot: Bot) {
  const home = homeOf(bot);
  function read(file: string) {
    const target = path.join(home, file);
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 128000) unavailable();
    return readFileSync(target, 'utf8');
  }
  const role = read('SOUL.md');
  const memory = read('MEMORY.md');
  const revision = createHash('sha256').update(JSON.stringify([bot.name, role, memory])).digest('hex');
  return { ...bot, role, memory, revision };
}

function writeProfile(home: string, file: string, value: string) {
  const temp = path.join(home, randomUUID());
  try {
    writeFileSync(temp, value, { flag: 'wx', mode: 0o600 });
    renameSync(temp, path.join(home, file));
  } finally {
    rmSync(temp, { force: true });
  }
}

function newChat(bot: Bot, home: string): Bot {
  const sessionId = randomUUID();
  sessionsDb.createAppSession(sessionId, bot.provider, home, bot.name);
  getConnection().prepare('UPDATE bots SET session_id = ? WHERE id = ?').run(sessionId, bot.id);
  return { ...bot, sessionId };
}

/** Bots routes use this service to manage profiles and ordinary provider-backed sessions. */
export const botsService = {
  list(userId: number): Bot[] {
    return getConnection().prepare(`SELECT ${columns} FROM bots WHERE user_id = ? ORDER BY name COLLATE NOCASE, id`)
      .all(userId) as Bot[];
  },

  details(userId: number, id: string) {
    return readProfile(find(userId, id));
  },

  create(userId: number, provider: string, profile: Profile) {
    const agent = sessionsService.listProviderIds().find((candidate) => candidate === provider);
    if (!agent) throw new AppError('Unsupported agent.', { statusCode: 400, code: 'UNSUPPORTED_PROVIDER' });
    const bot = { id: randomUUID(), name: profile.name, provider: agent, sessionId: null };
    mkdirSync(root(), { recursive: true, mode: 0o700 });
    if (!lstatSync(root()).isDirectory()) unavailable();
    const home = path.join(root(), bot.id);
    mkdirSync(home, { mode: 0o700 });
    try {
      const files = {
        'SOUL.md': profile.role,
        'MEMORY.md': profile.memory,
        'AGENTS.md': 'Read SOUL.md for your role and MEMORY.md for long-term notes before starting work. Only change these files at the user’s request. Never store credentials.\n',
        'CLAUDE.md': '@AGENTS.md\n@SOUL.md\n@MEMORY.md\n',
      };
      for (const [file, content] of Object.entries(files)) writeProfile(home, file, content);
      const db = getConnection();
      return db.transaction(() => {
        db.prepare('INSERT INTO bots (id, user_id, name, provider) VALUES (?, ?, ?, ?)')
          .run(bot.id, userId, bot.name, agent);
        projectsDb.createProjectPath(home, bot.name);
        return newChat(bot, home);
      })();
    } catch (error) {
      rmSync(home, { recursive: true, force: true });
      throw error;
    }
  },

  update(userId: number, id: string, profile: Profile, revision: string): Bot {
    const bot = find(userId, id);
    const current = readProfile(bot);
    if (current.revision !== revision) {
      throw new AppError('Profile changed. Reopen settings before saving.', { statusCode: 409, code: 'BOT_CHANGED' });
    }
    const home = homeOf(bot);
    if (current.role !== profile.role) writeProfile(home, 'SOUL.md', profile.role);
    if (current.memory !== profile.memory) writeProfile(home, 'MEMORY.md', profile.memory);
    const db = getConnection();
    db.transaction(() => {
      db.prepare('UPDATE bots SET name = ? WHERE id = ?').run(profile.name, id);
      if (bot.name !== profile.name) projectsDb.updateCustomProjectName(home, profile.name);
    })();
    return { ...bot, name: profile.name };
  },

  open(userId: number, id: string, fresh: boolean) {
    return getConnection().transaction(() => {
      const bot = find(userId, id);
      const home = homeOf(bot);
      const session = bot.sessionId && sessionsDb.getSessionById(bot.sessionId);
      if (!fresh && session && !session.isArchived && session.project_path === home && session.provider === bot.provider) {
        return bot;
      }
      projectsDb.createProjectPath(home, bot.name);
      return newChat(bot, home);
    })();
  },

  remove(userId: number, id: string) {
    find(userId, id);
    // The home is also a regular CloudCLI project. Keep its files and history intact.
    getConnection().prepare('DELETE FROM bots WHERE user_id = ? AND id = ?').run(userId, id);
  },
};
