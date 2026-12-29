#!/usr/bin/env node
// A fake Claude Code CLI for CloudCLI's end-to-end tests.
//
// CloudCLI never talks to Anthropic itself. Its Claude provider
// (server/modules/providers/list/claude) hands the Claude Agent SDK the
// executable named by CLAUDE_CLI_PATH, and the SDK runs it and exchanges JSON
// lines with it over stdin and stdout. Point CLAUDE_CLI_PATH at this file and
// the whole app works with no Claude account, no network and the same output
// on every run.
//
// It covers what CloudCLI relies on the CLI for:
//
//   - `claude --version`, which Settings shows as the installed version
//   - the model list behind the model picker
//   - a chat turn: the reply streamed piece by piece, then the token usage
//   - the session transcript under ~/.claude/projects, which the sidebar and
//     the chat history are read from, continued when a session is resumed
//   - stopping a turn
//
// Replies come from conversations.mjs. Anything the CLI does that is not
// listed above (tool calls, permission prompts, slash commands) is not
// imitated yet: add it here when a journey needs it.
//
// Set FAKE_CLAUDE_LOG to a file to record each launch and each line received,
// one JSON object per line.

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { findConversation, unscriptedReply } from './conversations.mjs';

const CLI_VERSION = '2.1.0';
const MODEL_ID = 'claude-fake-1';
const CONTEXT_WINDOW_TOKENS = 200_000;
// Slow enough that the browser shows text arriving, fast enough to keep a test short.
const DELAY_BETWEEN_WORDS_MS = 25;

/** What the model picker lists, in the shape the SDK returns from `supportedModels()`. */
const LISTED_MODELS = [
  {
    value: 'default',
    resolvedModel: MODEL_ID,
    displayName: 'Default (recommended)',
    description: 'Fake Claude for end-to-end tests',
    supportedEffortLevels: ['low', 'medium', 'high'],
  },
];

const launch = readLaunch(process.argv.slice(2));
logForTests({ launch: process.argv.slice(2), cwd: process.cwd() });

if (launch.has('version') || process.argv.includes('-v')) {
  process.stdout.write(`${CLI_VERSION} (Claude Code)\n`);
  process.exit(0);
}

// One-shot commands such as `claude update`: nothing to do.
if (launch.get('input-format') !== 'stream-json') {
  process.exit(0);
}

const session = openSession();
let activeTurn = null;
let inputClosed = false;

readJsonLines(process.stdin, (line) => {
  logForTests({ received: line });
  if (line.type === 'user') {
    runTurn(line);
  } else if (line.type === 'control_request') {
    answerControlRequest(line);
  }
});

// The SDK closes stdin when it is finished with the process. A reply that is
// still being written is completed first, as the real CLI does.
process.stdin.on('end', () => {
  inputClosed = true;
  if (!activeTurn) {
    process.exit(0);
  }
});

// ---------------------------------------------------------------------------
// Launch flags
// ---------------------------------------------------------------------------

/**
 * Reads `--name value`, `--name=value` and bare `--name` into a map. The SDK
 * only ever passes flags in stream-json mode, so a word after a flag is its value.
 */
function readLaunch(argumentsList) {
  const flags = new Map();
  for (let index = 0; index < argumentsList.length; index += 1) {
    const argument = argumentsList[index];
    if (!argument.startsWith('--')) {
      continue;
    }
    const equalsAt = argument.indexOf('=');
    if (equalsAt !== -1) {
      flags.set(argument.slice(2, equalsAt), argument.slice(equalsAt + 1));
      continue;
    }
    const next = argumentsList[index + 1];
    if (next !== undefined && !next.startsWith('-')) {
      flags.set(argument.slice(2), next);
      index += 1;
    } else {
      flags.set(argument.slice(2), true);
    }
  }
  return flags;
}

function logForTests(entry) {
  if (process.env.FAKE_CLAUDE_LOG) {
    fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
  }
}

// ---------------------------------------------------------------------------
// The session and its transcript
// ---------------------------------------------------------------------------

/**
 * A new session, or the one named by `--resume`. Its transcript is the JSONL
 * file the real CLI would keep: <config dir>/projects/<working directory with
 * every character that is not a letter or digit turned into a dash>/<id>.jsonl.
 * CloudCLI lists sessions and loads history from these files.
 */
function openSession() {
  const resumedId = typeof launch.get('resume') === 'string' ? launch.get('resume') : null;
  const requestedId = typeof launch.get('session-id') === 'string' ? launch.get('session-id') : null;
  const id = resumedId ?? requestedId ?? randomUUID();

  const configDirectory = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const projectFolder = process.cwd().replace(/[^a-zA-Z0-9]/g, '-');
  const transcriptFile = path.join(configDirectory, 'projects', projectFolder, `${id}.jsonl`);
  // CloudCLI's model lookup passes this so that it leaves no session behind.
  const keepsTranscript = !launch.has('no-session-persistence');

  return {
    id,
    transcriptFile,
    keepsTranscript,
    // A resumed session carries on from its last entry.
    lastEntryId: resumedId ? lastTranscriptEntryId(transcriptFile) : null,
  };
}

function lastTranscriptEntryId(transcriptFile) {
  let lines;
  try {
    lines = fs.readFileSync(transcriptFile, 'utf8').trim().split('\n');
  } catch {
    return null;
  }
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const entryId = JSON.parse(lines[index]).uuid;
      if (typeof entryId === 'string') {
        return entryId;
      }
    } catch {
      // A half-written last line; the one before it decides.
    }
  }
  return null;
}

function saveToTranscript(type, entryId, message) {
  if (!session.keepsTranscript) {
    return;
  }
  fs.mkdirSync(path.dirname(session.transcriptFile), { recursive: true });
  fs.appendFileSync(
    session.transcriptFile,
    `${JSON.stringify({
      parentUuid: session.lastEntryId,
      isSidechain: false,
      userType: 'external',
      cwd: process.cwd(),
      sessionId: session.id,
      version: CLI_VERSION,
      gitBranch: '',
      type,
      message,
      uuid: entryId,
      timestamp: new Date().toISOString(),
    })}\n`,
  );
  session.lastEntryId = entryId;
}

// ---------------------------------------------------------------------------
// A chat turn
// ---------------------------------------------------------------------------

function write(line) {
  process.stdout.write(`${JSON.stringify({ ...line, session_id: session.id })}\n`);
}

/** The typed text of a user message, whether CloudCLI sent a string or content blocks. */
function textOf(message) {
  if (typeof message?.content === 'string') {
    return message.content;
  }
  if (!Array.isArray(message?.content)) {
    return '';
  }
  return message.content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/** Roughly four characters per token, which is all the token counter needs to move. */
function countTokens(text) {
  return Math.max(1, Math.ceil(text.length / 4));
}

function runTurn(userLine) {
  const startedAt = Date.now();
  const prompt = textOf(userLine.message);
  const reply = findConversation(prompt)?.reply ?? unscriptedReply(prompt);
  const usage = {
    input_tokens: countTokens(prompt),
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    output_tokens: countTokens(reply),
  };
  const assistantMessage = {
    id: `msg_fake_${randomUUID().replaceAll('-', '')}`,
    type: 'message',
    role: 'assistant',
    model: MODEL_ID,
    content: [{ type: 'text', text: reply }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage,
  };
  const userEntryId = typeof userLine.uuid === 'string' && userLine.uuid ? userLine.uuid : randomUUID();
  activeTurn = { timer: null };

  // Every turn of the real CLI opens with `init`; it is where CloudCLI first
  // learns the id of a new session.
  write({
    type: 'system',
    subtype: 'init',
    cwd: process.cwd(),
    tools: [],
    mcp_servers: [],
    model: MODEL_ID,
    permissionMode: typeof launch.get('permission-mode') === 'string' ? launch.get('permission-mode') : 'default',
    slash_commands: [],
    apiKeySource: 'none',
    claude_code_version: CLI_VERSION,
    output_style: 'default',
    agents: [],
    skills: [],
    plugins: [],
    uuid: randomUUID(),
  });
  // CloudCLI asks for its own message back, to know the CLI took it in.
  if (launch.has('replay-user-messages')) {
    write({ ...userLine, uuid: userEntryId, parent_tool_use_id: null, isReplay: true });
  }
  saveToTranscript('user', userEntryId, userLine.message);

  // CloudCLI asks for partial messages when the chat shows the reply as it is written.
  const streamsReply = launch.has('include-partial-messages');
  const writeStreamEvent = (event) => write({ type: 'stream_event', event, parent_tool_use_id: null, uuid: randomUUID() });
  // Words with the whitespace after them, so the pieces add up to the reply exactly.
  const words = streamsReply ? (reply.match(/\S+\s*/g) ?? [reply]) : [];

  const finish = () => {
    if (streamsReply) {
      writeStreamEvent({ type: 'content_block_stop', index: 0 });
      writeStreamEvent({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage });
      writeStreamEvent({ type: 'message_stop' });
    }
    const assistantEntryId = randomUUID();
    write({ type: 'assistant', message: assistantMessage, parent_tool_use_id: null, uuid: assistantEntryId });
    saveToTranscript('assistant', assistantEntryId, assistantMessage);

    const durationMs = Date.now() - startedAt;
    write({
      type: 'result',
      subtype: 'success',
      is_error: false,
      duration_ms: durationMs,
      duration_api_ms: durationMs,
      num_turns: 1,
      result: reply,
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage,
      // CloudCLI takes the session's context window from here.
      modelUsage: {
        [MODEL_ID]: {
          inputTokens: usage.input_tokens,
          outputTokens: usage.output_tokens,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          webSearchRequests: 0,
          costUSD: 0,
          contextWindow: CONTEXT_WINDOW_TOKENS,
        },
      },
      permission_denials: [],
      terminal_reason: 'completed',
      uuid: randomUUID(),
    });
    endTurn();
  };

  const writeWord = (index) => {
    if (index >= words.length) {
      finish();
      return;
    }
    writeStreamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: words[index] } });
    activeTurn.timer = setTimeout(() => writeWord(index + 1), DELAY_BETWEEN_WORDS_MS);
  };

  if (streamsReply) {
    writeStreamEvent({ type: 'message_start', message: { ...assistantMessage, content: [], stop_reason: null } });
    writeStreamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  }
  activeTurn.timer = setTimeout(() => writeWord(0), DELAY_BETWEEN_WORDS_MS);
}

function endTurn() {
  activeTurn = null;
  if (inputClosed) {
    process.exit(0);
  }
}

/** The Stop button: the reply is cut off where it is and the turn ends as interrupted. */
function stopTurn() {
  if (!activeTurn) {
    return;
  }
  clearTimeout(activeTurn.timer);
  write({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    duration_ms: 0,
    duration_api_ms: 0,
    num_turns: 1,
    total_cost_usd: 0,
    usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
    modelUsage: {},
    permission_denials: [],
    // The SDK reads this list on every failed result, so it must be present.
    errors: [],
    terminal_reason: 'interrupted',
    uuid: randomUUID(),
  });
  endTurn();
}

// ---------------------------------------------------------------------------
// Requests from the SDK
// ---------------------------------------------------------------------------

/**
 * The SDK asks for things with `control_request` lines and waits for the
 * matching `control_response`. `initialize` comes first on every launch; its
 * answer carries the model list. The rest only need an acknowledgement.
 */
function answerControlRequest(line) {
  const kind = line.request?.subtype;
  if (kind === 'interrupt') {
    stopTurn();
  }
  const answer =
    kind === 'initialize'
      ? {
          commands: [],
          agents: [],
          output_style: 'default',
          available_output_styles: ['default'],
          models: LISTED_MODELS,
          account: {},
          pid: process.pid,
        }
      : {};
  process.stdout.write(
    `${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: line.request_id, response: answer } })}\n`,
  );
}

/** Calls `onLine` with each complete JSON line read from the stream. */
function readJsonLines(stream, onLine) {
  let pending = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop();
    for (const text of lines) {
      if (!text.trim()) {
        continue;
      }
      let line;
      try {
        line = JSON.parse(text);
      } catch {
        logForTests({ unreadable: text.slice(0, 200) });
        continue;
      }
      onLine(line);
    }
  });
}
