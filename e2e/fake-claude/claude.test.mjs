// Checks the fake Claude through the Claude Agent SDK, the way CloudCLI's
// Claude provider runs it. When a journey fails and these still pass, the
// problem is in the app; when these fail, typically after an SDK upgrade, the
// fake needs to catch up with the real CLI.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { query } from '@anthropic-ai/claude-agent-sdk';

import { conversations, unscriptedReply } from './conversations.mjs';

const fakeClaude = fileURLToPath(new URL('./claude.mjs', import.meta.url));
// realpath: the fake names its transcript folder after the directory it runs in.
const scratchDirectory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fake-claude-test-')));
const configDirectory = path.join(scratchDirectory, 'claude-config');
const projectDirectory = path.join(scratchDirectory, 'project');
fs.mkdirSync(projectDirectory);

after(() => fs.rmSync(scratchDirectory, { recursive: true, force: true }));

const sdkOptions = {
  pathToClaudeCodeExecutable: fakeClaude,
  cwd: projectDirectory,
  env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: configDirectory },
};
const withTimeout = { timeout: 20_000 };

/**
 * Input for the SDK that stays open after its messages, as CloudCLI's does:
 * the SDK ends the session as soon as its input ends.
 */
function openInput(messages = []) {
  let close;
  const closed = new Promise((resolve) => {
    close = resolve;
  });
  async function* input() {
    yield* messages;
    await closed;
  }
  return { input: input(), close };
}

/** Sends one prompt with the options CloudCLI's chat uses and collects what comes back. */
async function runTurn(prompt, { resume, stopAfterWords } = {}) {
  const { input, close } = openInput([
    { type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null },
  ]);
  const turn = query({
    prompt: input,
    options: {
      ...sdkOptions,
      includePartialMessages: true,
      extraArgs: { 'replay-user-messages': null },
      ...(resume ? { resume } : {}),
    },
  });

  const seen = { first: null, replayed: null, streamedText: '', assistant: null, result: null };
  let stopRequested = false;
  for await (const message of turn) {
    seen.first ??= message;
    if (message.type === 'stream_event' && message.event.type === 'content_block_delta') {
      seen.streamedText += message.event.delta.text;
      if (stopAfterWords && !stopRequested && seen.streamedText.trim().split(/\s+/).length >= stopAfterWords) {
        stopRequested = true;
        await turn.interrupt();
      }
    } else if (message.type === 'user' && message.isReplay) {
      seen.replayed = message;
    } else if (message.type === 'assistant') {
      seen.assistant = message;
    } else if (message.type === 'result') {
      seen.result = message;
      break;
    }
  }
  close();
  return seen;
}

/** The transcript of a session, where CloudCLI's session list expects it. */
function readTranscript(sessionId) {
  const projectFolder = projectDirectory.replace(/[^a-zA-Z0-9]/g, '-');
  const file = path.join(configDirectory, 'projects', projectFolder, `${sessionId}.jsonl`);
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

test('it can be run as a program and prints a version the way the Claude CLI does', () => {
  // The server finds out whether Claude is installed by running the file itself.
  const run = spawnSync(fakeClaude, ['--version'], { encoding: 'utf8' });

  assert.equal(run.error, undefined);
  assert.equal(run.status, 0);
  assert.match(run.stdout, /^\d+\.\d+\.\d+ \(Claude Code\)\n$/);
});

test('it lists its models when asked the way the model picker asks', withTimeout, async () => {
  const { input, close } = openInput();
  const lookup = query({
    prompt: input,
    options: { ...sdkOptions, persistSession: false, settingSources: [], strictMcpConfig: true },
  });

  const models = await lookup.supportedModels();
  close();
  lookup.close();

  assert.equal(models.length, 1);
  assert.equal(models[0].value, 'default');
  assert.equal(models[0].displayName, 'Default (recommended)');
  assert.equal(models[0].resolvedModel, 'claude-fake-1');
});

test('a scripted prompt gets its reply, first piece by piece and then whole', withTimeout, async () => {
  const { prompt, reply } = conversations.greeting;

  const turn = await runTurn(prompt);

  assert.equal(turn.first.type, 'system');
  assert.equal(turn.first.subtype, 'init');
  assert.equal(turn.replayed.message.content, prompt);
  assert.equal(turn.streamedText, reply);
  assert.deepEqual(turn.assistant.message.content, [{ type: 'text', text: reply }]);
  assert.equal(turn.result.subtype, 'success');
  assert.equal(turn.result.result, reply);
  assert.ok(turn.result.usage.output_tokens > 0);
  assert.equal(turn.result.modelUsage['claude-fake-1'].contextWindow, 200_000);
});

test('a conversation is saved as a transcript, and a resumed session continues it', withTimeout, async () => {
  const followUp = 'And one more thing';

  const firstTurn = await runTurn(conversations.greeting.prompt);
  const sessionId = firstTurn.first.session_id;
  const resumedTurn = await runTurn(followUp, { resume: sessionId });

  assert.equal(resumedTurn.first.session_id, sessionId);
  // A prompt without a script still gets an answer, so the fake is usable by hand.
  assert.equal(resumedTurn.result.result, unscriptedReply(followUp));

  const transcript = readTranscript(sessionId);
  assert.deepEqual(
    transcript.map((entry) => [entry.type, entry.sessionId, entry.cwd]),
    [
      ['user', sessionId, projectDirectory],
      ['assistant', sessionId, projectDirectory],
      ['user', sessionId, projectDirectory],
      ['assistant', sessionId, projectDirectory],
    ],
  );
  assert.equal(transcript[0].message.content, conversations.greeting.prompt);
  assert.equal(transcript[3].message.content[0].text, unscriptedReply(followUp));
  // Each entry points at the one before it, across the resume as well.
  assert.deepEqual(
    transcript.map((entry) => entry.parentUuid),
    [null, transcript[0].uuid, transcript[1].uuid, transcript[2].uuid],
  );
});

test('stopping a turn cuts the reply short and ends the turn as interrupted', withTimeout, async () => {
  const { prompt, reply } = conversations.greeting;

  const turn = await runTurn(prompt, { stopAfterWords: 3 });

  assert.equal(turn.result.subtype, 'error_during_execution');
  assert.equal(turn.result.terminal_reason, 'interrupted');
  assert.equal(turn.assistant, null);
  assert.ok(reply.startsWith(turn.streamedText));
  assert.ok(turn.streamedText.length < reply.length);
});
