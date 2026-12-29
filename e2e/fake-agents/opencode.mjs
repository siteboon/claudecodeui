#!/usr/bin/env node
// A fake OpenCode CLI for CloudCLI's end-to-end tests.
//
// CloudCLI does not run a turn with `opencode run`. For every turn it starts
// a server of its own, `opencode serve`, through @opencode-ai/sdk, sends the
// prompt to it over HTTP, reads what happens from its event stream, and ends
// the process when the turn is over (server/modules/providers/list/opencode).
// It finds `opencode` on the PATH and nowhere else, so the tests put this
// file there under that name (e2e/support/start-app.ts).
//
// It covers what CloudCLI relies on the CLI for:
//
//   - `opencode --version`, which tells CloudCLI that OpenCode is installed
//   - `opencode models`, the list behind the model picker
//   - `opencode serve`: the health check, the event stream, creating a
//     session, a prompt and its reply, and stopping a turn
//   - the database under ~/.local/share/opencode, which the sidebar and the
//     chat history are read from. Every turn is a new process, so it is also
//     where a session is carried on from.
//
// OpenCode does not send a reply piece by piece to CloudCLI: a part of a
// reply shows when it is complete. A slow reply is several parts with a pause
// between them.
//
// Replies come from conversations.mjs. Anything else the CLI does (tools,
// permission requests, questions, forks, `opencode` in a terminal, `auth`,
// `upgrade`) is not imitated yet and ends with an error that says so: add it
// here when a journey needs it.
//
// Set FAKE_OPENCODE_LOG to a file to record each launch, each request and each
// turn that was stopped, one JSON object per line.

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// The package CloudCLI reads the database with.
import Database from 'better-sqlite3';

import { findConversation, openCodeConversations, unscriptedReply } from './conversations.mjs';

// CloudCLI refuses an OpenCode older than the first one it supports.
const CLI_VERSION = '999.0.0';
// "<provider>/<model>". The tests sign in to the provider "fake" (see start-app.ts),
// and CloudCLI lists the models of the providers that are signed in.
const MODEL = { providerID: 'fake', id: 'fake-opencode-1' };
// Slow enough that the browser shows the turn in progress, fast enough to keep a test short.
const DELAY_BETWEEN_WORDS_MS = 25;
const DATABASE_FILE = path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');

/** The tables of OpenCode's database that CloudCLI reads, with the columns it reads and those SQLite requires. */
const TABLES = `
  CREATE TABLE IF NOT EXISTS project (
    id TEXT PRIMARY KEY,
    worktree TEXT NOT NULL,
    time_created INTEGER NOT NULL,
    time_updated INTEGER NOT NULL,
    sandboxes TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS session (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    parent_id TEXT,
    slug TEXT NOT NULL,
    directory TEXT NOT NULL,
    title TEXT NOT NULL,
    version TEXT NOT NULL,
    permission TEXT,
    time_created INTEGER NOT NULL,
    time_updated INTEGER NOT NULL,
    time_archived INTEGER,
    agent TEXT,
    model TEXT,
    tokens_input INTEGER NOT NULL DEFAULT 0,
    tokens_output INTEGER NOT NULL DEFAULT 0,
    tokens_reasoning INTEGER NOT NULL DEFAULT 0,
    tokens_cache_read INTEGER NOT NULL DEFAULT 0,
    tokens_cache_write INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS message (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    time_created INTEGER NOT NULL,
    time_updated INTEGER NOT NULL,
    data TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS part (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    time_created INTEGER NOT NULL,
    time_updated INTEGER NOT NULL,
    data TEXT NOT NULL
  );
`;

/** How many ids this process has made, so that two made in the same millisecond keep their order. */
let idsMade = 0;

const commandLine = process.argv.slice(2);
logForTests({ launch: commandLine, cwd: process.cwd() });

if (commandLine[0] === '--version') {
  process.stdout.write(`${CLI_VERSION}\n`);
} else if (commandLine.length === 1 && commandLine[0] === 'models') {
  process.stdout.write(`${MODEL.providerID}/${MODEL.id}\n`);
} else if (commandLine[0] === 'serve') {
  serve(readServeLaunch(commandLine.slice(1)));
} else {
  notImitated(`opencode ${commandLine.join(' ')}`.trim());
}

// ---------------------------------------------------------------------------
// Launch
// ---------------------------------------------------------------------------

/** Reads `--hostname=`, `--port=` and `--log-level=`, as the SDK writes them. */
function readServeLaunch(serveArguments) {
  const launch = { hostname: '127.0.0.1', port: 4096 };
  for (const argument of serveArguments) {
    const [name, value] = argument.split('=');
    if (name === '--hostname') {
      launch.hostname = value;
    } else if (name === '--port') {
      launch.port = Number(value);
    } else if (name !== '--log-level') {
      notImitated(`opencode serve ${argument}`);
    }
  }
  return launch;
}

/** Ends with an error, so that a new way of starting OpenCode is noticed and not guessed at. */
function notImitated(what) {
  process.stderr.write(`The fake OpenCode does not imitate \`${what}\`. See e2e/fake-agents/opencode.mjs.\n`);
  process.exit(2);
}

function logForTests(entry) {
  if (process.env.FAKE_OPENCODE_LOG) {
    fs.appendFileSync(process.env.FAKE_OPENCODE_LOG, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
  }
}

// ---------------------------------------------------------------------------
// The server
// ---------------------------------------------------------------------------

function serve({ hostname, port }) {
  const database = openDatabase();
  /** The open event streams. CloudCLI opens one, before it sends anything. */
  const eventStreams = new Set();
  /** The turn in progress, if any: `stop()` ends it early. */
  let activeTurn = null;

  const publish = (type, properties) => {
    for (const stream of eventStreams) {
      stream.write(`data: ${JSON.stringify({ type, properties })}\n\n`);
    }
  };

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, `http://${request.headers.host}`);
    const body = await readJsonBody(request);
    logForTests({ request: `${request.method} ${url.pathname}`, body });

    const answer = (status, value) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(value === undefined ? undefined : JSON.stringify(value));
    };
    const notFound = (message) => answer(404, { name: 'NotFoundError', data: { message } });

    if (!isAuthorized(request)) {
      answer(401, { name: 'UnauthorizedError', data: { message: 'Unauthorized' } });
      return;
    }

    const route = `${request.method} ${url.pathname}`;
    const [, sessionId, sessionAction] = url.pathname.match(/^\/session\/([^/]+)(?:\/([^/]+))?$/) ?? [];
    const session = sessionId ? readSession(database, sessionId) : null;

    if (route === 'GET /global/health') {
      answer(200, { healthy: true, version: CLI_VERSION });
    } else if (route === 'GET /event') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      eventStreams.add(response);
      request.on('close', () => eventStreams.delete(response));
      // The first event tells CloudCLI that nothing after it will be missed.
      response.write(`data: ${JSON.stringify({ type: 'server.connected', properties: {} })}\n\n`);
    } else if (route === 'POST /session') {
      // The project folder comes with every request: the server itself runs in CloudCLI's folder.
      const directory = decodeURIComponent(request.headers['x-opencode-directory'] ?? '') || process.cwd();
      answer(200, createSession(database, directory));
    } else if (sessionId && !session) {
      notFound(`Session not found: ${sessionId}`);
    } else if (request.method === 'GET' && session && !sessionAction) {
      answer(200, session);
    } else if (request.method === 'POST' && sessionAction === 'prompt_async') {
      // Answered at once. The turn is reported through the event stream.
      answer(204);
      activeTurn = startTurn({ database, publish, session, prompt: body?.parts?.[0]?.text ?? '' });
      activeTurn.finished.finally(() => {
        activeTurn = null;
      });
    } else if (request.method === 'POST' && sessionAction === 'abort') {
      activeTurn?.stop();
      answer(200, true);
    } else {
      notFound(`The fake OpenCode does not imitate ${route}. See e2e/fake-agents/opencode.mjs.`);
    }
  });

  server.listen(port, hostname, () => {
    // The line the SDK waits for.
    process.stdout.write(`opencode server listening on http://${hostname}:${port}\n`);
  });
}

/** CloudCLI gives every server a password of its own and sends it with every request. */
function isAuthorized(request) {
  const password = process.env.OPENCODE_SERVER_PASSWORD;
  if (!password) {
    return true;
  }
  const username = process.env.OPENCODE_SERVER_USERNAME ?? 'opencode';
  return request.headers.authorization === `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
}

/** The JSON a request carries, or null. The SDK sends some POST requests without a body. */
async function readJsonBody(request) {
  let text = '';
  for await (const chunk of request) {
    text += chunk;
  }
  return text ? JSON.parse(text) : null;
}

// ---------------------------------------------------------------------------
// A turn
// ---------------------------------------------------------------------------

/**
 * Runs one turn and reports it as events: the user's message, busy, each part
 * of the reply once it is complete, and idle, which is what ends the turn for
 * CloudCLI.
 */
function startTurn({ database, publish, session, prompt }) {
  let stopped = false;
  let wakeUp = () => {};
  const pause = (milliseconds) => new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    wakeUp = () => {
      clearTimeout(timer);
      resolve();
    };
  });

  const conversation = findConversation(prompt, openCodeConversations);
  const reply = conversation?.reply ?? unscriptedReply(prompt, 'OpenCode');
  const delayBetweenWordsMs = conversation?.delayBetweenWordsMs ?? DELAY_BETWEEN_WORDS_MS;
  // A slow reply arrives sentence by sentence, so that there is time to stop it.
  const texts = conversation?.delayBetweenWordsMs ? reply.match(/[^.]+\.\s*/g).map((sentence) => sentence.trim()) : [reply];

  const run = async () => {
    const sessionID = session.id;

    // Saved before it is announced, here and below: what the chat has shown
    // must also be there after a reload, and after a stop.
    const userMessage = saveMessage(database, sessionID, { role: 'user', model: { providerID: MODEL.providerID, modelID: MODEL.id } });
    // The text exactly as it was sent: CloudCLI matches it with the copy the chat already shows.
    const userPart = savePart(database, userMessage, { type: 'text', text: prompt });
    nameSessionAfter(database, sessionID, prompt);
    publish('message.updated', { sessionID, info: userMessage.info });
    publish('message.part.updated', { sessionID, part: userPart, time: Date.now() });
    publish('session.status', { sessionID, status: { type: 'busy' } });

    const assistantMessage = saveMessage(database, sessionID, { role: 'assistant', providerID: MODEL.providerID, modelID: MODEL.id });
    publish('message.updated', { sessionID, info: assistantMessage.info });

    for (const text of texts) {
      const startedAt = Date.now();
      await pause(delayBetweenWordsMs * text.split(/\s+/).length);
      if (stopped) {
        break;
      }
      const part = savePart(database, assistantMessage, { type: 'text', text, time: { start: startedAt, end: Date.now() } });
      publish('message.part.updated', { sessionID, part, time: Date.now() });
    }

    if (stopped) {
      // What OpenCode reports for a turn that was stopped. CloudCLI shows no error for it.
      publish('session.error', { sessionID, error: { name: 'MessageAbortedError', data: { message: 'Aborted' } } });
    } else {
      const finish = savePart(database, assistantMessage, { type: 'step-finish', reason: 'stop' });
      publish('message.part.updated', { sessionID, part: finish, time: Date.now() });
      countTokens(database, sessionID, prompt, reply);
    }
    publish('session.status', { sessionID, status: { type: 'idle' } });
  };

  return {
    finished: run(),
    stop() {
      logForTests({ stopped: 'abort' });
      stopped = true;
      wakeUp();
    },
  };
}

// ---------------------------------------------------------------------------
// The database
// ---------------------------------------------------------------------------

function openDatabase() {
  fs.mkdirSync(path.dirname(DATABASE_FILE), { recursive: true });
  // CloudCLI reads the file while a turn writes to it, and may start two servers at once.
  const database = new Database(DATABASE_FILE, { timeout: 5_000 });
  database.exec(TABLES);
  return database;
}

/**
 * An id as OpenCode writes them: a prefix, then characters that put a later
 * id after an earlier one. CloudCLI orders messages and parts by time, then by id.
 */
function newId(prefix) {
  idsMade += 1;
  const time = Date.now().toString(16).padStart(12, '0');
  const order = idsMade.toString(16).padStart(4, '0');
  return `${prefix}_${time}${order}${randomBytes(5).toString('hex')}`;
}

function createSession(database, directory) {
  const now = Date.now();
  const projectId = `prj_${Buffer.from(directory).toString('hex').slice(-24)}`;
  database
    .prepare('INSERT OR IGNORE INTO project (id, worktree, time_created, time_updated, sandboxes) VALUES (?, ?, ?, ?, ?)')
    .run(projectId, directory, now, now, '[]');

  const id = newId('ses');
  database
    .prepare(
      `INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated, model)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, projectId, id, directory, `New session - ${new Date(now).toISOString()}`, CLI_VERSION, now, now, JSON.stringify(MODEL));
  return readSession(database, id);
}

/** A session as the API returns it, or null. */
function readSession(database, id) {
  const row = database.prepare('SELECT id, project_id, directory, title, version, time_created, time_updated FROM session WHERE id = ?').get(id);
  return row
    ? {
      id: row.id,
      projectID: row.project_id,
      directory: row.directory,
      title: row.title,
      version: row.version,
      time: { created: row.time_created, updated: row.time_updated },
    }
    : null;
}

/** OpenCode names a session after its first prompt. */
function nameSessionAfter(database, sessionId, prompt) {
  const firstLine = prompt.split('\n').find((line) => line.trim())?.trim() ?? '';
  database
    .prepare("UPDATE session SET title = ?, time_updated = ? WHERE id = ? AND title LIKE 'New session - %'")
    .run(firstLine.slice(0, 80), Date.now(), sessionId);
}

/** Saves a message without its text, which is in its parts. Returns it as events carry it. */
function saveMessage(database, sessionId, data) {
  const id = newId('msg');
  const now = Date.now();
  const stored = { ...data, time: { created: now } };
  database
    .prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
    .run(id, sessionId, now, now, JSON.stringify(stored));
  return { info: { id, sessionID: sessionId, ...stored } };
}

/** Saves one part of a message. Returns it as events carry it, with the ids the database has in columns. */
function savePart(database, message, data) {
  const id = newId('prt');
  const now = Date.now();
  const { id: messageID, sessionID } = message.info;
  database
    .prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, messageID, sessionID, now, now, JSON.stringify(data));
  database.prepare('UPDATE session SET time_updated = ? WHERE id = ?').run(now, sessionID);
  return { id, sessionID, messageID, ...data };
}

/** Adds a finished turn to the session's totals, which CloudCLI shows as the context used. */
function countTokens(database, sessionId, prompt, reply) {
  database
    .prepare('UPDATE session SET tokens_input = tokens_input + ?, tokens_output = tokens_output + ? WHERE id = ?')
    .run(prompt.split(/\s+/).length, reply.split(/\s+/).length, sessionId);
}
