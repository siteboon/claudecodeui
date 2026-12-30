#!/usr/bin/env node
// A fake Codex CLI for CloudCLI's end-to-end tests.
//
// CloudCLI runs Codex through @openai/codex-sdk
// (server/modules/providers/list/codex). For every turn the SDK starts
// `codex exec --experimental-json`, writes the prompt to its stdin and reads
// JSON lines from its stdout. CloudCLI uses the first `codex` on the PATH when
// its version is at least that of the one it bundles, so the tests put this
// file there under that name (e2e/support/start-app.ts) and it reports a
// version no release has.
//
// It covers what CloudCLI relies on the CLI for:
//
//   - `codex --version`, which tells CloudCLI that Codex is installed
//   - `codex debug models`, the list behind the model picker
//   - a chat turn: the reply as one or more messages, then the token usage.
//     Codex does not send a reply piece by piece, so a slow reply is several
//     messages with a pause between them.
//   - the session file under ~/.codex/sessions, which the sidebar and the chat
//     history are read from, continued when a thread is resumed
//   - stopping a turn, for which CloudCLI ends the process
//
// Replies come from conversations.mjs. Anything else the CLI does (tools,
// `codex` in a terminal, `codex app-server`, `login`, `update`) is not
// imitated yet and ends with an error that says so: add it here when a
// journey needs it.
//
// Set FAKE_CODEX_LOG to a file to record each launch, each prompt and each
// turn that was stopped, one JSON object per line.

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { codexConversations, findConversation, unscriptedReply } from './conversations.mjs';

// CloudCLI prefers the Codex it bundles to an older one on the PATH.
const CLI_VERSION = '999.0.0';
const MODEL_ID = 'fake-codex-1';
// Slow enough that the browser shows the turn in progress, fast enough to keep a test short.
const DELAY_BETWEEN_WORDS_MS = 25;
const SESSIONS_DIRECTORY = path.join(os.homedir(), '.codex', 'sessions');

/** What `codex debug models` prints. CloudCLI lists the models whose visibility is "list". */
const MODEL_CATALOG = {
  models: [
    {
      slug: MODEL_ID,
      display_name: 'Fake Codex',
      description: 'Fake Codex for end-to-end tests',
      visibility: 'list',
      priority: 1,
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
      default_reasoning_level: 'medium',
    },
  ],
};

/** The flags of `codex exec` that are followed by a value. `--config` and `--image` may repeat. */
const EXEC_FLAGS_WITH_VALUE = new Set(['--model', '--sandbox', '--cd', '--config', '--effort', '--image', '--thread-source']);
const EXEC_FLAGS_WITHOUT_VALUE = new Set(['--experimental-json', '--skip-git-repo-check']);

const commandLine = process.argv.slice(2);
logForTests({ launch: commandLine, cwd: process.cwd() });

if (commandLine[0] === '--version') {
  process.stdout.write(`codex-cli ${CLI_VERSION}\n`);
} else if (commandLine[0] === 'debug' && commandLine[1] === 'models') {
  process.stdout.write(`${JSON.stringify(MODEL_CATALOG)}\n`);
} else if (commandLine[0] === 'exec' && commandLine[1] === '--help') {
  // The SDK reads this to find out how to pass the reasoning effort.
  process.stdout.write('Usage: codex exec [OPTIONS] [PROMPT]\n\nOptions:\n      --effort <EFFORT>\n');
} else if (commandLine[0] === 'exec') {
  await runTurn(readExecLaunch(commandLine.slice(1)));
} else {
  notImitated(`codex ${commandLine.join(' ')}`.trim());
}

// ---------------------------------------------------------------------------
// Launch
// ---------------------------------------------------------------------------

/**
 * Reads what follows `codex exec`, as the SDK writes it:
 * flags, then `resume` and `-- <thread id>` when a thread is carried on.
 */
function readExecLaunch(execArguments) {
  const launch = { workingDirectory: process.cwd(), threadId: null };
  for (let index = 0; index < execArguments.length; index += 1) {
    const argument = execArguments[index];
    if (argument === '--') {
      launch.threadId = execArguments[index + 1] ?? null;
      break;
    }
    if (argument === 'resume' || EXEC_FLAGS_WITHOUT_VALUE.has(argument)) {
      continue;
    }
    if (EXEC_FLAGS_WITH_VALUE.has(argument)) {
      if (argument === '--cd') {
        launch.workingDirectory = execArguments[index + 1];
      }
      index += 1;
      continue;
    }
    notImitated(`codex exec ${argument}`);
  }
  return launch;
}

/** Ends with an error CloudCLI shows, so that a new way of starting Codex is noticed and not guessed at. */
function notImitated(what) {
  process.stderr.write(`The fake Codex does not imitate \`${what}\`. See e2e/fake-agents/codex.mjs.\n`);
  process.exit(2);
}

function logForTests(entry) {
  if (process.env.FAKE_CODEX_LOG) {
    fs.appendFileSync(process.env.FAKE_CODEX_LOG, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
  }
}

// ---------------------------------------------------------------------------
// A turn
// ---------------------------------------------------------------------------

async function runTurn(launch) {
  const prompt = await readAll(process.stdin);
  logForTests({ prompt, threadId: launch.threadId });

  const threadId = launch.threadId ?? randomUUID();
  const sessionFile = launch.threadId ? findSessionFile(threadId) : newSessionFile(threadId);
  if (!sessionFile) {
    process.stderr.write(`No saved session found with ID ${threadId}\n`);
    process.exit(1);
  }

  const userMessage = sessionRow('event_msg', { type: 'user_message', message: prompt });
  if (launch.threadId) {
    fs.appendFileSync(sessionFile, userMessage);
  } else {
    // In one write: CloudCLI may read the file the moment it exists, and takes the
    // session's id and project from its first row.
    const sessionMeta = sessionRow('session_meta', { id: threadId, cwd: launch.workingDirectory, cli_version: CLI_VERSION });
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    fs.writeFileSync(sessionFile, sessionMeta + userMessage);
  }

  // Stop: CloudCLI ends the process. What was sent so far is already in the session file.
  let turnOver = false;
  process.on('SIGTERM', () => {
    if (!turnOver) {
      logForTests({ stopped: 'SIGTERM' });
    }
    process.exit(143);
  });

  send({ type: 'thread.started', thread_id: threadId });
  send({ type: 'turn.started' });

  const conversation = findConversation(prompt, codexConversations);
  const reply = conversation?.reply ?? unscriptedReply(prompt, 'Codex');
  const delayBetweenWordsMs = conversation?.delayBetweenWordsMs ?? DELAY_BETWEEN_WORDS_MS;
  // A slow reply arrives sentence by sentence, so that there is time to stop it.
  const messages = conversation?.delayBetweenWordsMs ? reply.match(/[^.]+\.\s*/g).map((sentence) => sentence.trim()) : [reply];

  for (const [index, text] of messages.entries()) {
    await pause(delayBetweenWordsMs * text.split(/\s+/).length);
    // Saved before it is sent: what the chat has shown must also be there after a reload.
    fs.appendFileSync(
      sessionFile,
      sessionRow('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }),
    );
    // Codex numbers the items of a turn from zero in every process.
    send({ type: 'item.completed', item: { id: `item_${index}`, type: 'agent_message', text } });
  }

  turnOver = true;
  const inputTokens = prompt.split(/\s+/).length;
  const outputTokens = reply.split(/\s+/).length;
  send({
    type: 'turn.completed',
    usage: {
      input_tokens: inputTokens,
      cached_input_tokens: 0,
      cache_write_input_tokens: 0,
      output_tokens: outputTokens,
      reasoning_output_tokens: 0,
    },
  });
}

/** One JSON line on stdout. The SDK reads nothing else there. */
function send(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function readAll(stream) {
  return new Promise((resolve, reject) => {
    let text = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      text += chunk;
    });
    stream.on('end', () => resolve(text));
    stream.on('error', reject);
  });
}

function pause(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

// ---------------------------------------------------------------------------
// The session file
// ---------------------------------------------------------------------------

/** One row of a session file. CloudCLI puts the rows of a conversation in the order of their timestamps. */
function sessionRow(type, payload) {
  return `${JSON.stringify({ timestamp: new Date().toISOString(), type, payload })}\n`;
}

/** Where Codex keeps a new session: a folder per day, the thread id at the end of the file name. */
function newSessionFile(threadId) {
  const now = new Date().toISOString();
  const [year, month, day] = now.slice(0, 10).split('-');
  const startedAt = now.slice(0, 19).replaceAll(':', '-');
  return path.join(SESSIONS_DIRECTORY, year, month, day, `rollout-${startedAt}-${threadId}.jsonl`);
}

/** The file of an earlier thread, whatever day it was started on. null when there is none. */
function findSessionFile(threadId) {
  if (!fs.existsSync(SESSIONS_DIRECTORY)) {
    return null;
  }
  const fileName = fs
    .readdirSync(SESSIONS_DIRECTORY, { recursive: true })
    .find((entry) => entry.endsWith(`-${threadId}.jsonl`));
  return fileName ? path.join(SESSIONS_DIRECTORY, fileName) : null;
}
