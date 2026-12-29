// Checks the fake Claude through the Claude Agent SDK, the way CloudCLI's
// Claude provider runs it, and in a terminal, the way the Shell tab runs it.
// When a journey fails and these still pass, the problem is in the app; when
// these fail, typically after an SDK upgrade, the fake needs to catch up with
// the real CLI.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { query } from '@anthropic-ai/claude-agent-sdk';
import pty from 'node-pty';

import { conversations, unscriptedReply } from './conversations.mjs';

const fakeClaude = fileURLToPath(new URL('./claude.mjs', import.meta.url));
// realpath: the fake names its transcript folder after the directory it runs in.
const scratchDirectory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fake-claude-test-')));
const configDirectory = path.join(scratchDirectory, 'claude-config');
const projectDirectory = path.join(scratchDirectory, 'project');
const logFile = path.join(scratchDirectory, 'fake-claude.log');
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

/** The options every query starts from. Aborting ends the fake's process, see `endings`. */
function sdkOptions() {
  const abortController = new AbortController();
  endings.push(() => abortController.abort());
  return {
    pathToClaudeCodeExecutable: fakeClaude,
    cwd: projectDirectory,
    env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: configDirectory, FAKE_CLAUDE_LOG: logFile },
    abortController,
  };
}
const withTimeout = { timeout: 20_000 };

/** How many turns the fake has recorded as stopped, in the log the journeys read. */
function turnsStopped() {
  if (!fs.existsSync(logFile)) {
    return 0;
  }
  return fs.readFileSync(logFile, 'utf8').split('\n').filter((line) => line && 'stopped' in JSON.parse(line)).length;
}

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
async function runTurn(prompt, { resume, stopAfterWords, canUseTool, onQuery } = {}) {
  const { input, close } = openInput([
    { type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null },
  ]);
  const turn = query({
    prompt: input,
    options: {
      ...sdkOptions(),
      includePartialMessages: true,
      extraArgs: { 'replay-user-messages': null },
      ...(resume ? { resume } : {}),
      ...(canUseTool ? { canUseTool } : {}),
    },
  });

  const seen = { first: null, replayed: null, streamedText: '', assistant: null, toolUse: null, toolResult: null, result: null };
  onQuery?.(turn);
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
    } else if (message.type === 'user' && Array.isArray(message.message.content)) {
      seen.toolResult = message.message.content.find((block) => block.type === 'tool_result') ?? seen.toolResult;
    } else if (message.type === 'assistant' && message.message.content[0]?.type === 'tool_use') {
      seen.toolUse = message.message.content[0];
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
    options: { ...sdkOptions(), persistSession: false, settingSources: [], strictMcpConfig: true },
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
  const stoppedBefore = turnsStopped();

  const turn = await runTurn(prompt, { stopAfterWords: 3 });

  assert.equal(turn.result.subtype, 'error_during_execution');
  assert.equal(turn.result.terminal_reason, 'interrupted');
  assert.equal(turn.assistant, null);
  assert.ok(reply.startsWith(turn.streamedText));
  assert.ok(turn.streamedText.length < reply.length);
  // The turns before this one ran to their end, and none of them was recorded as stopped.
  assert.equal(stoppedBefore, 0);
  assert.equal(turnsStopped(), 1);
});

test('a tool call asks for permission first, and runs the tool when it is allowed', withTimeout, async () => {
  const { prompt, tool, reply } = conversations.createFile;
  const file = path.join(projectDirectory, tool.input.file_path);
  fs.rmSync(file, { force: true });
  const asked = [];

  const turn = await runTurn(prompt, {
    canUseTool: async (toolName, input) => {
      asked.push({ toolName, input, fileExistedWhenAsked: fs.existsSync(file) });
      return { behavior: 'allow', updatedInput: input };
    },
  });

  assert.deepEqual(asked, [
    { toolName: 'Write', input: { file_path: file, content: tool.input.content }, fileExistedWhenAsked: false },
  ]);
  assert.equal(fs.readFileSync(file, 'utf8'), tool.input.content);
  assert.equal(turn.toolResult.tool_use_id, turn.toolUse.id);
  assert.notEqual(turn.toolResult.is_error, true);
  assert.equal(turn.result.result, reply);
});

test('a tool call that is denied does not run the tool and says so', withTimeout, async () => {
  const { prompt, tool, replyWhenDenied } = conversations.createFile;
  const file = path.join(projectDirectory, tool.input.file_path);
  fs.rmSync(file, { force: true });

  const turn = await runTurn(prompt, {
    canUseTool: async () => ({ behavior: 'deny', message: 'Not now' }),
  });

  assert.equal(fs.existsSync(file), false);
  assert.equal(turn.toolResult.is_error, true);
  assert.equal(turn.toolResult.content, 'Not now');
  assert.equal(turn.result.result, replyWhenDenied);
});

test('a turn that is waiting for permission can be stopped', withTimeout, async () => {
  let stop;
  const turnPromise = runTurn(conversations.createFile.prompt, {
    // Never answers: the stop arrives while the question is open.
    canUseTool: (_toolName, _input, { signal }) =>
      new Promise((resolve) => {
        stop();
        signal.addEventListener('abort', () => resolve({ behavior: 'deny', message: 'stopped' }));
      }),
    onQuery: (query) => {
      stop = () => query.interrupt();
    },
  });

  const turn = await turnPromise;

  assert.equal(turn.result.terminal_reason, 'interrupted');
});

/**
 * Starts the fake without the SDK in between, to send it lines at the very same moment.
 * The SDK could do that too, but only by chance. `next(matches)` resolves with the next
 * line the fake wrote that `matches`.
 */
function talkWithoutTheSdk() {
  const child = spawn(
    process.execPath,
    [fakeClaude, '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages'],
    {
      cwd: projectDirectory,
      env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: configDirectory, FAKE_CLAUDE_LOG: logFile },
      stdio: ['pipe', 'pipe', 'inherit'],
    },
  );
  endings.push(() => child.kill());

  const written = [];
  const waiting = [];
  let unfinished = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (text) => {
    const lines = (unfinished + text).split('\n');
    unfinished = lines.pop();
    written.push(...lines.filter(Boolean).map((line) => JSON.parse(line)));
    for (const check of [...waiting]) {
      check();
    }
  });

  return {
    /** One write, so that the fake reads all of these lines in one go. */
    sendAtOnce: (...lines) => child.stdin.write(lines.map((line) => `${JSON.stringify(line)}\n`).join('')),
    next: (matches) =>
      new Promise((resolve) => {
        const check = () => {
          const at = written.findIndex(matches);
          if (at !== -1) {
            waiting.splice(waiting.indexOf(check), 1);
            resolve(written.splice(0, at + 1).at(-1));
          }
        };
        waiting.push(check);
        check();
      }),
    end: () => child.stdin.end(),
  };
}

const userLine = (prompt) => ({ type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null });
const stopLine = { type: 'control_request', request_id: 'stop-1', request: { subtype: 'interrupt' } };

test('a stop that arrives right behind its prompt still stops the turn', withTimeout, async () => {
  const fake = talkWithoutTheSdk();

  fake.sendAtOnce(userLine(conversations.greeting.prompt), stopLine);
  const result = await fake.next((line) => line.type === 'result');
  fake.end();

  assert.equal(result.terminal_reason, 'interrupted');
});

test('a stop that arrives right behind the permission for a tool still stops the turn, and the tool does not run', withTimeout, async () => {
  const fileFromTheTool = path.join(projectDirectory, conversations.createFile.tool.input.file_path);
  fs.rmSync(fileFromTheTool, { force: true });
  const fake = talkWithoutTheSdk();

  fake.sendAtOnce(userLine(conversations.createFile.prompt));
  const question = await fake.next((line) => line.type === 'control_request' && line.request.subtype === 'can_use_tool');
  fake.sendAtOnce(
    {
      type: 'control_response',
      response: { subtype: 'success', request_id: question.request_id, response: { behavior: 'allow', updatedInput: question.request.input } },
    },
    stopLine,
  );
  const result = await fake.next((line) => line.type === 'result');
  fake.end();

  assert.equal(result.terminal_reason, 'interrupted');
  assert.equal(fs.existsSync(fileFromTheTool), false);
});

test('a prompt sent while a reply is being written is answered after it, not mixed into it', withTimeout, async () => {
  const { input, close } = openInput([
    { type: 'user', message: { role: 'user', content: conversations.greeting.prompt }, parent_tool_use_id: null },
    { type: 'user', message: { role: 'user', content: 'And one more thing' }, parent_tool_use_id: null },
  ]);
  const turns = query({ prompt: input, options: { ...sdkOptions(), includePartialMessages: true } });

  const results = [];
  let streamedSoFar = '';
  for await (const message of turns) {
    if (message.type === 'stream_event' && message.event.type === 'content_block_delta') {
      streamedSoFar += message.event.delta.text;
    } else if (message.type === 'result') {
      results.push({ result: message.result, streamed: streamedSoFar });
      streamedSoFar = '';
      if (results.length === 2) {
        break;
      }
    }
  }
  close();

  assert.deepEqual(results, [
    { result: conversations.greeting.reply, streamed: conversations.greeting.reply },
    { result: unscriptedReply('And one more thing'), streamed: unscriptedReply('And one more thing') },
  ]);
});

/**
 * Starts the fake in a terminal with the command line the Shell tab uses.
 * `screen` is everything it has printed; `exited` resolves with its exit code.
 */
function openTerminal(launchArguments = []) {
  const terminal = pty.spawn(process.execPath, [fakeClaude, ...launchArguments], {
    name: 'xterm-256color',
    cols: 120,
    rows: 30,
    cwd: projectDirectory,
    env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: configDirectory },
  });
  const state = { screen: '', hasExited: false };
  terminal.onData((printed) => {
    state.screen += printed;
  });
  const exited = new Promise((resolve) => {
    terminal.onExit(({ exitCode }) => {
      state.hasExited = true;
      resolve(exitCode);
    });
  });
  // A terminal that has exited cannot be ended again: its process id may be another's by now.
  endings.push(() => {
    if (!state.hasExited) {
      terminal.kill();
    }
  });

  return {
    exited,
    type: (text) => terminal.write(text),
    /** Waits until the given text has been printed. */
    async shows(text) {
      const giveUpAt = Date.now() + 10_000;
      while (!state.screen.includes(text)) {
        assert.ok(Date.now() < giveUpAt, `The terminal never showed "${text}". It shows:\n${state.screen}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
  };
}

test('in a terminal it resumes the session it is given, and keeps what is typed there in the transcript', withTimeout, async () => {
  const fromTheChat = await runTurn(conversations.greeting.prompt);
  const sessionId = fromTheChat.result.session_id;
  const { prompt, reply } = conversations.followUp;

  const terminal = openTerminal(['--resume', sessionId]);
  await terminal.shows(`Resumed the conversation that began with "${conversations.greeting.prompt}".`);
  terminal.type(`${prompt}\r`);
  await terminal.shows(reply);
  // Ctrl+D
  terminal.type('\u0004');

  assert.equal(await terminal.exited, 0);
  const transcript = readTranscript(sessionId);
  assert.deepEqual(
    transcript.map((entry) => entry.type),
    ['user', 'assistant', 'user', 'assistant'],
  );
  assert.equal(transcript[2].message.content, prompt);
  assert.equal(transcript[2].parentUuid, transcript[1].uuid);
  assert.equal(transcript[3].message.content[0].text, reply);
});

test('in a terminal it refuses a session it has no transcript of, the way the Claude CLI does', withTimeout, async () => {
  // The Shell tab relies on it: its command is `claude --resume <id> || claude`.
  const terminal = openTerminal(['--resume', '00000000-0000-4000-8000-000000000000']);

  await terminal.shows('No conversation found with session ID: 00000000-0000-4000-8000-000000000000');
  assert.equal(await terminal.exited, 1);
});

test('in a terminal without a session it starts a new conversation', withTimeout, async () => {
  const terminal = openTerminal();

  await terminal.shows(`New conversation in ${path.basename(projectDirectory)}.`);
  terminal.type('\u0004');
  assert.equal(await terminal.exited, 0);
});
