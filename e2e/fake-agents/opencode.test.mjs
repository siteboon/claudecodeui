// Checks the fake OpenCode through @opencode-ai/sdk, the way CloudCLI's
// OpenCode provider runs it: a server of its own for every turn, found on the
// PATH, with a password. Its database is read with the queries CloudCLI reads
// it with. When a journey fails and these still pass, the problem is in the
// app; when these fail, typically after an SDK upgrade, the fake needs to
// catch up with the real CLI.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createOpencodeClient, createOpencodeServer } from '@opencode-ai/sdk/v2';
import Database from 'better-sqlite3';

import { openCodeConversations, unscriptedReply } from './conversations.mjs';

const fakeOpenCode = fileURLToPath(new URL('./opencode.mjs', import.meta.url));
const scratchDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-opencode-test-'));
const homeDirectory = path.join(scratchDirectory, 'home');
const projectDirectory = path.join(scratchDirectory, 'project');
const commandsDirectory = path.join(scratchDirectory, 'bin');
const logFile = path.join(scratchDirectory, 'fake-opencode.log');
for (const directory of [homeDirectory, projectDirectory, commandsDirectory]) {
  fs.mkdirSync(directory);
}
// The SDK starts whatever `opencode` comes first on the PATH, with this process's environment.
fs.writeFileSync(path.join(commandsDirectory, 'opencode'), `#!/bin/sh\nexec "${process.execPath}" "${fakeOpenCode}" "$@"\n`, { mode: 0o755 });
process.env.PATH = [commandsDirectory, process.env.PATH].join(path.delimiter);
process.env.HOME = homeDirectory;
process.env.OPENCODE_SERVER_USERNAME = 'opencode';
process.env.OPENCODE_SERVER_PASSWORD = 'a-password-for-this-test';
process.env.FAKE_OPENCODE_LOG = logFile;

// A test that runs out of time is abandoned where it waits: what follows the wait never
// runs, and a process the test started would keep `npm run test:e2e` from ending. So
// whatever a test starts is also listed here, to be ended when the tests of this file
// are over. Ending something that has ended already does nothing.
const endings = [];

after(() => {
  for (const end of endings) {
    end();
  }
  fs.rmSync(scratchDirectory, { recursive: true, force: true });
});

const withTimeout = { timeout: 30_000 };
const model = { providerID: 'fake', modelID: 'fake-opencode-1' };

/** How many turns the fake has recorded as stopped, in the log the journeys read. */
function turnsStopped() {
  if (!fs.existsSync(logFile)) {
    return 0;
  }
  return fs.readFileSync(logFile, 'utf8').split('\n').filter((line) => line && 'stopped' in JSON.parse(line)).length;
}

function freePort() {
  return new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/** Starts a server as CloudCLI does and returns a client that sends its password and the project folder. */
async function startServer({ password = process.env.OPENCODE_SERVER_PASSWORD } = {}) {
  const server = await createOpencodeServer({ hostname: '127.0.0.1', port: await freePort(), timeout: 10_000 });
  endings.push(() => server.close());
  const client = createOpencodeClient({
    baseUrl: server.url,
    directory: projectDirectory,
    headers: { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` },
    throwOnError: true,
  });
  return { server, client };
}

/**
 * Runs one turn in the order CloudCLI does: health check, event stream,
 * session, prompt, then events until the session is idle again.
 * `stopAfterParts` stops the turn early, as the Stop button does.
 */
async function runTurn(prompt, { sessionId, stopAfterParts } = {}) {
  const { server, client } = await startServer();
  const seen = { health: null, firstEvent: null, sessionId: sessionId ?? null, userMessageIds: [], texts: [], types: [], errors: [] };
  const streamEnd = new AbortController();
  endings.push(() => streamEnd.abort());
  try {
    seen.health = (await client.global.health()).data;
    const { stream } = await client.event.subscribe({}, { signal: streamEnd.signal, sseMaxRetryAttempts: 1 });
    const events = stream[Symbol.asyncIterator]();
    seen.firstEvent = (await events.next()).value.type;

    seen.sessionId ??= (await client.session.create({})).data.id;
    await client.session.promptAsync({ sessionID: seen.sessionId, model, parts: [{ type: 'text', text: prompt }] });

    let busy = false;
    for (;;) {
      const { value: event, done } = await events.next();
      if (done) {
        break;
      }
      seen.types.push(event.type);
      const properties = event.properties;
      if (event.type === 'message.updated' && properties.info.role === 'user') {
        seen.userMessageIds.push(properties.info.id);
      } else if (event.type === 'message.part.updated') {
        const part = properties.part;
        // What CloudCLI shows as a reply: a finished text part that is not the user's.
        if (part.type === 'text' && part.time?.end && !seen.userMessageIds.includes(part.messageID)) {
          seen.texts.push(part.text);
          if (seen.texts.length === stopAfterParts) {
            await client.session.abort({ sessionID: seen.sessionId });
          }
        }
      } else if (event.type === 'session.error') {
        seen.errors.push(properties.error.name);
      } else if (event.type === 'session.status' && properties.status.type === 'busy') {
        busy = true;
      } else if (event.type === 'session.status' && properties.status.type === 'idle' && busy) {
        break;
      }
    }
  } finally {
    streamEnd.abort();
    server.close();
  }
  return seen;
}

function openDatabase() {
  return new Database(path.join(homeDirectory, '.local', 'share', 'opencode', 'opencode.db'), { readonly: true, fileMustExist: true });
}

/** The sessions CloudCLI lists in the sidebar: not archived, not a subagent's, newest first. */
function listSessions() {
  const database = openDatabase();
  try {
    return database
      .prepare(
        `SELECT s.id AS id, s.directory AS directory, s.title AS title, p.worktree AS worktree
         FROM session s LEFT JOIN project p ON p.id = s.project_id
         WHERE s.time_archived IS NULL AND s.parent_id IS NULL
         ORDER BY COALESCE(s.time_updated, s.time_created, 0) DESC, s.id DESC`,
      )
      .all();
  } finally {
    database.close();
  }
}

/** The conversation of a session, in the order CloudCLI shows it: "role: text" for every text part. */
function readHistory(sessionId) {
  const database = openDatabase();
  try {
    return database
      .prepare(
        `SELECT m.data AS message_data, p.data AS part_data
         FROM message m JOIN part p ON p.message_id = m.id
         WHERE m.session_id = ?
         ORDER BY COALESCE(m.time_created, 0), m.id, COALESCE(p.time_created, 0), p.id`,
      )
      .all(sessionId)
      .map((row) => ({ role: JSON.parse(row.message_data).role, part: JSON.parse(row.part_data) }))
      .filter((row) => row.part.type === 'text')
      .map((row) => `${row.role}: ${row.part.text}`);
  } finally {
    database.close();
  }
}

test('it prints a version CloudCLI can read', () => {
  const run = spawnSync(fakeOpenCode, ['--version'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^\d+\.\d+\.\d+\n$/);
});

test('it lists a model of the provider the tests sign in to', () => {
  const run = spawnSync(fakeOpenCode, ['models'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, 'fake/fake-opencode-1\n');
});

test('a scripted prompt gets its reply and is saved to the database', withTimeout, async () => {
  const { greeting } = openCodeConversations;
  const seen = await runTurn(greeting.prompt);

  assert.equal(seen.health.healthy, true);
  assert.match(seen.health.version, /^\d+\.\d+\.\d+$/);
  assert.equal(seen.firstEvent, 'server.connected');
  assert.deepEqual(seen.texts, [greeting.reply]);
  assert.deepEqual(seen.errors, []);
  // CloudCLI ends a turn at the first idle after a busy.
  assert.ok(seen.types.indexOf('session.status') < seen.types.lastIndexOf('session.status'));

  const [session] = listSessions().filter((listed) => listed.id === seen.sessionId);
  // The folder exactly as it was sent: CloudCLI files the session under it.
  assert.equal(session.directory, projectDirectory);
  assert.equal(session.title, greeting.prompt);
  assert.deepEqual(readHistory(seen.sessionId), [`user: ${greeting.prompt}`, `assistant: ${greeting.reply}`]);
});

test('a later turn, on a new server, carries the session on', withTimeout, async () => {
  const { greeting, followUp } = openCodeConversations;
  const first = await runTurn(greeting.prompt);
  const second = await runTurn(followUp.prompt, { sessionId: first.sessionId });

  assert.deepEqual(second.texts, [followUp.reply]);
  assert.deepEqual(readHistory(first.sessionId), [
    `user: ${greeting.prompt}`,
    `assistant: ${greeting.reply}`,
    `user: ${followUp.prompt}`,
    `assistant: ${followUp.reply}`,
  ]);
  assert.equal(listSessions().filter((listed) => listed.id === first.sessionId).length, 1);
});

test('a prompt for a session that does not exist is refused', withTimeout, async () => {
  const { server, client } = await startServer();
  try {
    await assert.rejects(
      client.session.promptAsync({ sessionID: 'ses_missing', model, parts: [{ type: 'text', text: 'Hello' }] }),
      /Session not found: ses_missing/,
    );
  } finally {
    server.close();
  }
});

test('a request without the server\'s password is refused', withTimeout, async () => {
  const { server, client } = await startServer({ password: 'not-the-password' });
  try {
    await assert.rejects(client.global.health(), /Unauthorized/);
  } finally {
    server.close();
  }
});

test('a prompt nobody scripted still gets an answer', withTimeout, async () => {
  const seen = await runTurn('What is the weather like?');

  assert.deepEqual(seen.texts, [unscriptedReply('What is the weather like?', 'OpenCode')]);
});

test('a slow reply arrives in several parts, and stopping it keeps what was sent', withTimeout, async () => {
  const { longAnswer } = openCodeConversations;
  const stoppedBefore = turnsStopped();
  const seen = await runTurn(longAnswer.prompt, { stopAfterParts: 2 });

  assert.deepEqual(seen.texts, ['Part 1 of what the fake OpenCode explains.', 'Part 2 of what the fake OpenCode explains.']);
  // The error OpenCode reports for a stopped turn, which CloudCLI does not show.
  assert.deepEqual(seen.errors, ['MessageAbortedError']);
  assert.deepEqual(readHistory(seen.sessionId), [`user: ${longAnswer.prompt}`, ...seen.texts.map((text) => `assistant: ${text}`)]);
  // The turns before this one ran to their end, and none of them was recorded as stopped.
  assert.equal(stoppedBefore, 0);
  assert.equal(turnsStopped(), 1);
});

test('a command it does not imitate fails with a message that says so', () => {
  const run = spawnSync(fakeOpenCode, ['upgrade'], { encoding: 'utf8' });

  assert.equal(run.status, 2);
  assert.match(run.stderr, /does not imitate `opencode upgrade`/);
});
