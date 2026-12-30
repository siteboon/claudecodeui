#!/usr/bin/env node
// A fake Antigravity CLI (`agy`) for CloudCLI's end-to-end tests.
//
// CloudCLI runs Antigravity by name (server/modules/providers/list/antigravity)
// and has two ways of running a turn. A chat that can show an approval request
// starts `agy acp` and exchanges JSON-RPC lines with it, the Agent Client
// Protocol. A run that cannot ask, which is the Bypass mode and the Agent API,
// starts `agy --input-format stream-json --output-format stream-json`, writes
// the prompt to its stdin and reads JSON lines from its stdout. There is a
// setting for another path (AGY_CLI_PATH), but the Shell tab and a user's own
// terminal find the CLI by name, so the tests put this file first on the PATH
// under that name (e2e/support/start-app.ts).
//
// It covers what CloudCLI relies on the CLI for:
//
//   - `agy --version`, which tells CloudCLI that Antigravity is installed
//   - `agy models`, the models behind the model picker. The CLI has no command
//     that says who is signed in: that it lists models is what tells CloudCLI
//     the account works
//   - `agy plugin list --json`, the plugins whose skills CloudCLI offers in a
//     project. It has none, as a new install
//   - a chat turn over ACP: the session, its model and mode, the reply in
//     pieces, then the result
//   - a turn over stream-json: the conversation id, the reply in pieces, then
//     the result
//   - the conversation's transcript under ~/.gemini/antigravity-cli/brain,
//     which the chat history is read from, continued when a conversation is
//     resumed, and the prompt history next to it, which says which folder a
//     conversation belongs to
//   - stopping a turn: `session/cancel` over ACP, the end of the process
//     otherwise
//
// Replies come from conversations.mjs. Anything else the CLI does is not
// imitated yet and ends with an error that says so: tools and their approval
// requests, the Auto mode, the database a conversation's steps are kept in
// (which editing a message and a side question copy), `agy` in a terminal,
// `update`. Add it here when a journey needs it.
//
// Whatever is written to stderr, CloudCLI shows in the chat as an error, so
// nothing is, apart from errors.
//
// Set FAKE_ANTIGRAVITY_LOG to a file to record each launch, each ACP message
// received and each turn that was stopped, one JSON object per line.

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

import { antigravityConversations, findConversation, unscriptedReply } from './conversations.mjs';

const CLI_VERSION = '1.0.0-fake';
// Slow enough that the browser shows text arriving, fast enough to keep a test short.
const DELAY_BETWEEN_WORDS_MS = 25;

/**
 * The models of the account. A new conversation is on the first one, as the
 * CLI is on the model of its settings, so a chat with the other one has to
 * tell the CLI.
 */
const MODELS = [
  { id: 'fake-antigravity-lite', name: 'Fake Antigravity Lite' },
  { id: 'fake-antigravity', name: 'Fake Antigravity' },
];
/** The modes an ACP session offers. Auto is not one of them: the CLI offers it only where it can start its sandbox. */
const ACP_MODES = ['default', 'accept-edits', 'plan'];

const TURN_FLAGS_WITH_VALUE = new Set(['--input-format', '--output-format', '--conversation', '--model', '--effort', '--settings', '--mode']);
const TURN_FLAGS_WITHOUT_VALUE = new Set(['--dangerously-skip-permissions', '--dangerously-skip-permissions=false']);

// JSON-RPC error codes. "Method not found" is not among them: CloudCLI takes
// it to mean a CLI without ACP and runs the turn again over stream-json.
const INVALID_PARAMS = -32602;
const NOT_FOUND = -32002;

const DATA_DIRECTORY = path.join(os.homedir(), '.gemini', 'antigravity-cli');

const commandLine = process.argv.slice(2);
logForTests({ launch: commandLine, cwd: process.cwd() });

if (commandLine[0] === '--version') {
  process.stdout.write(`${CLI_VERSION}\n`);
} else if (commandLine.length === 1 && commandLine[0] === 'models') {
  // One model per line: its id, then its name.
  process.stdout.write(MODELS.map(({ id, name }) => `${id}  ${name}\n`).join(''));
} else if (commandLine.join(' ') === 'plugin list --json') {
  process.stdout.write('[]\n');
} else if (commandLine[0] === 'acp') {
  serveAcp(commandLine.slice(1));
} else if (commandLine.includes('--output-format')) {
  await runPrintedTurn(readTurnLaunch(commandLine));
} else {
  notImitated(`agy ${commandLine.join(' ')}`.trim());
}

/** Ends with an error CloudCLI shows, so that a new way of starting Antigravity is noticed and not guessed at. */
function notImitated(what) {
  process.stderr.write(`The fake Antigravity does not imitate \`${what}\`. See e2e/fake-agents/agy.mjs.\n`);
  process.exit(2);
}

function logForTests(entry) {
  if (process.env.FAKE_ANTIGRAVITY_LOG) {
    fs.appendFileSync(process.env.FAKE_ANTIGRAVITY_LOG, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
  }
}

/** One JSON line on stdout, which is all either protocol is made of. */
function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

// ---------------------------------------------------------------------------
// A turn, whichever way it was asked for
// ---------------------------------------------------------------------------

/**
 * Saves the prompt, hands the reply to `sendPiece` word by word and saves it.
 * `turn` is filled in on the way: `stopTurn(turn)` ends it early. Gives the
 * reply, or null for a turn that was stopped.
 */
async function writeReply(turn, conversationId, workspace, prompt, sendPiece) {
  // The CLI wraps what the user typed and adds a note of its own. CloudCLI takes both off again.
  saveStep(conversationId, {
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: ${new Date().toISOString()}.\n</ADDITIONAL_METADATA>`,
  });
  fs.appendFileSync(
    path.join(DATA_DIRECTORY, 'history.jsonl'),
    `${JSON.stringify({ display: prompt, timestamp: new Date().toISOString(), workspace, conversationId })}\n`,
  );

  const conversation = findConversation(prompt, antigravityConversations);
  const reply = conversation?.reply ?? unscriptedReply(prompt, 'Antigravity');
  const delayBetweenWordsMs = conversation?.delayBetweenWordsMs ?? DELAY_BETWEEN_WORDS_MS;
  // The step the reply is saved as. CloudCLI names the reply it shows after it,
  // and the one it reads back from the transcript then takes its place.
  const replyStep = stepsSaved(conversationId);
  Object.assign(turn, { conversationId, sent: '', over: false, stopped: false });

  for (const word of reply.match(/\S+\s*/g)) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, delayBetweenWordsMs);
      turn.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    if (turn.stopped) {
      return null;
    }
    turn.sent += word;
    sendPiece(word, replyStep);
  }

  // Saved before the result is sent: CloudCLI reads the history again as soon as the turn ends.
  turn.over = true;
  saveStep(conversationId, { source: 'MODEL', type: 'PLANNER_RESPONSE', content: reply });
  return reply;
}

/** Stops a turn that is being written. What the chat has shown is kept for a reload. */
function stopTurn(turn, how) {
  if (turn.conversationId === undefined || turn.over || turn.stopped) {
    return;
  }
  turn.stopped = true;
  logForTests({ stopped: how });
  if (turn.sent.trim()) {
    saveStep(turn.conversationId, { source: 'MODEL', type: 'PLANNER_RESPONSE', content: turn.sent.trim() });
  }
  turn.wake();
}

/** What a turn cost, in the words of the protocol that asks. Made up, but the same on every run. */
function countTokens(prompt, reply) {
  const words = (text) => text.trim().split(/\s+/).length;
  return { input: words(prompt), output: words(reply) };
}

// ---------------------------------------------------------------------------
// The conversation's files
// ---------------------------------------------------------------------------

/** Where the CLI keeps the transcript of a conversation. */
function transcriptFileOf(conversationId) {
  return path.join(DATA_DIRECTORY, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
}

function conversationExists(conversationId) {
  // An id is a folder name here, and CloudCLI only ever passes one the CLI gave out.
  return /^[0-9a-f-]{36}$/.test(conversationId) && fs.existsSync(transcriptFileOf(conversationId));
}

function stepsSaved(conversationId) {
  const transcriptFile = transcriptFileOf(conversationId);
  return fs.existsSync(transcriptFile) ? fs.readFileSync(transcriptFile, 'utf8').split('\n').filter(Boolean).length : 0;
}

/** Adds one step to a conversation's transcript, numbered after the ones before it. */
function saveStep(conversationId, step) {
  const transcriptFile = transcriptFileOf(conversationId);
  fs.mkdirSync(path.dirname(transcriptFile), { recursive: true });
  fs.appendFileSync(
    transcriptFile,
    `${JSON.stringify({ step_index: stepsSaved(conversationId), ...step, status: 'DONE', created_at: new Date().toISOString() })}\n`,
  );
}

// ---------------------------------------------------------------------------
// `agy acp`: a chat
// ---------------------------------------------------------------------------

/**
 * Answers CloudCLI's ACP client until it closes the input. One session and,
 * within it, one turn: that is how CloudCLI uses the process.
 */
function serveAcp(flags) {
  for (const flag of flags) {
    // The one flag CloudCLI starts it with: approvals are asked for, not skipped.
    if (flag !== '--dangerously-skip-permissions=false') {
      notImitated(`agy acp ${flag}`);
    }
  }

  let session = null;
  const turn = {};
  const answer = (id, result) => send({ jsonrpc: '2.0', id, result });
  const refuse = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
  /** What a session can be set to and what it is set to now. */
  const describeSession = () => ({
    configOptions: [{
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: session.model,
      options: MODELS.map(({ id, name }) => ({ value: id, name })),
    }],
    modes: { currentModeId: session.mode, availableModes: ACP_MODES.map((id) => ({ id, name: id })) },
  });
  const open = (id, workspace) => {
    session = { id, workspace, model: MODELS[0].id, mode: ACP_MODES[0] };
  };

  const handlers = {
    initialize: ({ id, params }) => {
      if (params.protocolVersion !== 1) {
        notImitated(`ACP protocol version ${params.protocolVersion}`);
      }
      answer(id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } });
    },
    'session/new': ({ id, params }) => {
      open(randomUUID(), params.cwd);
      answer(id, { sessionId: session.id, ...describeSession() });
    },
    'session/resume': ({ id, params }) => {
      if (!conversationExists(params.sessionId)) {
        refuse(id, NOT_FOUND, `No conversation found with ID ${params.sessionId}`);
        return;
      }
      open(params.sessionId, params.cwd);
      answer(id, describeSession());
    },
    'session/set_config_option': ({ id, params }) => {
      if (params.configId !== 'model' || !MODELS.some((model) => model.id === params.value)) {
        refuse(id, INVALID_PARAMS, `The fake Antigravity has no ${params.configId} "${params.value}".`);
        return;
      }
      session.model = params.value;
      answer(id, describeSession());
    },
    'session/set_mode': ({ id, params }) => {
      if (!ACP_MODES.includes(params.modeId)) {
        refuse(id, INVALID_PARAMS, `The fake Antigravity has no mode "${params.modeId}".`);
        return;
      }
      session.mode = params.modeId;
      answer(id, {});
    },
    'session/prompt': async ({ id, params }) => {
      const prompt = params.prompt.map((part) => part.text).join('');
      const reply = await writeReply(turn, session.id, session.workspace, prompt, (text, step) => send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: session.id,
          update: { sessionUpdate: 'agent_message_chunk', messageId: `step-${step}`, content: { type: 'text', text } },
        },
      }));
      if (reply === null) {
        answer(id, { stopReason: 'cancelled' });
        return;
      }
      const tokens = countTokens(prompt, reply);
      answer(id, {
        stopReason: 'end_turn',
        usage: { inputTokens: tokens.input, outputTokens: tokens.output, totalTokens: tokens.input + tokens.output },
      });
    },
    // Stop. It has no id: nothing is answered, the turn's own request is.
    'session/cancel': () => stopTurn(turn, 'session/cancel'),
    'session/close': ({ id }) => answer(id, {}),
  };

  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    if (!line.trim()) {
      return;
    }
    const message = JSON.parse(line);
    logForTests({ received: message });
    const handle = handlers[message.method];
    if (!handle) {
      notImitated(`ACP ${message.method}`);
    }
    const params = message.params ?? {};
    // Every request after the first two names the session it is for.
    if (session && params.sessionId !== undefined && params.sessionId !== session.id) {
      refuse(message.id, INVALID_PARAMS, `This is session ${session.id}, not ${params.sessionId}.`);
      return;
    }
    void handle({ id: message.id, params });
  }).on('close', () => {
    // CloudCLI closes the input when the turn is over. One that is still being written ends with it.
    stopTurn(turn, 'input closed');
  });

  // A process that does not end by itself after a stop is ended by CloudCLI.
  process.on('SIGTERM', () => {
    stopTurn(turn, 'SIGTERM');
    process.exit(143);
  });
}

// ---------------------------------------------------------------------------
// `agy --output-format stream-json`: a run that cannot ask
// ---------------------------------------------------------------------------

/** Reads the flags of a stream-json turn, as CloudCLI writes them. */
function readTurnLaunch(turnArguments) {
  const launch = { conversationId: null };
  for (let index = 0; index < turnArguments.length; index += 1) {
    const argument = turnArguments[index];
    if (TURN_FLAGS_WITH_VALUE.has(argument)) {
      const value = turnArguments[index + 1];
      if (argument === '--conversation') {
        launch.conversationId = value;
      } else if (argument === '--model' && !MODELS.some((model) => model.id === value)) {
        // The CLI does not start on a model the account does not have.
        process.stderr.write(`The fake Antigravity has no model "${value}".\n`);
        process.exit(1);
      } else if ((argument === '--input-format' || argument === '--output-format') && value !== 'stream-json') {
        notImitated(`agy ${argument} ${value}`);
      }
      index += 1;
    } else if (!TURN_FLAGS_WITHOUT_VALUE.has(argument)) {
      notImitated(`agy ${argument}`);
    }
  }
  return launch;
}

async function runPrintedTurn(launch) {
  if (launch.conversationId && !conversationExists(launch.conversationId)) {
    process.stderr.write(`No conversation found with ID ${launch.conversationId}\n`);
    process.exit(1);
  }
  // CloudCLI writes the prompt as one line of JSON and closes the input.
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    input += chunk;
  }
  const prompt = JSON.parse(input.split('\n')[0]).message.content;
  const conversationId = launch.conversationId ?? randomUUID();
  const turn = {};
  // Stop: CloudCLI ends the process.
  process.on('SIGTERM', () => {
    stopTurn(turn, 'SIGTERM');
    process.exit(143);
  });

  send({ event: 'init', conversation_id: conversationId, init: { cwd: process.cwd() } });
  const reply = await writeReply(turn, conversationId, process.cwd(), prompt, (text, step) => send({
    event: 'step_update',
    step_update: { conversation_id: conversationId, step_type: 'agent_response', step_index: step, text_delta: text },
  }));
  const tokens = countTokens(prompt, reply);
  send({
    event: 'result',
    result: {
      conversation_id: conversationId,
      status: 'SUCCESS',
      response: reply,
      usage: { input_tokens: tokens.input, output_tokens: tokens.output, total_tokens: tokens.input + tokens.output },
    },
  });
}
