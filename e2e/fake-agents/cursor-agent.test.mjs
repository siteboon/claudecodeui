// Checks the fake Cursor CLI by starting it the way CloudCLI's Cursor provider
// does, and by reading its store with the query CloudCLI reads it with. When a
// journey fails and these still pass, the problem is in the app.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

import { cursorConversations, unscriptedReply } from './conversations.mjs';

const fakeCursor = fileURLToPath(new URL('./cursor-agent.mjs', import.meta.url));
// realpath: the fake names a chat's folder after the directory it runs in.
const scratchDirectory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fake-cursor-test-')));
const homeDirectory = path.join(scratchDirectory, 'home');
const projectDirectory = path.join(scratchDirectory, 'project');
const logFile = path.join(scratchDirectory, 'fake-cursor.log');
fs.mkdirSync(homeDirectory);
fs.mkdirSync(projectDirectory);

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

const environment = { PATH: process.env.PATH, HOME: homeDirectory, FAKE_CURSOR_LOG: logFile };
const withTimeout = { timeout: 20_000 };

/** How many turns the fake has recorded as stopped, in the log the journeys read. */
function turnsStopped() {
  if (!fs.existsSync(logFile)) {
    return 0;
  }
  return fs.readFileSync(logFile, 'utf8').split('\n').filter((line) => line && 'stopped' in JSON.parse(line)).length;
}

/**
 * Runs one turn with the arguments CloudCLI passes, in the project folder, and
 * collects the lines it prints. `stopAfterReplyLines` ends the process early,
 * as the Stop button does.
 */
function runTurn(prompt, { resume, stopAfterReplyLines } = {}) {
  const turnArguments = [
    ...(resume ? [`--resume=${resume}`] : []),
    '-p', prompt,
    '--model', 'auto',
    '--output-format', 'stream-json',
  ];
  const child = spawn(fakeCursor, turnArguments, { cwd: projectDirectory, env: environment, stdio: ['pipe', 'pipe', 'pipe'] });
  endings.push(() => child.kill());
  // CloudCLI closes the input at once.
  child.stdin.end();

  const seen = { lines: [], sessionId: null, replyText: '', result: null, stderr: '', exitCode: null, signal: null };
  let unfinishedLine = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    const lines = (unfinishedLine + chunk).split('\n');
    unfinishedLine = lines.pop();
    for (const line of lines.map((text) => JSON.parse(text))) {
      seen.lines.push(line);
      if (line.type === 'system' && line.subtype === 'init') {
        seen.sessionId = line.session_id;
      } else if (line.type === 'assistant') {
        // The one field CloudCLI reads a reply from.
        seen.replyText += line.message.content[0].text;
        if (seen.lines.filter((seenLine) => seenLine.type === 'assistant').length === stopAfterReplyLines) {
          child.kill('SIGTERM');
        }
      } else if (line.type === 'result') {
        seen.result = line;
      }
    }
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    seen.stderr += chunk;
  });

  return new Promise((resolve) => {
    child.on('close', (exitCode, signal) => resolve({ ...seen, exitCode, signal }));
  });
}

/** The messages of a chat, read from where and how CloudCLI reads them. */
function readStore(sessionId) {
  const projectFolder = createHash('md5').update(projectDirectory).digest('hex');
  const storeFile = path.join(homeDirectory, '.cursor', 'chats', projectFolder, sessionId, 'store.db');
  const store = new Database(storeFile, { readonly: true, fileMustExist: true });
  try {
    return store.prepare('SELECT rowid, id, data FROM blobs').all().map((blob) => {
      // CloudCLI skips a blob that is not bytes beginning with "{".
      assert.ok(Buffer.isBuffer(blob.data) && blob.data[0] === 0x7b, 'a message is stored as a blob of JSON');
      const message = JSON.parse(blob.data.toString('utf8'));
      return `${message.role}: ${message.content[0].text}`;
    });
  } finally {
    store.close();
  }
}

const asked = (prompt) => `user: <user_query>\n${prompt}\n</user_query>`;

test('it prints a version CloudCLI can read', () => {
  const run = spawnSync(fakeCursor, ['--version'], { encoding: 'utf8', env: environment });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /\d+\.\d+\.\d+/);
});

test('it reports who is signed in, without waiting for its input to close', withTimeout, async () => {
  // CloudCLI leaves the input of `cursor-agent status` open.
  const child = spawn(fakeCursor, ['status'], { env: environment, stdio: ['pipe', 'pipe', 'pipe'] });
  endings.push(() => child.kill());
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    output += chunk;
  });
  const exitCode = await new Promise((resolve) => child.on('close', resolve));

  assert.equal(exitCode, 0);
  assert.match(output, /Logged in as fake-cursor@example\.com/);
});

test('a scripted prompt gets its reply and is saved to the chat\'s store', withTimeout, async () => {
  const { greeting } = cursorConversations;
  const seen = await runTurn(greeting.prompt);

  assert.equal(seen.exitCode, 0);
  // Anything on stderr is shown in the chat as an error.
  assert.equal(seen.stderr, '');
  assert.equal(seen.lines[0].type, 'system');
  assert.match(seen.sessionId, /^[0-9a-f-]{36}$/);
  assert.equal(seen.replyText, greeting.reply);
  assert.equal(seen.result.subtype, 'success');
  assert.equal(seen.lines.at(-1), seen.result);
  assert.deepEqual(readStore(seen.sessionId), [asked(greeting.prompt), `assistant: ${greeting.reply}`]);
});

test('a resumed session carries on in the same store', withTimeout, async () => {
  const { greeting, followUp } = cursorConversations;
  const first = await runTurn(greeting.prompt);
  const second = await runTurn(followUp.prompt, { resume: first.sessionId });

  assert.equal(second.exitCode, 0);
  assert.equal(second.stderr, '');
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.replyText, followUp.reply);
  assert.deepEqual(readStore(first.sessionId), [
    asked(greeting.prompt),
    `assistant: ${greeting.reply}`,
    asked(followUp.prompt),
    `assistant: ${followUp.reply}`,
  ]);
});

test('a session that does not exist cannot be resumed', withTimeout, async () => {
  const seen = await runTurn(cursorConversations.greeting.prompt, { resume: '00000000-0000-4000-8000-000000000000' });

  assert.equal(seen.exitCode, 1);
  assert.match(seen.stderr, /No chat found/);
  assert.equal(seen.result, null);
});

test('a prompt nobody scripted still gets an answer', withTimeout, async () => {
  const seen = await runTurn('What is the weather like?');

  assert.equal(seen.replyText, unscriptedReply('What is the weather like?', 'Cursor'));
});

test('a slow reply arrives in pieces, and stopping it keeps what was sent', withTimeout, async () => {
  const { longAnswer } = cursorConversations;
  const stoppedBefore = turnsStopped();
  const seen = await runTurn(longAnswer.prompt, { stopAfterReplyLines: 2 });

  assert.equal(seen.result, null);
  assert.equal(seen.stderr, '');
  assert.equal(seen.replyText.trim(), 'Part 1 of what the fake Cursor explains. Part 2 of what the fake Cursor explains.');
  assert.deepEqual(readStore(seen.sessionId), [asked(longAnswer.prompt), `assistant: ${seen.replyText.trim()}`]);
  // The turns before this one ran to their end, and none of them was recorded as stopped.
  assert.equal(stoppedBefore, 0);
  assert.equal(turnsStopped(), 1);
});

test('the pieces of a slow reply add up to the reply', withTimeout, async () => {
  // CloudCLI joins the pieces as they are.
  const reply = cursorConversations.longAnswer.reply;
  assert.equal(reply.match(/[^.]+\.\s*/g).join(''), reply);
});

test('a command it does not imitate fails with a message that says so', () => {
  const run = spawnSync(fakeCursor, ['login'], { encoding: 'utf8', env: environment });

  assert.equal(run.status, 2);
  assert.match(run.stderr, /does not imitate `cursor-agent login`/);
});
