import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import {
  canTakeOverClaudeSDKSession,
  queryClaudeSDK,
  steerClaudeSDKSession,
} from '@/modules/providers/list/claude/claude-runtime.provider.js';
import type { AnyRecord, NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

/**
 * Two ways a message used to be held up by, or to destroy, running subagents:
 * a steered message waited for the foreground agent to return, and the first
 * message after a turn stopped every background task by replacing the process.
 */

const NATIVE_ID = 'native-held-session';
const STEER_ID = '1c6d4a9f-7e2b-4d3c-8f80-2b3c4d5e6f70';
let sessionCounter = 0;

type Process = {
  emit: (message: Record<string, unknown>) => void;
  end: () => void;
  released: () => boolean;
  stdin: AnyRecord[];
  stopped: string[];
  /** stdin length at each `backgroundTasks()` call. */
  backgrounded: number[];
  backgroundFails: boolean;
  /** Each `setModel()` call's argument, in order. */
  models: Array<string | undefined>;
  setModelFails: boolean;
  /** When set, the query has no `setModel` at all. */
  setModelMissing: boolean;
  /** The options the process was started with; `canUseTool` is the live permission check. */
  options: AnyRecord;
};

function createProcesses() {
  const processes: Process[] = [];
  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt, options }) => {
    const queue: Array<Record<string, unknown> | null> = [];
    let wake: (() => void) | null = null;
    let released = false;
    const proc: Process = {
      emit: (message) => { queue.push(message); wake?.(); },
      end: () => { queue.push(null); wake?.(); },
      released: () => released,
      stdin: [],
      stopped: [],
      backgrounded: [],
      backgroundFails: false,
      models: [],
      setModelFails: false,
      setModelMissing: false,
      options,
    };
    processes.push(proc);
    void (async () => {
      for await (const message of prompt) proc.stdin.push(message as AnyRecord);
      released = true;
    })();
    const iterator = (async function* () {
      for (;;) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => { wake = resolve; });
          wake = null;
          continue;
        }
        const next = queue.shift();
        if (next === null || next === undefined) return;
        yield next;
      }
    })();
    const setModel = async (model?: string) => {
      if (proc.setModelFails) throw new Error('model switch refused');
      proc.models.push(model);
    };
    const query = Object.assign(iterator, {
      interrupt: async () => {},
      stopTask: async (taskId: string) => { proc.stopped.push(taskId); },
      backgroundTasks: async () => {
        proc.backgrounded.push(proc.stdin.length);
        if (proc.backgroundFails) throw new Error('background tasks are disabled');
        return true;
      },
    });
    Object.defineProperty(query, 'setModel', { get: () => (proc.setModelMissing ? undefined : setModel) });
    return query;
  };
  return { createQuery, processes };
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 25); });
async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) await settle();
  assert.ok(condition(), 'condition never became true');
}

type Send = (command: string, options?: AnyRecord) => { sent: NormalizedMessage[]; done: Promise<unknown>; resolved: () => boolean };

async function withSession(
  runTest: (session: { sessionId: string; processes: Process[]; send: Send }) => Promise<void>,
): Promise<void> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-held-turn-'));
  sessionCounter += 1;
  const sessionId = `app-held-turn-${sessionCounter}`;
  const { createQuery, processes } = createProcesses();
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, id) => sessions.normalizeMessage(raw, id),
    isProviderInstalled: async () => true,
    createQuery,
  };
  const runs: Promise<unknown>[] = [];
  const send: Send = (command, options = {}) => {
    const sent: NormalizedMessage[] = [];
    let resolved = false;
    const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null };
    const done = queryClaudeSDK(command, { sessionId, cwd, ...options }, writer as never, context)
      .then(() => { resolved = true; });
    runs.push(done);
    return { sent, done, resolved: () => resolved };
  };
  try {
    await runTest({ sessionId, processes, send });
    processes.forEach((proc) => proc.end());
    await Promise.all(runs);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

const init = () => ({ type: 'system', subtype: 'init', session_id: NATIVE_ID });
const agentCall = () => ({
  type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_a', name: 'Agent', input: { prompt: 'dig' } }] },
});
const text = (value: string) => ({
  type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'text', text: value }] },
});
const taskStarted = () => ({
  type: 'system', subtype: 'task_started', session_id: NATIVE_ID, task_id: 'a1', tool_use_id: 'toolu_a', description: 'dig', task_type: 'local_agent',
});
const taskDone = () => ({
  type: 'system', subtype: 'task_notification', session_id: NATIVE_ID, task_id: 'a1', tool_use_id: 'toolu_a', status: 'completed', summary: 'done', output_file: '',
});
const echo = (message: AnyRecord) => ({
  type: 'user', session_id: NATIVE_ID, parent_tool_use_id: null, isReplay: true, uuid: message.uuid, message: message.message,
});
const result = () => ({ type: 'result', subtype: 'success', session_id: NATIVE_ID, result: 'ok', duration_ms: 1, num_turns: 1 });

const completes = (sent: NormalizedMessage[]) => sent.filter((message) => message.kind === 'complete').length;
const says = (sent: NormalizedMessage[], value: string) => sent.some((message) => message.content === value);

/** Starts a turn that leaves one background agent running and its process held. */
async function holdWithAgent(send: Send, processes: Process[], options: AnyRecord = {}) {
  const first = send('launch an agent', options);
  await waitFor(() => processes[0]?.stdin.length === 1);
  const proc = processes[0];
  proc.emit(init());
  proc.emit(agentCall());
  proc.emit(taskStarted());
  proc.emit(result());
  await waitFor(() => completes(first.sent) === 1);
  assert.equal(proc.released(), false);
  return { first, proc };
}

test('steering moves what the turn is waiting on to the background, after writing the message', async () => {
  await withSession(async ({ sessionId, processes, send }) => {
    send('run a foreground agent');
    await waitFor(() => processes[0]?.stdin.length === 1);
    processes[0].emit(init());
    processes[0].emit(agentCall());
    processes[0].emit(taskStarted());
    await settle();

    assert.equal(await steerClaudeSDKSession(sessionId, 'status?', { messageId: STEER_ID }), true);
    await waitFor(() => processes[0].backgrounded.length === 1);
    assert.deepEqual(processes[0].backgrounded, [2], 'the message is on stdin before the turn is freed to read it');
  });
});

test('a steer still counts when background tasks are unavailable', async () => {
  await withSession(async ({ sessionId, processes, send }) => {
    send('run a command');
    await waitFor(() => processes[0]?.stdin.length === 1);
    processes[0].backgroundFails = true;
    processes[0].emit(init());
    await settle();

    assert.equal(await steerClaudeSDKSession(sessionId, 'status?', { messageId: STEER_ID }), true);
    await waitFor(() => processes[0].backgrounded.length === 1);
    assert.equal(processes[0].stdin.length, 2);
  });
});

test('a message sent while a background agent runs goes to the same process', async () => {
  await withSession(async ({ processes, send }) => {
    const { first, proc } = await holdWithAgent(send, processes);

    const second = send('how far is it?');
    await waitFor(() => proc.stdin.length === 2);
    assert.equal(processes.length, 1, 'no second process');
    assert.deepEqual(proc.stopped, [], 'the agent is not stopped');
    assert.deepEqual(proc.stdin[1].message, { role: 'user', content: 'how far is it?' });

    proc.emit(init());
    proc.emit(echo(proc.stdin[1]));
    proc.emit(text('still digging'));
    proc.emit(result());
    await waitFor(() => second.resolved());

    assert.ok(says(second.sent, 'still digging'), 'the answer reaches the new run');
    assert.ok(!says(first.sent, 'still digging'));
    assert.ok(!second.sent.some((message) => message.kind === 'text' && message.role === 'user'), 'the prompt is not shown twice');
    assert.equal(completes(second.sent), 1);
    assert.equal(proc.released(), false, 'the agent is still running');

    // The agent reports back: its follow-up turn lets the process go.
    proc.emit(taskDone());
    proc.emit(init());
    proc.emit(text('found it'));
    proc.emit(result());
    await waitFor(() => proc.released());
    assert.ok(says(second.sent, 'found it'));
  });
});

test('the result of a follow-up turn already under way does not end the new run', async () => {
  await withSession(async ({ processes, send }) => {
    const { proc } = await holdWithAgent(send, processes);
    proc.emit(init());
    proc.emit(text('agent reported'));
    await settle();

    const second = send('and now?');
    await waitFor(() => proc.stdin.length === 2);
    proc.emit(result());
    await settle();
    assert.equal(completes(second.sent), 0);
    assert.equal(second.resolved(), false);

    proc.emit(init());
    proc.emit(echo(proc.stdin[1]));
    proc.emit(result());
    await waitFor(() => second.resolved());
    assert.equal(completes(second.sent), 1);
  });
});

test('a process that dies under a taken-over turn ends that run', async () => {
  await withSession(async ({ processes, send }) => {
    const { proc } = await holdWithAgent(send, processes);
    const second = send('still there?');
    await waitFor(() => proc.stdin.length === 2);

    proc.end();
    await waitFor(() => second.resolved());
    assert.equal(completes(second.sent), 1);
  });
});

const BASE_OPTIONS = { model: 'sonnet', toolsSettings: { allowedTools: ['Read'] } };

for (const [name, change] of [
  ['another permission mode', { permissionMode: 'plan' }],
  ['an edited message', { resumeAnchorId: 'row-1' }],
  ['a withdrawn tool permission', { toolsSettings: { allowedTools: [] } }],
] as const) {
  test(`${name} still starts a new process`, async () => {
    await withSession(async ({ processes, send }) => {
      const { proc } = await holdWithAgent(send, processes, BASE_OPTIONS);
      send('next', { ...BASE_OPTIONS, ...change });

      await waitFor(() => processes.length === 2);
      assert.deepEqual(proc.stopped, ['a1']);
      assert.equal(proc.stdin.length, 1);
    });
  });
}

test('another model switches the held process instead of replacing it', async () => {
  await withSession(async ({ processes, send }) => {
    const { proc } = await holdWithAgent(send, processes, BASE_OPTIONS);
    send('next', { ...BASE_OPTIONS, model: 'opus' });

    await waitFor(() => proc.stdin.length === 2);
    assert.equal(processes.length, 1, 'no second process');
    assert.deepEqual(proc.stopped, [], 'the agent is not stopped');
    assert.deepEqual(proc.models, ['opus']);
  });
});

test('switching back to the launch model switches the live process again', async () => {
  await withSession(async ({ processes, send }) => {
    const { proc } = await holdWithAgent(send, processes, BASE_OPTIONS);
    const second = send('on opus', { ...BASE_OPTIONS, model: 'opus' });
    await waitFor(() => proc.stdin.length === 2);
    proc.emit(init());
    proc.emit(echo(proc.stdin[1]));
    proc.emit(result());
    await waitFor(() => second.resolved());

    send('back on sonnet', BASE_OPTIONS);
    await waitFor(() => proc.stdin.length === 3);
    assert.deepEqual(proc.models, ['opus', 'sonnet']);
    assert.equal(processes.length, 1);
  });
});

test('the same model asks for no switch', async () => {
  await withSession(async ({ processes, send }) => {
    const { proc } = await holdWithAgent(send, processes, BASE_OPTIONS);
    send('next', BASE_OPTIONS);
    await waitFor(() => proc.stdin.length === 2);
    assert.deepEqual(proc.models, []);
  });
});

test('a refused model switch keeps the turn on the held process and the agent running', async () => {
  await withSession(async ({ processes, send }) => {
    const { proc } = await holdWithAgent(send, processes, BASE_OPTIONS);
    proc.setModelFails = true;
    send('next', { ...BASE_OPTIONS, model: 'opus' });

    await waitFor(() => proc.stdin.length === 2);
    assert.equal(processes.length, 1, 'no second process');
    assert.deepEqual(proc.stopped, [], 'the agent is not stopped');
  });
});

test('a query without setModel counts as a refused switch, and a later turn tries again', async () => {
  await withSession(async ({ processes, send }) => {
    const { proc } = await holdWithAgent(send, processes, BASE_OPTIONS);
    proc.setModelMissing = true;
    const second = send('next', { ...BASE_OPTIONS, model: 'opus' });
    await waitFor(() => proc.stdin.length === 2);
    proc.emit(init());
    proc.emit(echo(proc.stdin[1]));
    proc.emit(result());
    await waitFor(() => second.resolved());

    proc.setModelMissing = false;
    send('again', { ...BASE_OPTIONS, model: 'opus' });
    await waitFor(() => proc.stdin.length === 3);
    assert.deepEqual(proc.models, ['opus'], 'the process was never marked as switched');
  });
});

test('a model whose effort would resolve differently still starts a new process', async () => {
  await withSession(async ({ processes, send }) => {
    // xhigh exists on sonnet and not on the default model, so the default model
    // launched fresh would run without it.
    const launched = { ...BASE_OPTIONS, effort: 'xhigh' };
    const { proc } = await holdWithAgent(send, processes, launched);
    send('next', { ...launched, model: 'default' });

    await waitFor(() => processes.length === 2);
    assert.deepEqual(proc.stopped, ['a1']);
    assert.deepEqual(proc.models, []);
  });
});

test('a model with the same resolved effort switches live', async () => {
  await withSession(async ({ processes, send }) => {
    const launched = { ...BASE_OPTIONS, effort: 'xhigh' };
    const { proc } = await holdWithAgent(send, processes, launched);
    send('next', { ...launched, model: 'opus' });

    await waitFor(() => proc.stdin.length === 2);
    assert.equal(processes.length, 1);
    assert.deepEqual(proc.models, ['opus']);
  });
});

test('a steered message that names another model switches the running turn', async () => {
  await withSession(async ({ sessionId, processes, send }) => {
    send('run a foreground agent', BASE_OPTIONS);
    await waitFor(() => processes[0]?.stdin.length === 1);
    processes[0].emit(init());
    processes[0].emit(agentCall());
    processes[0].emit(taskStarted());
    await settle();

    assert.equal(await steerClaudeSDKSession(sessionId, 'carry on, on opus', { messageId: STEER_ID, model: 'opus' }), true);
    assert.deepEqual(processes[0].models, ['opus']);
    await waitFor(() => processes[0].stdin.length === 2);
  });
});

test('a steered message without a model leaves the model alone', async () => {
  await withSession(async ({ sessionId, processes, send }) => {
    send('run a foreground agent', BASE_OPTIONS);
    await waitFor(() => processes[0]?.stdin.length === 1);
    processes[0].emit(init());
    await settle();

    assert.equal(await steerClaudeSDKSession(sessionId, 'status?', { messageId: STEER_ID }), true);
    assert.deepEqual(processes[0].models, []);
  });
});

test('a tool permission added meanwhile does not cost the running agent', async () => {
  await withSession(async ({ processes, send }) => {
    const { proc } = await holdWithAgent(send, processes, BASE_OPTIONS);
    send('next', { ...BASE_OPTIONS, toolsSettings: { allowedTools: ['Read', 'Bash(ls:*)'] } });

    await waitFor(() => proc.stdin.length === 2);
    assert.equal(processes.length, 1);
    assert.deepEqual(proc.stopped, []);
  });
});

/** What the running process does with a tool call: `allow`, or `ask` when the user would be prompted. */
async function permissionFor(proc: Process, toolName: string, input: AnyRecord): Promise<string> {
  const abort = new AbortController();
  const decision = (proc.options.canUseTool as (name: string, input: AnyRecord, ctx: AnyRecord) => Promise<AnyRecord>)(
    toolName, input, { signal: abort.signal },
  );
  const outcome = await Promise.race([decision, settle().then(() => null)]);
  if (outcome) return String(outcome.behavior);
  abort.abort();
  await decision;
  return 'ask';
}

test('a tool permission added on takeover and withdrawn later is revoked on the running process', async () => {
  await withSession(async ({ processes, send }) => {
    const { proc } = await holdWithAgent(send, processes, BASE_OPTIONS);
    assert.equal(await permissionFor(proc, 'Bash', { command: 'ls -la' }), 'ask', 'not allowed at launch');

    // Taken over with Bash allowed: the running process honours it.
    const second = send('next', { ...BASE_OPTIONS, toolsSettings: { allowedTools: ['Read', 'Bash(ls:*)'] } });
    await waitFor(() => proc.stdin.length === 2);
    proc.emit(init());
    proc.emit(echo(proc.stdin[1]));
    proc.emit(result());
    await waitFor(() => second.resolved());
    assert.equal(await permissionFor(proc, 'Bash', { command: 'ls -la' }), 'allow');

    // The next turn withdraws it. The process still takes the turn, and the permission is gone.
    const third = send('again', BASE_OPTIONS);
    await waitFor(() => proc.stdin.length === 3);
    assert.equal(processes.length, 1, 'the process is still reused');
    assert.equal(await permissionFor(proc, 'Bash', { command: 'ls -la' }), 'ask', 'the withdrawn permission no longer applies');
    assert.equal(await permissionFor(proc, 'Read', { file_path: '/x' }), 'allow', 'what was always allowed stays');
    void third;
  });
});

test('asked ahead, the held process says whether it would take a turn without costing the agent', async () => {
  await withSession(async ({ sessionId, processes, send }) => {
    await holdWithAgent(send, processes, BASE_OPTIONS);
    const options = { ...BASE_OPTIONS, cwd: processes[0].options.cwd, sessionId };

    assert.equal(canTakeOverClaudeSDKSession(sessionId, options), true);
    assert.equal(canTakeOverClaudeSDKSession(sessionId, { ...options, model: 'another-model' }), true, 'a model is switched live');
    assert.equal(canTakeOverClaudeSDKSession(sessionId, { ...options, permissionMode: 'plan' }), false);
    assert.equal(canTakeOverClaudeSDKSession('no-such-session', options), true, 'no process, nothing to stop');
  });
});

test('work held without a task event counts too: another permission mode may not start a turn unasked', async () => {
  await withSession(async ({ sessionId, processes, send }) => {
    const first = send('watch the log', BASE_OPTIONS);
    await waitFor(() => processes[0]?.stdin.length === 1);
    const proc = processes[0];
    proc.emit(init());
    // A Monitor keeps the process open and never reports a task.
    proc.emit({
      type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_m', name: 'Monitor', input: { command: 'tail -f x' } }] },
    });
    proc.emit(result());
    await waitFor(() => completes(first.sent) === 1);
    assert.equal(proc.released(), false);

    const options = { ...BASE_OPTIONS, cwd: proc.options.cwd, sessionId };
    assert.equal(canTakeOverClaudeSDKSession(sessionId, options), true);
    assert.equal(canTakeOverClaudeSDKSession(sessionId, { ...options, permissionMode: 'plan' }), false);
  });
});

test('a hold inherited from work without task events survives a taken-over turn that runs an agent', async () => {
  await withSession(async ({ processes, send }) => {
    const first = send('watch the log', BASE_OPTIONS);
    await waitFor(() => processes[0]?.stdin.length === 1);
    const proc = processes[0];
    proc.emit(init());
    proc.emit({
      type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_m', name: 'Monitor', input: { command: 'tail -f x' } }] },
    });
    proc.emit(result());
    await waitFor(() => completes(first.sent) === 1);

    const second = send('and check the build', BASE_OPTIONS);
    await waitFor(() => proc.stdin.length === 2);
    proc.emit(echo(proc.stdin[1]));
    proc.emit(agentCall());
    proc.emit(taskStarted());
    proc.emit(taskDone());
    proc.emit(result());
    await waitFor(() => second.resolved());

    assert.equal(proc.released(), false, 'the monitor still needs the process');
  });
});
