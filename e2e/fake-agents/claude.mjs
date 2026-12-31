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
//   - a tool call: asking for permission, then running the tool or taking the
//     refusal
//   - `claude` started in a terminal, which is what the Shell tab does. It
//     looks for `claude` on the PATH, not at CLAUDE_CLI_PATH, so the tests
//     put this file there under that name (e2e/support/start-app.ts).
//
// Replies come from conversations.mjs. Anything the CLI does that is not
// listed above (other tools than Write, slash commands, subagents) is not
// imitated yet: add it here when a journey needs it.
//
// Set FAKE_CLAUDE_LOG to a file to record each launch, each line received and
// each turn that was stopped, one JSON object per line.

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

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

const session = openSession();
let activeTurn = null;
let inputClosed = false;
/** Ends when every turn received so far has ended. Turns run one after another, as in the real CLI. */
let turnsInOrder = Promise.resolve();
let turnsWaiting = 0;
/** Permission requests CloudCLI has not answered yet, by request id. */
const pendingPermissions = new Map();

if (launch.get('input-format') === 'stream-json') {
  talkToTheSdk();
} else if (process.stdin.isTTY) {
  talkInTheTerminal();
} else {
  // One-shot commands such as `claude update`: nothing to do.
  process.exit(0);
}

/** The chat: CloudCLI, through the SDK, sends JSON lines and reads JSON lines back. */
function talkToTheSdk() {
  readJsonLines(process.stdin, (line) => {
    logForTests({ received: line });
    if (line.type === 'user') {
      // A prompt that arrives while a reply is being written waits for its turn. Any
      // other prompt starts its turn at once: a stop may be right behind it.
      turnsWaiting += 1;
      turnsInOrder = turnsWaiting === 1 ? runTurn(line) : turnsInOrder.then(() => runTurn(line));
    } else if (line.type === 'control_request') {
      answerControlRequest(line);
    } else if (line.type === 'control_response') {
      // CloudCLI's answer to a permission request.
      const requestId = line.response?.request_id;
      pendingPermissions.get(requestId)?.(line.response?.response);
      pendingPermissions.delete(requestId);
    }
  });

  // The SDK closes stdin when it is finished with the process. Replies that are
  // still owed are completed first, as the real CLI does.
  process.stdin.on('end', () => {
    inputClosed = true;
    if (turnsWaiting === 0) {
      process.exit(0);
    }
  });
}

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

/** Thrown inside a turn when the Stop button ends it. */
class TurnStopped extends Error {}

/** Waits, unless the turn is stopped first. */
function pause(turn, milliseconds) {
  return new Promise((resolve, reject) => {
    turn.stop = () => reject(new TurnStopped());
    turn.timer = setTimeout(resolve, milliseconds);
  });
}

function writeStreamEvent(event) {
  write({ type: 'stream_event', event, parent_tool_use_id: null, uuid: randomUUID() });
}

function assistantMessageWith(content, stopReason, usage) {
  return {
    id: `msg_fake_${randomUUID().replaceAll('-', '')}`,
    type: 'message',
    role: 'assistant',
    model: MODEL_ID,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage,
  };
}

/** Sends a finished assistant or user message to CloudCLI and keeps it in the transcript. */
function writeAndSave(type, message) {
  const entryId = randomUUID();
  write({ type, message, parent_tool_use_id: null, uuid: entryId });
  saveToTranscript(type, entryId, message);
}

/**
 * Asks CloudCLI whether a tool may run, the way the real CLI does when it was
 * started with `--permission-prompt-tool=stdio`. CloudCLI shows its
 * "Permission required" banner and answers with the user's choice.
 */
function askPermission(turn, toolUse) {
  const requestId = randomUUID();
  process.stdout.write(
    `${JSON.stringify({
      type: 'control_request',
      request_id: requestId,
      request: { subtype: 'can_use_tool', tool_name: toolUse.name, input: toolUse.input, tool_use_id: toolUse.id },
    })}\n`,
  );
  return new Promise((resolve, reject) => {
    turn.stop = () => reject(new TurnStopped());
    pendingPermissions.set(requestId, resolve);
  });
}

/** Does what the tool would do. Only the tools a scripted conversation uses are here. */
function runTool(toolUse) {
  if (toolUse.name === 'Write') {
    fs.mkdirSync(path.dirname(toolUse.input.file_path), { recursive: true });
    fs.writeFileSync(toolUse.input.file_path, toolUse.input.content);
    return `File created successfully at: ${toolUse.input.file_path}`;
  }
  throw new Error(`The fake Claude cannot run the ${toolUse.name} tool.`);
}

/**
 * The tool step of a scripted conversation: Claude announces the tool, asks
 * for permission, and gets the tool's result or the refusal back.
 * Returns whether the tool ran.
 */
async function useTool(turn, scriptedTool, usage) {
  const input = { ...scriptedTool.input };
  if (typeof input.file_path === 'string') {
    // The real CLI names files by their full path.
    input.file_path = path.resolve(process.cwd(), input.file_path);
  }
  const toolUse = { type: 'tool_use', id: `toolu_fake_${randomUUID().replaceAll('-', '')}`, name: scriptedTool.name, input };
  writeAndSave('assistant', assistantMessageWith([toolUse], 'tool_use', usage));

  const decision = await askPermission(turn, toolUse);
  if (turn.stopped) {
    // The stop arrived right behind the answer, before this line could run.
    throw new TurnStopped();
  }
  const allowed = decision?.behavior === 'allow';
  const toolResult = allowed
    ? { type: 'tool_result', tool_use_id: toolUse.id, content: runTool({ ...toolUse, input: decision.updatedInput ?? input }) }
    : { type: 'tool_result', tool_use_id: toolUse.id, content: decision?.message || 'Permission denied', is_error: true };
  writeAndSave('user', { role: 'user', content: [toolResult] });
  return allowed;
}

async function runTurn(userLine) {
  const startedAt = Date.now();
  const turn = { timer: null, stop: null, stopped: false };
  activeTurn = turn;

  const prompt = textOf(userLine.message);
  const conversation = findConversation(prompt);
  const userEntryId = typeof userLine.uuid === 'string' && userLine.uuid ? userLine.uuid : randomUUID();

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

  try {
    let reply = conversation?.reply ?? unscriptedReply(prompt);
    const usage = {
      input_tokens: countTokens(prompt),
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: countTokens(reply),
    };
    if (conversation?.tool && !(await useTool(turn, conversation.tool, usage))) {
      reply = conversation.replyWhenDenied;
    }

    // CloudCLI asks for partial messages when the chat shows the reply as it is written.
    if (launch.has('include-partial-messages')) {
      const delay = conversation?.delayBetweenWordsMs ?? DELAY_BETWEEN_WORDS_MS;
      writeStreamEvent({ type: 'message_start', message: assistantMessageWith([], null, usage) });
      writeStreamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      // Words with the whitespace after them, so the pieces add up to the reply exactly.
      for (const word of reply.match(/\S+\s*/g) ?? [reply]) {
        await pause(turn, delay);
        writeStreamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: word } });
      }
      await pause(turn, delay);
      writeStreamEvent({ type: 'content_block_stop', index: 0 });
      writeStreamEvent({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage });
      writeStreamEvent({ type: 'message_stop' });
    }
    writeAndSave('assistant', assistantMessageWith([{ type: 'text', text: reply }], 'end_turn', usage));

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
  } catch (error) {
    if (!(error instanceof TurnStopped)) {
      throw error;
    }
    // The reply is cut off where it is and the turn ends as interrupted.
    write({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      duration_ms: Date.now() - startedAt,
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
  }

  activeTurn = null;
  turnsWaiting -= 1;
  if (inputClosed && turnsWaiting === 0) {
    process.exit(0);
  }
}

/** The Stop button. */
function stopTurn() {
  if (!activeTurn) {
    return;
  }
  logForTests({ stopped: 'interrupt' });
  activeTurn.stopped = true;
  clearTimeout(activeTurn.timer);
  pendingPermissions.clear();
  activeTurn.stop?.();
}

// ---------------------------------------------------------------------------
// In a terminal
// ---------------------------------------------------------------------------

/**
 * `claude` typed into a terminal. CloudCLI's Shell tab runs
 * `claude --resume <id>` for the session that is open, and plain `claude` when
 * there is none. The real CLI paints a full-screen interface; this one prints
 * plain lines, which is enough to see that the terminal shows what Claude
 * prints and passes on what is typed.
 */
function talkInTheTerminal() {
  process.stdout.write(`Fake Claude Code ${CLI_VERSION}\n`);
  if (typeof launch.get('resume') === 'string') {
    const firstPrompt = firstPromptIn(session.transcriptFile);
    if (firstPrompt === null) {
      // The real CLI refuses too, and CloudCLI's launch command falls back to a new conversation.
      process.stderr.write(`No conversation found with session ID: ${session.id}\n`);
      process.exit(1);
    }
    process.stdout.write(`Resumed the conversation that began with "${firstPrompt}".\n`);
  } else {
    process.stdout.write(`New conversation in ${path.basename(process.cwd())}.\n`);
  }

  const terminal = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: '> ' });
  terminal.on('line', (typed) => {
    const prompt = typed.trim();
    logForTests({ typed: prompt });
    if (prompt) {
      process.stdout.write(`${answerInTheTerminal(prompt)}\n`);
    }
    terminal.prompt();
  });
  // Ctrl+C, Ctrl+D or the terminal going away.
  terminal.on('close', () => process.exit(0));
  terminal.prompt();
}

/** One turn typed at the prompt, kept in the transcript like a turn from the chat. Returns the reply. */
function answerInTheTerminal(prompt) {
  const conversation = findConversation(prompt);
  const reply = conversation?.tool
    ? 'The fake Claude does not use tools in a terminal.'
    : (conversation?.reply ?? unscriptedReply(prompt));
  const usage = {
    input_tokens: countTokens(prompt),
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    output_tokens: countTokens(reply),
  };
  saveToTranscript('user', randomUUID(), { role: 'user', content: prompt });
  saveToTranscript('assistant', randomUUID(), assistantMessageWith([{ type: 'text', text: reply }], 'end_turn', usage));
  return reply;
}

/** The first thing the user typed in a conversation, or null when there is no such transcript. */
function firstPromptIn(transcriptFile) {
  let lines;
  try {
    lines = fs.readFileSync(transcriptFile, 'utf8').split('\n');
  } catch {
    return null;
  }
  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      if (entry.type === 'user' && textOf(entry.message)) {
        return textOf(entry.message);
      }
    } catch {
      // An empty or half-written line.
    }
  }
  return null;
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
