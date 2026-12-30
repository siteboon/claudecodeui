import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { closeConnection, initializeDatabase } from '@/modules/database/index.js';
import { cursorRuntime } from '@/modules/providers/list/cursor/cursor-runtime.provider.js';
import { CursorSessionsProvider } from '@/modules/providers/list/cursor/cursor-sessions.provider.js';
import type { NormalizedMessage, ProviderRuntimeContext } from '@/shared/index.js';

/**
 * Cursor stores no time with a message, and the chat places and matches messages
 * by time. These run the real Cursor runtime against a fake `cursor-agent` that
 * keeps its chat where Cursor does, and compare the history with what was sent live.
 */

const CHAT = 'cursor-chat-1';

/** Saves the prompt, says two things with a tool call between them, and saves each as it goes. */
const FAKE_CLI = `
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Database = require(${JSON.stringify(createRequire(import.meta.url).resolve('better-sqlite3'))});
const args = process.argv.slice(2);
const prompt = args[args.indexOf('-p') + 1];
const folder = path.join(process.env.FAKE_HOME, '.cursor', 'chats', createHash('md5').update(process.cwd()).digest('hex'), '${CHAT}');
fs.mkdirSync(folder, { recursive: true });
const store = new Database(path.join(folder, 'store.db'));
store.exec('CREATE TABLE IF NOT EXISTS blobs (id TEXT PRIMARY KEY, data BLOB)');
const save = (role, text) => store.prepare('INSERT INTO blobs (id, data) VALUES (?, ?)')
  .run(randomBytes(32).toString('hex'), Buffer.from(JSON.stringify({ role, content: [{ type: 'text', text }] })));
const send = (event) => fs.writeSync(1, JSON.stringify({ ...event, session_id: '${CHAT}' }) + '\\n');
const say = (text) => {
  send({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
  save('assistant', text);
};
save('user', '<user_query>\\n' + prompt + '\\n</user_query>');
send({ type: 'system', subtype: 'init' });
say('Looking for ' + prompt);
send({ type: 'tool_call', subtype: 'started' });
say('Found ' + prompt);
send({ type: 'result', subtype: 'success' });
`;

type LiveTurn = { sentAt: number; replies: Map<string, number> };

const findEnvKey = (name: string) =>
  Object.keys(process.env).find((key) => key.toLowerCase() === name.toLowerCase()) || name;

async function withCursor(
  run: (context: {
    chatFolder: string;
    sendPrompt(prompt: string): Promise<LiveTurn>;
    readHistory(): Promise<NormalizedMessage[]>;
  }) => Promise<void>,
): Promise<void> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cursor-message-times-')));
  const projectPath = path.join(root, 'project');
  await mkdir(projectPath);

  await writeFile(path.join(root, 'cursor-agent.cjs'), FAKE_CLI, 'utf8');
  if (process.platform === 'win32') {
    await writeFile(path.join(root, 'cursor-agent.cmd'), '@echo off\r\nnode "%~dp0cursor-agent.cjs" %*\r\n', 'utf8');
  } else {
    await writeFile(path.join(root, 'cursor-agent'), '#!/bin/sh\nexec node "$(dirname "$0")/cursor-agent.cjs" "$@"\n', 'utf8');
    await chmod(path.join(root, 'cursor-agent'), 0o755);
  }

  const pathKey = findEnvKey('PATH');
  const environment: Record<string, string> = {
    DATABASE_PATH: path.join(root, 'auth.db'),
    [pathKey]: `${root}${path.delimiter}${process.env[pathKey] || ''}`,
    FAKE_HOME: root,
  };
  const previous = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  const previousHomedir = os.homedir;
  closeConnection();
  Object.assign(process.env, environment);
  (os as { homedir: () => string }).homedir = () => root;
  await initializeDatabase();

  const sessions = new CursorSessionsProvider();
  const chatFolder = path.join(root, '.cursor', 'chats', createHash('md5').update(projectPath).digest('hex'), CHAT);
  try {
    await run({
      chatFolder,
      sendPrompt: async (prompt) => {
        const turn: LiveTurn = { sentAt: Date.now(), replies: new Map() };
        const chatId = existsSync(chatFolder) ? CHAT : null;
        const runtimeContext: ProviderRuntimeContext = {
          resolveProviderSessionId: () => chatId,
          resolveResumeModel: async () => undefined,
          getProviderModels: async () => ({ OPTIONS: [], DEFAULT: '' }),
          normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
          isProviderInstalled: async () => true,
        };
        await cursorRuntime.run(prompt, { sessionId: 'app-session', cwd: projectPath }, {
          userId: null,
          send: (message: unknown) => {
            const { kind, content } = message as NormalizedMessage;
            if (kind === 'stream_delta') turn.replies.set(String(content), Date.now());
          },
          setSessionId: () => undefined,
        }, runtimeContext);
        return turn;
      },
      readHistory: async () =>
        (await sessions.fetchHistory('app-session', { projectPath, providerSessionId: CHAT })).messages,
    });
  } finally {
    closeConnection();
    (os as { homedir: () => string }).homedir = previousHomedir;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

const contents = (messages: NormalizedMessage[]) => messages.map((message) => message.content);
const times = (messages: NormalizedMessage[]) => messages.map((message) => Date.parse(message.timestamp));

function assertSavedWithinTurn(saved: NormalizedMessage[], live: LiveTurn): void {
  const [prompt, ...replies] = saved;
  const [promptTime, ...replyTimes] = times(saved);
  assert.ok(promptTime >= live.sentAt, `"${prompt.content}" is timed before it was sent`);
  replies.forEach((reply, index) => {
    const shownAt = live.replies.get(String(reply.content));
    assert.ok(shownAt, `"${reply.content}" was sent live`);
    assert.ok(replyTimes[index] <= shownAt, `"${reply.content}" is timed after it was shown`);
  });
}

test('cursor history: every turn is timed from its own start, and keeps its times', async () => {
  await withCursor(async ({ sendPrompt, readHistory }) => {
    const firstTurn = await sendPrompt('apples');
    const afterFirst = await readHistory();
    const secondTurn = await sendPrompt('pears');
    const afterSecond = await readHistory();

    assert.deepEqual(contents(afterSecond), [
      'apples', 'Looking for apples', 'Found apples',
      'pears', 'Looking for pears', 'Found pears',
    ]);
    assertSavedWithinTurn(afterSecond.slice(0, 3), firstTurn);
    assertSavedWithinTurn(afterSecond.slice(3), secondTurn);
    assert.deepEqual(times(afterSecond.slice(0, 3)), times(afterFirst), 'a later turn moves no earlier message');
    assert.deepEqual(times(await readHistory()), times(afterSecond), 'reading again changes no time');
    assert.equal(new Set(times(afterSecond)).size, 6, 'every message has a time of its own');
  });
});

test('cursor history: a turn that starts before the last one was read does not move it', async () => {
  await withCursor(async ({ sendPrompt, readHistory }) => {
    const firstTurn = await sendPrompt('apples');
    const secondTurn = await sendPrompt('pears');

    const history = await readHistory();
    assertSavedWithinTurn(history.slice(0, 3), firstTurn);
    assertSavedWithinTurn(history.slice(3), secondTurn);
  });
});

test('cursor history: what was typed in a terminal is timed from the creation of the chat', async () => {
  await withCursor(async ({ chatFolder, sendPrompt, readHistory }) => {
    await mkdir(chatFolder, { recursive: true });
    const store = new Database(path.join(chatFolder, 'store.db'));
    store.exec('CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB)');
    for (const [index, role] of ['user', 'assistant'].entries()) {
      store.prepare('INSERT INTO blobs (id, data) VALUES (?, ?)')
        .run(`0${index}`.repeat(32), Buffer.from(JSON.stringify({ role, content: `terminal ${index}` })));
    }
    store.close();

    const before = await readHistory();
    assert.deepEqual(contents(before), ['terminal 0', 'terminal 1']);
    assert.ok(times(before)[0] < times(before)[1]);
    assert.ok(times(before)[1] <= Date.now(), 'no message is timed in the future');

    const turn = await sendPrompt('pears');
    const after = await readHistory();
    assert.deepEqual(times(after.slice(0, 2)), times(before), 'a turn in CloudCLI moves none of them');
    assertSavedWithinTurn(after.slice(2), turn);
  });
});
