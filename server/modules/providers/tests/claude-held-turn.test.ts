import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import {
  abortClaudeSDKSession,
  canTakeOverClaudeSDKSession,
  queryClaudeSDK,
  resolveToolApproval,
  steerClaudeSDKSession,
} from '@/modules/providers/list/claude/claude-runtime.provider.js';
import { TurnNotSentError } from '@/shared/utils.js';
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
  /** Every mode asked of the running process, and how it answers. */
  modes: string[];
  setMode: () => Promise<void>;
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
      modes: [],
      setMode: async () => {},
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
    return Object.assign(iterator, {
      interrupt: async () => {},
      stopTask: async (taskId: string) => { proc.stopped.push(taskId); },
      backgroundTasks: async () => {
        proc.backgrounded.push(proc.stdin.length);
        if (proc.backgroundFails) throw new Error('background tasks are disabled');
        return true;
      },
      setPermissionMode: async (mode: string) => {
        proc.modes.push(mode);
        await proc.setMode();
      },
    });
  };
  return { createQuery, processes };
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 25); });
async function waitFor(condition: () => boolean, attempts = 200): Promise<void> {
  for (let attempt = 0; attempt < attempts && !condition(); attempt += 1) await settle();
  assert.ok(condition(), 'condition never became true');
}

type Send = (command: string, options?: AnyRecord) => { sent: NormalizedMessage[]; done: Promise<unknown>; outcome: Promise<unknown>; resolved: () => boolean; failed: () => boolean };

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
  // Turns that failed without the test asking whether they did.
  const unexpected = new Set<unknown>();
  const send: Send = (command, options = {}) => {
    const sent: NormalizedMessage[] = [];
    let resolved = false;
    let failure: unknown = null;
    const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null };
    const outcome = queryClaudeSDK(command, { sessionId, cwd, ...options }, writer as never, context);
    const done = outcome
      .then(() => { resolved = true; }, (error) => { failure = error; unexpected.add(error); });
    runs.push(done);
    return { sent, done, outcome, resolved: () => resolved, failed: () => { unexpected.delete(failure); return failure !== null; } };
  };
  try {
    await runTest({ sessionId, processes, send });
    processes.forEach((proc) => proc.end());
    await Promise.all(runs);
    assert.deepEqual([...unexpected], []);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

const init = (permissionMode = 'default') => ({ type: 'system', subtype: 'init', session_id: NATIVE_ID, permissionMode });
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
async function holdWithAgent(send: Send, processes: Process[], options: AnyRecord = {}, mode?: string) {
  const first = send('launch an agent', options);
  await waitFor(() => processes[0]?.stdin.length === 1);
  const proc = processes[0];
  proc.emit(init(mode));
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
  ['another model', { model: 'opus' }],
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
    assert.equal(canTakeOverClaudeSDKSession(sessionId, { ...options, model: 'another-model' }), false);
    assert.equal(canTakeOverClaudeSDKSession('no-such-session', options), true, 'no process, nothing to stop');
  });
});

test('work held without a task event counts too: another model may not start a turn unasked', async () => {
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
    assert.equal(canTakeOverClaudeSDKSession(sessionId, { ...options, model: 'another-model' }), false);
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

/** Answers the prompt a tool call of the running process raises. */
async function answerPrompt(
  proc: Process, sent: NormalizedMessage[], toolName: string, input: AnyRecord, decision: AnyRecord,
): Promise<string> {
  const outcome = (proc.options.canUseTool as (name: string, input: AnyRecord, ctx: AnyRecord) => Promise<AnyRecord>)(
    toolName, input, { signal: new AbortController().signal },
  );
  await waitFor(() => sent.some((message) => message.kind === 'permission_request'));
  const request = sent.filter((message) => message.kind === 'permission_request').at(-1);
  resolveToolApproval(String(request?.requestId), decision as never);
  return String((await outcome).behavior);
}

test('a permission remembered from a prompt and withdrawn later is revoked on the running process', async () => {
  await withSession(async ({ processes, send }) => {
    const { first, proc } = await holdWithAgent(send, processes, BASE_OPTIONS);
    const remember = { allow: true, rememberEntry: 'Bash(rm:*)' };
    assert.equal(await answerPrompt(proc, first.sent, 'Bash', { command: 'rm a' }, remember), 'allow');
    assert.equal(await permissionFor(proc, 'Bash', { command: 'rm b' }), 'allow', 'remembered');

    // The settings this turn is sent with no longer list the entry.
    send('next', BASE_OPTIONS);
    await waitFor(() => proc.stdin.length === 2);
    assert.equal(processes.length, 1);
    assert.equal(await permissionFor(proc, 'Bash', { command: 'rm c' }), 'ask');
  });
});

test('a permission remembered from a prompt stays while the settings list it', async () => {
  await withSession(async ({ processes, send }) => {
    const { first, proc } = await holdWithAgent(send, processes, BASE_OPTIONS);
    await answerPrompt(proc, first.sent, 'Bash', { command: 'rm a' }, { allow: true, rememberEntry: 'Bash(rm:*)' });

    send('next', { ...BASE_OPTIONS, toolsSettings: { allowedTools: ['Read', 'Bash(rm:*)'] } });
    await waitFor(() => proc.stdin.length === 2);
    assert.equal(await permissionFor(proc, 'Bash', { command: 'rm c' }), 'allow');
  });
});

const PLAN_OPTIONS = { ...BASE_OPTIONS, permissionMode: 'plan' };
/** What the CLI reports when its permission mode changes. */
const modeChanged = (permissionMode: string) => ({
  type: 'system', subtype: 'status', status: null, permissionMode, session_id: NATIVE_ID,
});

/** A held process launched in plan mode that left it because the user approved the plan. */
async function holdAfterApprovedPlan(send: Send, processes: Process[]) {
  const { proc } = await holdWithAgent(send, processes, PLAN_OPTIONS, 'plan');
  proc.emit(modeChanged('default'));
  await settle();
  return proc;
}

test('a plan turn taken over after an approved plan puts the process back into plan mode first', async () => {
  await withSession(async ({ processes, send }) => {
    // The composer is still on plan mode.
    const proc = await holdAfterApprovedPlan(send, processes);
    let modesWhenRead: string[] | null = null;
    const push = proc.stdin.push.bind(proc.stdin);
    proc.stdin.push = (...messages) => { modesWhenRead ??= [...proc.modes]; return push(...messages); };

    send('plan the next part', PLAN_OPTIONS);
    await waitFor(() => proc.stdin.length === 2);
    assert.equal(processes.length, 1);
    assert.deepEqual(modesWhenRead, ['plan'], 'the mode is set before the message is read');
  });
});

test('a turn is put back into the mode the settings gave the process at launch', async () => {
  await withSession(async ({ processes, send }) => {
    const { proc } = await holdWithAgent(send, processes, BASE_OPTIONS, 'acceptEdits');
    // Claude entered plan mode on its own.
    proc.emit(modeChanged('plan'));
    await settle();

    send('go on', BASE_OPTIONS);
    await waitFor(() => proc.stdin.length === 2);
    assert.deepEqual(proc.modes, ['acceptEdits']);
  });
});

test('a process still in its launch mode is not asked to change it', async () => {
  await withSession(async ({ processes, send }) => {
    const { proc } = await holdWithAgent(send, processes, PLAN_OPTIONS, 'plan');
    proc.setMode = async () => { throw new Error('not needed'); };

    send('plan the next part', PLAN_OPTIONS);
    await waitFor(() => proc.stdin.length === 2);
    assert.deepEqual(proc.modes, []);
  });
});

test('a turn stopped while the permission mode is being restored does not start a process of its own', async () => {
  await withSession(async ({ sessionId, processes, send }) => {
    const proc = await holdAfterApprovedPlan(send, processes);
    let answer: () => void = () => {};
    proc.setMode = () => new Promise<void>((resolve) => { answer = resolve; });

    const second = send('plan the next part', PLAN_OPTIONS);
    await waitFor(() => proc.modes.length === 1);
    assert.equal(await abortClaudeSDKSession(sessionId), true);
    answer();
    await waitFor(() => second.resolved());
    assert.equal(processes.length, 1);
    assert.equal(proc.stdin.length, 1, 'the stopped message is not written either');
  });
});

/** The turn is given up with a message, and the process keeps its agent. */
async function assertNotSent(turn: ReturnType<Send>, proc: Process, processes: Process[], attempts?: number) {
  await waitFor(() => turn.failed(), attempts);
  assert.ok(turn.sent.some((message) => message.kind === 'error' && /not sent/i.test(String(message.content))));
  assert.equal(processes.length, 1);
  assert.equal(proc.stdin.length, 1);
  assert.equal(proc.released(), false, 'the agent keeps its process');
}

test('a process that refuses the permission mode costs neither the agent nor the next try', async () => {
  await withSession(async ({ processes, send }) => {
    const proc = await holdAfterApprovedPlan(send, processes);
    proc.setMode = async () => { throw new Error('mode refused'); };
    await assertNotSent(send('plan the next part', PLAN_OPTIONS), proc, processes);

    proc.setMode = async () => {};
    send('plan the next part', PLAN_OPTIONS);
    await waitFor(() => proc.stdin.length === 2);
    assert.equal(processes.length, 1);
  });
});

test('after a refused permission mode the background work reports to the refused turn\'s writer', async () => {
  await withSession(async ({ processes, send }) => {
    const proc = await holdAfterApprovedPlan(send, processes);
    proc.setMode = async () => { throw new Error('mode refused'); };
    const turn = send('plan the next part', PLAN_OPTIONS);
    await assertNotSent(turn, proc, processes);

    // A tab that subscribes now is attached to the session's newest run, the refused one.
    proc.emit(text('the agent is back'));
    await waitFor(() => JSON.stringify(turn.sent).includes('the agent is back'));
    assert.equal(await answerPrompt(proc, turn.sent, 'Bash', { command: 'make' }, { allow: false }), 'deny');
    assert.equal(turn.sent.some((message) => message.kind === 'complete'), false, 'its run ends it, once');
  });
});

test('a hold that ends while the permission mode is refused leaves nothing to stop: a new process takes the turn', async () => {
  await withSession(async ({ processes, send }) => {
    const proc = await holdAfterApprovedPlan(send, processes);
    let refuse: () => void = () => {};
    proc.setMode = () => new Promise<void>((_resolve, reject) => { refuse = () => reject(new Error('mode refused')); });

    send('plan the next part', PLAN_OPTIONS);
    await waitFor(() => proc.modes.length === 1);
    // The user stops the last agent meanwhile.
    proc.emit({ ...taskDone(), status: 'stopped' });
    await waitFor(() => proc.released());
    refuse();
    await waitFor(() => processes[1]?.stdin.length === 1);
    assert.deepEqual(proc.stopped, [], 'no work was stopped for it');
    assert.equal(proc.stdin.length, 1);
    assert.equal(processes[1].options.permissionMode, 'plan');
  });
});

test('after a refused permission mode an unattended turn is told to wait until the process is back in it', async () => {
  await withSession(async ({ sessionId, processes, send }) => {
    const proc = await holdAfterApprovedPlan(send, processes);
    const options = { ...PLAN_OPTIONS, cwd: proc.options.cwd, sessionId };
    assert.equal(canTakeOverClaudeSDKSession(sessionId, options), true);
    proc.setMode = async () => { throw new Error('mode refused'); };
    const turn = send('plan the next part', PLAN_OPTIONS);
    await assertNotSent(turn, proc, processes);
    await assert.rejects(turn.outcome, TurnNotSentError);
    assert.equal(canTakeOverClaudeSDKSession(sessionId, options), false);

    proc.emit(modeChanged('plan'));
    await settle();
    assert.equal(canTakeOverClaudeSDKSession(sessionId, options), true);
  });
});

test('a process that never answers the permission mode does not keep the turn waiting', async () => {
  await withSession(async ({ processes, send }) => {
    const proc = await holdAfterApprovedPlan(send, processes);
    proc.setMode = () => new Promise<void>(() => {});
    await assertNotSent(send('plan the next part', PLAN_OPTIONS), proc, processes, 400);
  });
});

test('a turn taken over while the finished agent reports back does not hold the process afterwards', async () => {
  await withSession(async ({ processes, send }) => {
    const { proc } = await holdWithAgent(send, processes);
    // The last agent is done; its follow-up turn is still going.
    proc.emit(taskDone());
    proc.emit(init());
    proc.emit(text('agent reported'));
    await settle();

    const second = send('thanks, and now?');
    await waitFor(() => proc.stdin.length === 2);
    proc.emit(result());
    proc.emit(init());
    proc.emit(echo(proc.stdin[1]));
    proc.emit(result());
    await waitFor(() => second.resolved());
    await settle();
    assert.equal(proc.released(), true, 'nothing is outstanding');
  });
});
