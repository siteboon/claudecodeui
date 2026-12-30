#!/usr/bin/env node
// A fake Cursor CLI (`cursor-agent`) for CloudCLI's end-to-end tests.
//
// CloudCLI runs Cursor by name (server/modules/providers/list/cursor): for
// every turn it starts `cursor-agent -p <prompt> --output-format stream-json`
// in the project folder and reads JSON lines from its stdout. There is no
// setting for another path, so the tests put this file first on the PATH
// under that name (e2e/support/start-app.ts).
//
// It covers what CloudCLI relies on the CLI for:
//
//   - `cursor-agent --version`, which tells CloudCLI that Cursor is installed
//   - `cursor-agent status`, which tells it who is signed in
//   - a chat turn: the session id, the reply, then the result
//   - the chat's store under ~/.cursor/chats, a SQLite file the chat history
//     is read from, continued when a session is resumed with `--resume=<id>`
//   - stopping a turn, for which CloudCLI ends the process
//
// Replies come from conversations.mjs. Anything else the CLI does (tools,
// `cursor-agent` in a terminal, `login`, `update`) is not imitated yet and
// ends with an error that says so: add it here when a journey needs it.
//
// Whatever is written to stderr, CloudCLI shows in the chat as an error, so
// nothing is, apart from errors.
//
// Set FAKE_CURSOR_LOG to a file to record each launch and each turn that was
// stopped, one JSON object per line.

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The package CloudCLI reads the store with.
import Database from 'better-sqlite3';

import { cursorConversations, findConversation, unscriptedReply } from './conversations.mjs';

const CLI_VERSION = '2026.01.01-fake';
const ACCOUNT_EMAIL = 'fake-cursor@example.com';
// Slow enough that the browser shows the turn in progress, fast enough to keep a test short.
const DELAY_BETWEEN_WORDS_MS = 25;

const TURN_FLAGS_WITH_VALUE = new Set(['-p', '--model', '--output-format']);
const TURN_FLAGS_WITHOUT_VALUE = new Set(['-f', '--trust']);

const commandLine = process.argv.slice(2);
logForTests({ launch: commandLine, cwd: process.cwd() });

if (commandLine[0] === '--version') {
  process.stdout.write(`${CLI_VERSION}\n`);
} else if (commandLine[0] === 'status') {
  // CloudCLI looks for "Logged in as <email>". It leaves stdin open, so this does not wait for it.
  process.stdout.write(`\n ✓ Logged in as ${ACCOUNT_EMAIL}\n`);
} else if (commandLine.includes('-p')) {
  await runTurn(readTurnLaunch(commandLine));
} else {
  notImitated(`cursor-agent ${commandLine.join(' ')}`.trim());
}

// ---------------------------------------------------------------------------
// Launch
// ---------------------------------------------------------------------------

/** Reads the flags of a turn, as CloudCLI writes them. */
function readTurnLaunch(turnArguments) {
  const launch = { prompt: '', model: 'auto', resumedSessionId: null };
  for (let index = 0; index < turnArguments.length; index += 1) {
    const argument = turnArguments[index];
    if (argument.startsWith('--resume=')) {
      launch.resumedSessionId = argument.slice('--resume='.length);
    } else if (TURN_FLAGS_WITH_VALUE.has(argument)) {
      const value = turnArguments[index + 1];
      if (argument === '-p') {
        launch.prompt = value;
      } else if (argument === '--model') {
        launch.model = value;
      } else if (value !== 'stream-json') {
        notImitated(`cursor-agent --output-format ${value}`);
      }
      index += 1;
    } else if (!TURN_FLAGS_WITHOUT_VALUE.has(argument)) {
      notImitated(`cursor-agent ${argument}`);
    }
  }
  return launch;
}

/** Ends with an error CloudCLI shows, so that a new way of starting Cursor is noticed and not guessed at. */
function notImitated(what) {
  process.stderr.write(`The fake Cursor does not imitate \`${what}\`. See e2e/fake-agents/cursor-agent.mjs.\n`);
  process.exit(2);
}

function logForTests(entry) {
  if (process.env.FAKE_CURSOR_LOG) {
    fs.appendFileSync(process.env.FAKE_CURSOR_LOG, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
  }
}

// ---------------------------------------------------------------------------
// A turn
// ---------------------------------------------------------------------------

async function runTurn(launch) {
  const sessionId = launch.resumedSessionId ?? randomUUID();
  const storeFile = storeFileOf(sessionId);
  if (launch.resumedSessionId && !fs.existsSync(storeFile)) {
    process.stderr.write(`No chat found with ID ${sessionId}\n`);
    process.exit(1);
  }
  // Cursor wraps what the user typed. CloudCLI takes the wrapper off again.
  saveMessage(storeFile, 'user', `<user_query>\n${launch.prompt}\n</user_query>`);

  send({ type: 'system', subtype: 'init', apiKeySource: 'login', cwd: process.cwd(), session_id: sessionId, model: launch.model, permissionMode: 'default' });
  send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: launch.prompt }] }, session_id: sessionId });

  const conversation = findConversation(launch.prompt, cursorConversations);
  const reply = conversation?.reply ?? unscriptedReply(launch.prompt, 'Cursor');
  const delayBetweenWordsMs = conversation?.delayBetweenWordsMs ?? DELAY_BETWEEN_WORDS_MS;
  // CloudCLI joins the pieces it is sent. A slow reply arrives sentence by
  // sentence, so that there is time to stop it.
  const pieces = conversation?.delayBetweenWordsMs ? reply.match(/[^.]+\.\s*/g) : [reply];

  let sent = '';
  let turnOver = false;
  // Stop: CloudCLI ends the process. What the chat has shown is kept for a reload.
  process.on('SIGTERM', () => {
    if (!turnOver) {
      logForTests({ stopped: 'SIGTERM' });
      if (sent) {
        saveMessage(storeFile, 'assistant', sent.trim());
      }
    }
    process.exit(143);
  });

  for (const piece of pieces) {
    await pause(delayBetweenWordsMs * piece.trim().split(/\s+/).length);
    sent += piece;
    send({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: piece }] }, session_id: sessionId });
  }

  // Saved before the result: CloudCLI reads the history again as soon as the turn ends.
  turnOver = true;
  saveMessage(storeFile, 'assistant', reply);
  send({ type: 'result', subtype: 'success', is_error: false, result: reply, session_id: sessionId });
}

/** One JSON line on stdout. A line that is not JSON would be shown as part of the reply. */
function send(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function pause(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

// ---------------------------------------------------------------------------
// The chat's store
// ---------------------------------------------------------------------------

/** Where Cursor keeps a chat: a folder named after the MD5 of the project's path, then one per chat. */
function storeFileOf(sessionId) {
  const projectFolder = createHash('md5').update(process.cwd()).digest('hex');
  return path.join(os.homedir(), '.cursor', 'chats', projectFolder, sessionId, 'store.db');
}

/**
 * Adds one message to a chat. Cursor stores a message as a blob of JSON, and
 * CloudCLI shows the blobs in the order they were added.
 */
function saveMessage(storeFile, role, text) {
  fs.mkdirSync(path.dirname(storeFile), { recursive: true });
  const store = new Database(storeFile);
  try {
    store.exec('CREATE TABLE IF NOT EXISTS blobs (id TEXT PRIMARY KEY, data BLOB)');
    store.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)');
    // Cursor names a blob after its content. A random name keeps a prompt that is sent twice apart.
    store
      .prepare('INSERT INTO blobs (id, data) VALUES (?, ?)')
      .run(randomBytes(32).toString('hex'), Buffer.from(JSON.stringify({ role, content: [{ type: 'text', text }] })));
  } finally {
    store.close();
  }
}
