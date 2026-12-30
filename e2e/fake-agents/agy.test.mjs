// Checks the fake Antigravity CLI by starting it in the two ways CloudCLI's
// Antigravity provider does, and by reading its transcript from where CloudCLI
// reads it. When a journey fails and these still pass, the problem is in the app.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { antigravityConversations, unscriptedReply } from './conversations.mjs';

const fakeAntigravity = fileURLToPath(new URL('./agy.mjs', import.meta.url));
const scratchDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-antigravity-test-'));
const homeDirectory = path.join(scratchDirectory, 'home');
const projectDirectory = path.join(scratchDirectory, 'project');
const logFile = path.join(scratchDirectory, 'fake-antigravity.log');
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

const environment = { PATH: process.env.PATH, HOME: homeDirectory, FAKE_ANTIGRAVITY_LOG: logFile };
const withTimeout = { timeout: 20_000 };
const MISSING_CONVERSATION = '00000000-0000-4000-8000-000000000000';

/** How many turns the fake has recorded as stopped, in the log the journeys read. */
function turnsStopped() {
  if (!fs.existsSync(logFile)) {
    return 0;
  }
  return fs.readFileSync(logFile, 'utf8').split('\n').filter((line) => line && 'stopped' in JSON.parse(line)).length;
}

function start(commandArguments) {
  const child = spawn(fakeAntigravity, commandArguments, { cwd: projectDirectory, env: environment, stdio: ['pipe', 'pipe', 'pipe'] });
  endings.push(() => child.kill());
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
  });
  const ended = new Promise((resolve) => {
    child.on('close', (exitCode) => resolve({ exitCode, stderr }));
  });
  return { child, ended, lines: readline.createInterface({ input: child.stdout }) };
}

/**
 * Starts the fake as CloudCLI's client starts it for a chat over ACP. `request`
 * sends one request and gives back its result, or fails with the refusal.
 * `onUpdate` gets what the fake reports about a turn while it runs.
 */
function openAcp(onUpdate = () => {}) {
  const { child, ended, lines } = start(['acp', '--dangerously-skip-permissions=false']);
  const waiting = new Map();
  let requests = 0;
  const sendLine = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const request = (method, params) => new Promise((resolve, reject) => {
    requests += 1;
    waiting.set(requests, { resolve, reject });
    sendLine({ id: requests, method, params });
  });

  lines.on('line', (line) => {
    const message = JSON.parse(line);
    assert.equal(message.jsonrpc, '2.0');
    if (message.method === 'session/update') {
      onUpdate(message.params);
      return;
    }
    const pending = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.error) {
      pending.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
    } else {
      pending.resolve(message.result);
    }
  });

  /** Opens a new session, or the saved one named by `resume`, as CloudCLI's client does. */
  const openSession = async (resume) => {
    const initialized = await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    assert.equal(initialized.protocolVersion, 1);
    // Without these CloudCLI neither resumes a conversation over ACP nor closes the session.
    assert.deepEqual(Object.keys(initialized.agentCapabilities.sessionCapabilities).sort(), ['close', 'resume']);

    const sessionParameters = { cwd: projectDirectory, mcpServers: [] };
    return resume
      ? request('session/resume', { ...sessionParameters, sessionId: resume })
      : request('session/new', sessionParameters);
  };

  /** Closes the input, which ends the fake, and gives back how it ended. */
  const end = () => {
    child.stdin.end();
    return ended;
  };

  return { request, sendLine, openSession, end };
}

/**
 * Runs one turn of a chat over ACP with the requests CloudCLI's client sends,
 * in its order: the session, its model and mode, the prompt, then the close.
 * `stopAfterPieces` cancels the turn early, as the Stop button does.
 */
async function chatOverAcp(prompt, { resume, model, mode = 'default', stopAfterPieces } = {}) {
  const seen = { session: null, sessionId: resume ?? null, replyText: '', replySteps: new Set(), result: null, refusal: null };
  let pieces = 0;
  const acp = openAcp(({ sessionId, update }) => {
    assert.equal(sessionId, seen.sessionId);
    assert.equal(update.sessionUpdate, 'agent_message_chunk');
    // The two fields CloudCLI reads a piece of the reply from.
    seen.replyText += update.content.text;
    seen.replySteps.add(update.messageId);
    pieces += 1;
    if (pieces === stopAfterPieces) {
      acp.sendLine({ method: 'session/cancel', params: { sessionId: seen.sessionId } });
      acp.end();
    }
  });

  try {
    seen.session = await acp.openSession(resume);
    seen.sessionId = resume ?? seen.session.sessionId;
    if (model) {
      await acp.request('session/set_config_option', { sessionId: seen.sessionId, configId: 'model', value: model });
    }
    await acp.request('session/set_mode', { sessionId: seen.sessionId, modeId: mode });
    seen.result = await acp.request('session/prompt', { sessionId: seen.sessionId, prompt: [{ type: 'text', text: prompt }] });
    if (!stopAfterPieces) {
      await acp.request('session/close', { sessionId: seen.sessionId });
    }
  } catch (error) {
    seen.refusal = error;
  }
  const ending = await acp.end();
  return { ...seen, ...ending };
}

/**
 * Runs one turn over stream-json with the arguments of CloudCLI's Bypass mode,
 * and the prompt on the input. `stopAfterPieces` ends the process early, as the
 * Stop button does there.
 */
async function runPrintedTurn(prompt, { conversation, model, stopAfterPieces } = {}) {
  const { child, ended, lines } = start([
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    ...(conversation ? ['--conversation', conversation] : []),
    ...(model ? ['--model', model] : []),
    '--dangerously-skip-permissions',
  ]);
  child.stdin.end(`${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`);

  const seen = { events: [], sessionId: null, replyText: '', replySteps: new Set(), result: null };
  let pieces = 0;
  lines.on('line', (line) => {
    const event = JSON.parse(line);
    seen.events.push(event.event);
    if (event.event === 'init') {
      seen.sessionId = event.conversation_id;
    } else if (event.event === 'step_update') {
      assert.equal(event.step_update.step_type, 'agent_response');
      seen.replyText += event.step_update.text_delta;
      seen.replySteps.add(event.step_update.step_index);
      pieces += 1;
      if (pieces === stopAfterPieces) {
        child.kill('SIGTERM');
      }
    } else if (event.event === 'result') {
      seen.result = event.result;
    }
  });
  // What was seen is read only now, when everything has arrived.
  const ending = await ended;
  return { ...seen, ...ending };
}

/** The steps of a conversation, read from where CloudCLI reads its history. */
function readTranscript(sessionId) {
  const transcriptFile = path.join(
    homeDirectory, '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl',
  );
  return fs.readFileSync(transcriptFile, 'utf8').split('\n').filter(Boolean).map((line, index) => {
    const step = JSON.parse(line);
    assert.equal(step.step_index, index);
    assert.ok(!Number.isNaN(Date.parse(step.created_at)), 'a step says when it was written');
    return { step: step.step_index, said: `${step.source} ${step.type}: ${step.content}` };
  });
}

const said = (steps) => steps.map((step) => step.said);
/** A prompt the way the CLI keeps it: wrapped, and followed by a note of its own. */
const asked = (prompt) => new RegExp(`^USER_EXPLICIT USER_INPUT: <USER_REQUEST>\\n${prompt}\\n</USER_REQUEST>\\n<ADDITIONAL_METADATA>[^]*</ADDITIONAL_METADATA>$`);
const answered = (reply) => `MODEL PLANNER_RESPONSE: ${reply}`;

test('it prints a version CloudCLI can read', () => {
  const run = spawnSync(fakeAntigravity, ['--version'], { encoding: 'utf8', env: environment });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /\d+\.\d+\.\d+/);
});

test('it lists models, which is how CloudCLI knows that an account is signed in', () => {
  // CloudCLI gives `agy models` no input.
  const run = spawnSync(fakeAntigravity, ['models'], { encoding: 'utf8', env: environment, stdio: ['ignore', 'pipe', 'pipe'] });

  assert.equal(run.status, 0, run.stderr);
  // A line is a model when it begins with an id in lower case. The rest is its name.
  assert.deepEqual(run.stdout.trim().split('\n').map((line) => line.trim().split(/\s+/)), [
    ['fake-antigravity-lite', 'Fake', 'Antigravity', 'Lite'],
    ['fake-antigravity', 'Fake', 'Antigravity'],
  ]);
});

test('it lists its plugins, of which it has none', () => {
  // CloudCLI asks in the project folder, for the skills a plugin brings.
  const run = spawnSync(fakeAntigravity, ['plugin', 'list', '--json'], {
    cwd: projectDirectory, encoding: 'utf8', env: environment, stdio: ['ignore', 'pipe', 'pipe'],
  });

  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), []);
});

test('a prompt sent over ACP gets its reply and is saved to the transcript', withTimeout, async () => {
  const { greeting } = antigravityConversations;
  const seen = await chatOverAcp(greeting.prompt);

  assert.equal(seen.refusal, null);
  assert.equal(seen.exitCode, 0);
  // Anything on stderr is shown in the chat as an error.
  assert.equal(seen.stderr, '');
  assert.match(seen.sessionId, /^[0-9a-f-]{36}$/);
  assert.equal(seen.replyText, greeting.reply);
  assert.equal(seen.result.stopReason, 'end_turn');
  assert.equal(seen.result.usage.totalTokens, seen.result.usage.inputTokens + seen.result.usage.outputTokens);

  const transcript = readTranscript(seen.sessionId);
  assert.match(transcript[0].said, asked(greeting.prompt));
  assert.deepEqual(said(transcript).slice(1), [answered(greeting.reply)]);
  // CloudCLI names the reply it shows after this step, and the saved one then takes its place.
  assert.deepEqual([...seen.replySteps], [`step-${transcript[1].step}`]);
});

test('an ACP session starts on the first model and takes the model and mode a chat chooses', withTimeout, async () => {
  const acp = openAcp();
  const session = await acp.openSession();
  const chooseModel = (value) => acp.request('session/set_config_option', { sessionId: session.sessionId, configId: 'model', value });

  const [models] = session.configOptions;
  assert.equal(models.category, 'model');
  assert.equal(models.currentValue, 'fake-antigravity-lite');
  assert.deepEqual(models.options.map((option) => option.value), ['fake-antigravity-lite', 'fake-antigravity']);
  // No Auto: CloudCLI then asks for approval in that chat and says so once.
  assert.deepEqual(session.modes.availableModes.map((mode) => mode.id), ['default', 'accept-edits', 'plan']);
  assert.equal(session.modes.currentModeId, 'default');

  // CloudCLI reads the session's options again from this answer.
  const withModel = await chooseModel('fake-antigravity');
  assert.equal(withModel.configOptions[0].currentValue, 'fake-antigravity');
  assert.equal(withModel.modes.currentModeId, 'default');

  assert.deepEqual(await acp.request('session/set_mode', { sessionId: session.sessionId, modeId: 'plan' }), {});
  // That answer is empty, so the session is described once more to see the mode it is in.
  const withMode = await chooseModel('fake-antigravity');
  assert.equal(withMode.modes.currentModeId, 'plan');
  assert.equal(withMode.configOptions[0].currentValue, 'fake-antigravity');

  assert.equal((await acp.end()).exitCode, 0);
});

test('a model the account does not have is refused, in a way CloudCLI does not take for a CLI without ACP', withTimeout, async () => {
  const seen = await chatOverAcp(antigravityConversations.greeting.prompt, { model: 'no-such-model' });

  assert.match(seen.refusal.message, /no model "no-such-model"/);
  // "Method not found" would make CloudCLI run the turn again over stream-json.
  assert.notEqual(seen.refusal.code, -32601);
  assert.equal(seen.result, null);
});

test('a conversation resumed over ACP carries on in the same transcript', withTimeout, async () => {
  const { greeting, followUp } = antigravityConversations;
  const first = await chatOverAcp(greeting.prompt);
  const second = await chatOverAcp(followUp.prompt, { resume: first.sessionId });

  assert.equal(second.refusal, null);
  assert.equal(second.stderr, '');
  // CloudCLI takes a resumed session to be the one it asked for.
  assert.equal(second.session.sessionId, undefined);
  assert.equal(second.replyText, followUp.reply);
  const transcript = readTranscript(first.sessionId);
  assert.match(transcript[2].said, asked(followUp.prompt));
  assert.deepEqual([said(transcript)[1], said(transcript)[3]], [answered(greeting.reply), answered(followUp.reply)]);
  assert.deepEqual([...second.replySteps], ['step-3']);
});

test('a conversation that does not exist cannot be resumed over ACP', withTimeout, async () => {
  const seen = await chatOverAcp(antigravityConversations.greeting.prompt, { resume: MISSING_CONVERSATION });

  assert.match(seen.refusal.message, /No conversation found/);
  assert.notEqual(seen.refusal.code, -32601);
  assert.equal(seen.result, null);
});

test('a slow reply arrives over ACP in pieces, and cancelling it keeps what was sent', withTimeout, async () => {
  const { longAnswer } = antigravityConversations;
  const stoppedBefore = turnsStopped();
  // A piece is a word: two sentences of eight.
  const seen = await chatOverAcp(longAnswer.prompt, { stopAfterPieces: 16 });

  assert.equal(seen.exitCode, 0);
  assert.equal(seen.stderr, '');
  assert.equal(seen.result.stopReason, 'cancelled');
  assert.equal(seen.replyText.trim(), 'Part 1 of what the fake Antigravity explains. Part 2 of what the fake Antigravity explains.');
  assert.deepEqual(said(readTranscript(seen.sessionId)).slice(1), [answered(seen.replyText.trim())]);
  // Cancelled and then its input closed, as CloudCLI does: one turn stopped, recorded once.
  assert.equal(turnsStopped(), stoppedBefore + 1);
});

test('a prompt sent over stream-json gets its reply and is saved to the transcript', withTimeout, async () => {
  const { greeting } = antigravityConversations;
  const seen = await runPrintedTurn(greeting.prompt, { model: 'fake-antigravity' });

  assert.equal(seen.exitCode, 0);
  assert.equal(seen.stderr, '');
  // CloudCLI takes the conversation from the first event and does not accept one that comes later.
  assert.equal(seen.events[0], 'init');
  assert.equal(seen.events.at(-1), 'result');
  assert.match(seen.sessionId, /^[0-9a-f-]{36}$/);
  assert.equal(seen.replyText, greeting.reply);
  assert.deepEqual(
    { conversation: seen.result.conversation_id, status: seen.result.status, response: seen.result.response },
    { conversation: seen.sessionId, status: 'SUCCESS', response: greeting.reply },
  );

  const transcript = readTranscript(seen.sessionId);
  assert.match(transcript[0].said, asked(greeting.prompt));
  assert.deepEqual(said(transcript).slice(1), [answered(greeting.reply)]);
  assert.deepEqual([...seen.replySteps], [transcript[1].step]);
});

test('a conversation carries on over stream-json, also one that began over ACP', withTimeout, async () => {
  const { greeting, followUp } = antigravityConversations;
  const first = await chatOverAcp(greeting.prompt);
  const second = await runPrintedTurn(followUp.prompt, { conversation: first.sessionId });

  assert.equal(second.stderr, '');
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.replyText, followUp.reply);
  assert.deepEqual(said(readTranscript(first.sessionId)).filter((line) => line.startsWith('MODEL')), [
    answered(greeting.reply),
    answered(followUp.reply),
  ]);
});

test('a conversation that does not exist cannot be carried on over stream-json', withTimeout, async () => {
  const seen = await runPrintedTurn(antigravityConversations.greeting.prompt, { conversation: MISSING_CONVERSATION });

  assert.equal(seen.exitCode, 1);
  assert.match(seen.stderr, /No conversation found/);
  assert.equal(seen.result, null);
});

test('it does not start over stream-json on a model the account does not have', withTimeout, async () => {
  const seen = await runPrintedTurn(antigravityConversations.greeting.prompt, { model: 'no-such-model' });

  assert.equal(seen.exitCode, 1);
  assert.match(seen.stderr, /no model "no-such-model"/);
  assert.deepEqual(seen.events, []);
});

test('ending a stream-json turn keeps what was sent', withTimeout, async () => {
  const { longAnswer } = antigravityConversations;
  const stoppedBefore = turnsStopped();
  const seen = await runPrintedTurn(longAnswer.prompt, { stopAfterPieces: 16 });

  assert.equal(seen.result, null);
  assert.equal(seen.stderr, '');
  assert.equal(seen.replyText.trim(), 'Part 1 of what the fake Antigravity explains. Part 2 of what the fake Antigravity explains.');
  assert.deepEqual(said(readTranscript(seen.sessionId)).slice(1), [answered(seen.replyText.trim())]);
  assert.equal(turnsStopped(), stoppedBefore + 1);
});

test('every prompt is noted with the folder its conversation belongs to', withTimeout, async () => {
  const { greeting } = antigravityConversations;
  const seen = await chatOverAcp(greeting.prompt);

  // CloudCLI reads from here which project a conversation it did not start is part of.
  const history = fs
    .readFileSync(path.join(homeDirectory, '.gemini', 'antigravity-cli', 'history.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const { display, workspace } = history.find((entry) => entry.conversationId === seen.sessionId);
  assert.deepEqual({ display, workspace }, { display: greeting.prompt, workspace: projectDirectory });
});

test('a prompt nobody scripted still gets an answer', withTimeout, async () => {
  const seen = await chatOverAcp('What is the weather like?');

  assert.equal(seen.replyText, unscriptedReply('What is the weather like?', 'Antigravity'));
});

test('a command it does not imitate fails with a message that says so', () => {
  const run = spawnSync(fakeAntigravity, ['update'], { encoding: 'utf8', env: environment });

  assert.equal(run.status, 2);
  assert.match(run.stderr, /does not imitate `agy update`/);
});

test('an ACP request it does not imitate fails with a message that says so', withTimeout, async () => {
  const { child, ended } = start(['acp', '--dangerously-skip-permissions=false']);
  child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/load', params: {} })}\n`);
  const { exitCode, stderr } = await ended;

  assert.equal(exitCode, 2);
  assert.match(stderr, /does not imitate `ACP session\/load`/);
});
