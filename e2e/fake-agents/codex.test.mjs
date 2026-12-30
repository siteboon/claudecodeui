// Checks the fake Codex through @openai/codex-sdk, the way CloudCLI's Codex
// provider runs it. When a journey fails and these still pass, the problem is
// in the app; when these fail, typically after an SDK upgrade, the fake needs
// to catch up with the real CLI.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Codex } from '@openai/codex-sdk';

import { codexConversations, unscriptedReply } from './conversations.mjs';

const fakeCodex = fileURLToPath(new URL('./codex.mjs', import.meta.url));
const scratchDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-test-'));
const homeDirectory = path.join(scratchDirectory, 'home');
const projectDirectory = path.join(scratchDirectory, 'project');
const logFile = path.join(scratchDirectory, 'fake-codex.log');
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

const environment = { PATH: process.env.PATH, HOME: homeDirectory, FAKE_CODEX_LOG: logFile };
const codex = new Codex({ codexPathOverride: fakeCodex, env: environment });
// The options CloudCLI's chat starts a thread with.
const threadOptions = {
  workingDirectory: projectDirectory,
  skipGitRepoCheck: true,
  sandboxMode: 'workspace-write',
  approvalPolicy: 'on-request',
  model: 'fake-codex-1',
};
const withTimeout = { timeout: 20_000 };

/** How many turns the fake has recorded as stopped, in the log the journeys read. */
function turnsStopped() {
  if (!fs.existsSync(logFile)) {
    return 0;
  }
  return fs.readFileSync(logFile, 'utf8').split('\n').filter((line) => line && 'stopped' in JSON.parse(line)).length;
}

/** Sends one prompt and collects what comes back. `stopAfterMessages` ends the turn early, as the Stop button does. */
async function runTurn(prompt, { threadId, stopAfterMessages, options = {} } = {}) {
  const thread = threadId
    ? codex.resumeThread(threadId, { ...threadOptions, ...options })
    : codex.startThread({ ...threadOptions, ...options });
  const stop = new AbortController();
  endings.push(() => stop.abort());
  const seen = { types: [], threadId: null, messages: [], usage: null, error: null };
  try {
    const { events } = await thread.runStreamed(prompt, { signal: stop.signal });
    for await (const event of events) {
      seen.types.push(event.type);
      if (event.type === 'thread.started') {
        seen.threadId = event.thread_id;
      } else if (event.type === 'item.completed' && event.item.type === 'agent_message') {
        seen.messages.push(event.item);
        if (seen.messages.length === stopAfterMessages) {
          stop.abort();
        }
      } else if (event.type === 'turn.completed') {
        seen.usage = event.usage;
      }
    }
  } catch (error) {
    seen.error = error;
  } finally {
    await thread.close();
  }
  return seen;
}

/** The session file of a thread, where CloudCLI's session list looks for it. */
function readSessionFile(threadId) {
  const sessionsDirectory = path.join(homeDirectory, '.codex', 'sessions');
  const fileName = fs.readdirSync(sessionsDirectory, { recursive: true }).find((entry) => entry.endsWith(`-${threadId}.jsonl`));
  assert.ok(fileName, `a session file for thread ${threadId}`);
  assert.match(fileName, /^\d{4}\/\d{2}\/\d{2}\/rollout-/);
  return fs
    .readFileSync(path.join(sessionsDirectory, fileName), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

const userMessagesIn = (rows) => rows.filter((row) => row.payload.type === 'user_message').map((row) => row.payload.message);
const repliesIn = (rows) => rows.filter((row) => row.type === 'response_item').map((row) => row.payload.content[0].text);

test('it reports a version that CloudCLI prefers to the Codex it bundles', () => {
  const run = spawnSync(fakeCodex, ['--version'], { encoding: 'utf8', env: environment });
  assert.equal(run.status, 0, run.stderr);
  const [, fakeVersion] = run.stdout.match(/^codex-cli (\d+\.\d+\.\d+)\n$/) ?? [];
  assert.ok(fakeVersion, `a version in "${run.stdout}"`);

  // CloudCLI runs an older Codex from the PATH only when it has none of its own.
  const bundledVersion = createRequire(import.meta.url)('@openai/codex/package.json').version;
  const [fakeMajor] = fakeVersion.split('.').map(Number);
  const [bundledMajor] = bundledVersion.split('.').map(Number);
  assert.ok(fakeMajor > bundledMajor, `${fakeVersion} is newer than the bundled ${bundledVersion}`);
});

test('it lists a model for the model picker', () => {
  const run = spawnSync(fakeCodex, ['debug', 'models'], { encoding: 'utf8', env: environment });
  assert.equal(run.status, 0, run.stderr);
  const [model] = JSON.parse(run.stdout).models;
  assert.equal(model.slug, 'fake-codex-1');
  assert.equal(model.visibility, 'list');
});

test('a scripted prompt gets its reply and is saved to a session file', withTimeout, async () => {
  const { greeting } = codexConversations;
  const seen = await runTurn(greeting.prompt);

  assert.equal(seen.error, null);
  assert.deepEqual(seen.types, ['thread.started', 'turn.started', 'item.completed', 'turn.completed']);
  assert.deepEqual(seen.messages.map((message) => message.text), [greeting.reply]);
  assert.ok(seen.usage.output_tokens > 0);

  const rows = readSessionFile(seen.threadId);
  // CloudCLI takes the session's id and its project from the first row.
  assert.equal(rows[0].type, 'session_meta');
  assert.equal(rows[0].payload.id, seen.threadId);
  assert.equal(rows[0].payload.cwd, projectDirectory);
  assert.deepEqual(userMessagesIn(rows), [greeting.prompt]);
  assert.deepEqual(repliesIn(rows), [greeting.reply]);
  assert.ok(rows.every((row) => !Number.isNaN(Date.parse(row.timestamp))), 'every row has a timestamp');
});

test('a resumed thread carries on in the same session file', withTimeout, async () => {
  const { greeting, followUp } = codexConversations;
  const first = await runTurn(greeting.prompt);
  const second = await runTurn(followUp.prompt, { threadId: first.threadId });

  assert.equal(second.error, null);
  assert.deepEqual(second.messages.map((message) => message.text), [followUp.reply]);
  const rows = readSessionFile(first.threadId);
  assert.equal(rows.filter((row) => row.type === 'session_meta').length, 1);
  assert.deepEqual(userMessagesIn(rows), [greeting.prompt, followUp.prompt]);
  assert.deepEqual(repliesIn(rows), [greeting.reply, followUp.reply]);
});

test('a thread that does not exist cannot be resumed', withTimeout, async () => {
  const seen = await runTurn(codexConversations.greeting.prompt, { threadId: '00000000-0000-4000-8000-000000000000' });

  assert.match(seen.error?.message ?? '', /thread\/read: Unknown thread/);
});

test('a prompt nobody scripted still gets an answer', withTimeout, async () => {
  const seen = await runTurn('What is the weather like?');

  assert.deepEqual(seen.messages.map((message) => message.text), [unscriptedReply('What is the weather like?', 'Codex')]);
});

test('a reasoning effort chosen in the composer is accepted', withTimeout, async () => {
  const { greeting } = codexConversations;
  const seen = await runTurn(greeting.prompt, { options: { modelReasoningEffort: 'high' } });

  assert.equal(seen.error, null);
  assert.deepEqual(seen.messages.map((message) => message.text), [greeting.reply]);
});

test('a slow reply arrives in several messages, and stopping it keeps what was sent', withTimeout, async () => {
  const { longAnswer } = codexConversations;
  const stoppedBefore = turnsStopped();
  const seen = await runTurn(longAnswer.prompt, { stopAfterMessages: 2 });

  // The SDK ends the process, and reports that as an error of the turn.
  assert.ok(seen.error, 'the turn ended early');
  assert.equal(seen.usage, null);
  assert.deepEqual(
    seen.messages.map((message) => message.text),
    ['Part 1 of what the fake Codex explains.', 'Part 2 of what the fake Codex explains.'],
  );
  const rows = readSessionFile(seen.threadId);
  assert.deepEqual(userMessagesIn(rows), [longAnswer.prompt]);
  assert.deepEqual(repliesIn(rows), seen.messages.map((message) => message.text));
  // The turns before this one ran to their end, and none of them was recorded as stopped.
  assert.equal(stoppedBefore, 0);
  assert.equal(turnsStopped(), 1);
});

test('a command it does not imitate fails with a message that says so', () => {
  const run = spawnSync(fakeCodex, ['login'], { encoding: 'utf8', env: environment });

  assert.equal(run.status, 2);
  assert.match(run.stderr, /does not imitate `codex login`/);
});

test('the SDK sends a steering message into the same active turn and saves it once', withTimeout, async () => {
  const thread = codex.startThread(threadOptions);
  const correction = 'steered correction';
  const userItems = [];
  let activeTurn;
  let acknowledgement;
  try {
    const { events } = await thread.runStreamed(codexConversations.steering.prompt, {
      preserveInputOrder: true,
      onTurnStarted: (turn) => { activeTurn = turn; },
      onNotification: (notification) => {
        if (notification.method !== 'item/completed' || notification.params.item.type !== 'userMessage') return;
        userItems.push(notification.params);
        if (userItems.length === 1) acknowledgement = activeTurn.steer(correction);
      },
    });
    for await (const event of events) { /* drain the stream */ }
    assert.ok(acknowledgement);
    await acknowledgement;
    assert.equal(userItems.length, 2);
    assert.equal(userItems[0].turnId, userItems[1].turnId);
    assert.equal(userItems[1].turnId, activeTurn.turnId);
    assert.deepEqual(userMessagesIn(readSessionFile(thread.id)), [codexConversations.steering.prompt, correction]);
    await assert.rejects(activeTurn.steer('too late'));
  } finally {
    await thread.close();
  }
});
