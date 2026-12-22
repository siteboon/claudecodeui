import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { AcpJsonRpcClient } from '@/modules/providers/acp/acp-json-rpc.client.js';
import {
  acpTranscript,
  createAcpRuntime,
  normalizeAcpUpdate,
  type AcpProviderPreset,
} from '@/modules/providers/acp/acp-runtime.js';
import {
  antigravityPreset,
  resolveAntigravityBinary,
} from '@/modules/providers/list/antigravity/antigravity-preset.js';
import { AcpSessionsProvider } from '@/modules/providers/acp/acp-sessions.provider.js';
import type { NormalizedMessage, ProviderRuntimeContext, ProviderRuntimeWriter } from '@/shared/types.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/antigravity-acp.ndjson', import.meta.url));
const HISTORY_FIXTURE = fileURLToPath(new URL('./fixtures/antigravity-acp-history.jsonl', import.meta.url));

function fakeChild() {
  const child = new EventEmitter() as ChildProcess;
  Object.assign(child, {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  return child;
}

type RpcFrame = {
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
};

function scriptedChild(onFrame: (frame: RpcFrame, control: {
  send(frame: RpcFrame): void;
  exit(code: number | null, signal?: NodeJS.Signals | null): void;
}) => void) {
  const child = fakeChild();
  let killed = false;
  const send = (frame: RpcFrame) => (child.stdout as PassThrough).write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
  const exit = (code: number | null, signal: NodeJS.Signals | null = null) => {
    if (killed) return;
    killed = true;
    child.emit('exit', code, signal);
  };
  Object.defineProperty(child, 'killed', { get: () => killed });
  Object.assign(child, { kill: () => { exit(0); return true; } });
  let input = '';
  child.stdin!.on('data', (chunk) => {
    input += String(chunk);
    while (input.includes('\n')) {
      const newline = input.indexOf('\n');
      const line = input.slice(0, newline);
      input = input.slice(newline + 1);
      if (line) onFrame(JSON.parse(line) as RpcFrame, { send, exit });
    }
  });
  return { child, send, exit };
}

const runtimeContext = {
  resolveProviderSessionId: () => null,
  resolveResumeModel: async () => undefined,
  getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'default' }),
  normalizeMessage: () => [],
  isProviderInstalled: async () => true,
} satisfies ProviderRuntimeContext;

function collectingWriter() {
  const messages: NormalizedMessage[] = [];
  const writer: ProviderRuntimeWriter = { send: (message) => messages.push(message as NormalizedMessage) };
  return { messages, writer };
}

const waitFor = async (condition: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for ACP test condition');
};

test('ACP JSON-RPC client correlates responses and exposes agent requests', async () => {
  const child = fakeChild();
  const client = new AcpJsonRpcClient(child);
  const outbound: string[] = [];
  const stdout = child.stdout as PassThrough;
  child.stdin!.on('data', (chunk) => outbound.push(String(chunk)));

  const resultPromise = client.call('initialize', { protocolVersion: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  const request = JSON.parse(outbound.join('').trim()) as { id: number };
  stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { ok: true } })}\n`);
  assert.deepEqual(await resultPromise, { ok: true });

  const incoming = new Promise((resolve) => client.once('request', resolve));
  stdout.write('{"jsonrpc":"2.0","id":9,"method":"session/request_permission","params":{}}\n');
  assert.equal((await incoming as { method: string }).method, 'session/request_permission');
  client.close();
});

test('recorded Antigravity ACP frames normalize into CloudCLI events', async () => {
  const frames = (await readFile(FIXTURE, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const updates = frames
    .filter((frame) => frame.method === 'session/update')
    .flatMap((frame) => normalizeAcpUpdate('antigravity', 'app-session', frame.params.update));

  assert.deepEqual(updates.map((event) => event.kind), [
    'thinking', 'tool_use', 'tool_use', 'tool_result', 'stream_delta', 'status', 'status',
  ]);
  assert.equal(updates[1]?.toolName, 'Run write_file?');
  // The completion first settles the card's status, then carries the result.
  assert.equal(updates[2]?.status, 'completed');
  assert.equal(updates[3]?.content, '{"path":"notes.txt"}');
  assert.equal(updates[3]?.isError, false);
  assert.deepEqual(updates[3]?.toolUseResult, { path: 'notes.txt' });
  assert.deepEqual(updates[5]?.tokenBudget, {
    used: 4096,
    total: 1048576,
  });
});

test('ACP tool updates emit results at completion and only input-bearing live updates before it', () => {
  assert.deepEqual(normalizeAcpUpdate('antigravity', 'app-session', {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tool-1',
    status: 'in_progress',
  }), []);

  const [inputUpdate] = normalizeAcpUpdate('antigravity', 'app-session', {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tool-1',
    status: 'in_progress',
    rawInput: { path: 'README.md' },
  });
  assert.equal(inputUpdate?.kind, 'tool_use');
  assert.deepEqual(inputUpdate?.toolInput, { path: 'README.md' });
  assert.equal('toolName' in inputUpdate!, false);
  assert.equal('content' in inputUpdate!, false);
  assert.equal('isError' in inputUpdate!, false);
  assert.equal('toolUseResult' in inputUpdate!, false);

  const [settle, result] = normalizeAcpUpdate('antigravity', 'app-session', {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tool-1',
    status: 'completed',
  });
  assert.equal(settle?.kind, 'tool_use');
  assert.equal(settle?.toolId, 'tool-1');
  assert.equal(settle?.status, 'completed');
  assert.equal('toolName' in settle!, false);
  assert.equal(result?.kind, 'tool_result');
  assert.equal(result?.content, '');
  assert.equal(result?.isError, false);
});

test('Antigravity history upgrades legacy tool results and preserves current tool results', async () => {
  const result = await new AcpSessionsProvider('antigravity').fetchHistory('app-session', {
    transcriptPath: HISTORY_FIXTURE,
  });
  const toolResults = result.messages.filter((message) => message.kind === 'tool_result');
  const toolUses = result.messages.filter((message) => message.kind === 'tool_use');

  assert.equal(toolUses.length, 2);
  assert.deepEqual(toolUses[0]?.toolInput, { command: 'final' });
  // The legacy card last said in_progress; its failed result settles it.
  assert.equal(toolUses[0]?.status, 'failed');

  assert.deepEqual(toolResults.map((message) => ({
    content: message.content,
    isError: message.isError,
    toolUseResult: message.toolUseResult,
  })), [
    { content: 'legacy output', isError: true, toolUseResult: { exitCode: 1 } },
    { content: 'current output', isError: false, toolUseResult: { exitCode: 0 } },
  ]);
});

test('Antigravity permission modes map to ACP modes without a yolo mode', () => {
  assert.deepEqual(antigravityPreset.mapPermissionMode?.('default'), { modeId: 'default', autoApprove: false });
  assert.deepEqual(antigravityPreset.mapPermissionMode?.('acceptEdits'), { modeId: 'accept-edits', autoApprove: false });
  assert.deepEqual(antigravityPreset.mapPermissionMode?.('plan'), { modeId: 'plan', autoApprove: false });
  assert.deepEqual(antigravityPreset.mapPermissionMode?.('bypassPermissions'), { modeId: 'default', autoApprove: true });
  assert.deepEqual(antigravityPreset.mapConfigOptions?.('gemini-4-hydrogen-xhigh', undefined), {
    model: 'gemini-4-hydrogen', effort: 'xhigh',
  });
  assert.deepEqual(antigravityPreset.mapConfigOptions?.('gemini-4-hydrogen-high', 'low'), {
    model: 'gemini-4-hydrogen', effort: 'low',
  });
});

test('Antigravity binary resolution falls back from environment to PATH to the user install', () => {
  const pathBinaryName = process.platform === 'win32' ? 'agy.exe' : 'agy';
  const executablePaths = new Set([
    path.join('/service-bin', pathBinaryName),
    path.join('/user-home', '.local', 'bin', 'agy'),
  ]);
  const isExecutable = (filePath: string) => executablePaths.has(filePath);

  assert.equal(resolveAntigravityBinary({
    env: { ANTIGRAVITY_BINARY_PATH: '/configured/agy', AGY_BINARY_PATH: '/legacy/agy', PATH: '/service-bin' },
    homeDirectory: '/user-home', isExecutable,
  }), '/configured/agy');
  assert.equal(resolveAntigravityBinary({
    env: { AGY_BINARY_PATH: '/legacy/agy', PATH: '/service-bin' },
    homeDirectory: '/user-home', isExecutable,
  }), '/legacy/agy');
  assert.equal(resolveAntigravityBinary({
    env: { PATH: `/missing${path.delimiter}/service-bin` },
    homeDirectory: '/user-home', isExecutable,
  }), path.join('/service-bin', pathBinaryName));
  assert.equal(resolveAntigravityBinary({
    env: { PATH: '/missing' },
    homeDirectory: '/user-home', isExecutable,
  }), path.join('/user-home', '.local', 'bin', 'agy'));
});

test('generic ACP runtime skips optional mode and config methods when the agent advertises neither', async () => {
  const methods: string[] = [];
  const sessionId = `minimal-${Date.now()}`;
  const scripted = scriptedChild((frame, { send }) => {
    if (!frame.method) return;
    methods.push(frame.method);
    if (frame.method === 'initialize') send({ id: frame.id, result: { protocolVersion: 1 } });
    if (frame.method === 'session/new') send({ id: frame.id, result: { sessionId } });
    if (frame.method === 'session/prompt') send({ id: frame.id, result: { stopReason: 'end_turn' } });
  });
  const preset: AcpProviderPreset = {
    provider: 'antigravity', command: () => 'fake-acp', args: [],
    spawnProcess: () => scripted.child,
  };
  const { messages, writer } = collectingWriter();
  try {
    await createAcpRuntime(preset).run('hello', { sessionId: 'app-minimal', cwd: process.cwd() }, writer, runtimeContext);
    assert.deepEqual(methods, ['initialize', 'session/new', 'session/prompt']);
    assert.equal(messages.find((message) => message.kind === 'complete')?.exitCode, 0);
  } finally {
    await rm(acpTranscript.path(sessionId), { force: true });
  }
});

test('ACP process exit interrupts post-settle continuation and completes with failure', async () => {
  const sessionId = `exit-${Date.now()}`;
  const scripted = scriptedChild((frame, { send, exit }) => {
    if (frame.method === 'initialize') send({ id: frame.id, result: { protocolVersion: 1 } });
    if (frame.method === 'session/new') send({ id: frame.id, result: { sessionId } });
    if (frame.method === 'session/prompt') {
      send({ method: 'session/update', params: { sessionId, update: {
        sessionUpdate: 'tool_call', toolCallId: 'background-1', title: 'Background command', status: 'in_progress',
      } } });
      send({ id: frame.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2 } } });
      setImmediate(() => exit(17));
    }
  });
  const preset: AcpProviderPreset = {
    provider: 'antigravity', command: () => 'fake-acp', args: [],
    spawnProcess: () => scripted.child,
  };
  const { messages, writer } = collectingWriter();
  try {
    await assert.rejects(
      createAcpRuntime(preset).run('wait', { sessionId: 'app-exit', cwd: process.cwd() }, writer, runtimeContext),
      /ACP process exited \(17\)/,
    );
    assert.equal(messages.find((message) => message.kind === 'complete')?.exitCode, 1);
  } finally {
    await rm(acpTranscript.path(sessionId), { force: true });
  }
});

test('default ACP permission mode waits for approval and writes allow or deny back to the agent', async () => {
  const createPermissionAgent = (sessionId: string, selections: string[]) => {
    let promptId: string | number | undefined;
    return scriptedChild((frame, { send }) => {
      if (frame.method === 'initialize') send({ id: frame.id, result: { protocolVersion: 1 } });
      if (frame.method === 'session/new') send({ id: frame.id, result: { sessionId } });
      if (frame.method === 'session/prompt') {
        promptId = frame.id;
        send({ id: 8, method: 'session/request_permission', params: {
          sessionId,
          toolCall: { toolCallId: 'tool-1', title: 'Run command' },
          options: [
            { optionId: 'allow', kind: 'allow_once' },
            { optionId: 'deny', kind: 'reject_once' },
          ],
        } });
      }
      if (frame.id === 8 && frame.result) {
        const result = frame.result as { outcome?: { optionId?: string } };
        selections.push(result.outcome?.optionId ?? 'cancelled');
        send({ id: promptId, result: { stopReason: 'end_turn' } });
      }
    });
  };

  const selectedOne: string[] = [];
  const selectedTwo: string[] = [];
  const firstAgent = createPermissionAgent('permission-one', selectedOne);
  const secondAgent = createPermissionAgent('permission-two', selectedTwo);
  const firstRuntime = createAcpRuntime({
    provider: 'antigravity', command: () => 'fake-one', args: [], spawnProcess: () => firstAgent.child,
  });
  const secondRuntime = createAcpRuntime({
    provider: 'antigravity', command: () => 'fake-two', args: [], spawnProcess: () => secondAgent.child,
  });
  const first = collectingWriter();
  const second = collectingWriter();
  const firstRun = firstRuntime.run(
    'one',
    { sessionId: 'app-one', cwd: process.cwd(), permissionMode: 'default' },
    first.writer,
    runtimeContext,
  );
  const secondRun = secondRuntime.run(
    'two',
    { sessionId: 'app-two', cwd: process.cwd(), permissionMode: 'default' },
    second.writer,
    runtimeContext,
  );
  try {
    await waitFor(() => first.messages.some((message) => message.kind === 'permission_request')
      && second.messages.some((message) => message.kind === 'permission_request'));
    const firstRequestId = first.messages.find((message) => message.kind === 'permission_request')!.requestId!;
    const secondRequestId = second.messages.find((message) => message.kind === 'permission_request')!.requestId!;
    assert.notEqual(firstRequestId, secondRequestId);
    firstRuntime.permissions!.resolve(firstRequestId, { allow: true });
    secondRuntime.permissions!.resolve(secondRequestId, { allow: false });
    await Promise.all([firstRun, secondRun]);
    assert.deepEqual(selectedOne, ['allow']);
    assert.deepEqual(selectedTwo, ['deny']);
  } finally {
    await Promise.all([
      rm(acpTranscript.path('permission-one'), { force: true }),
      rm(acpTranscript.path('permission-two'), { force: true }),
    ]);
  }
});

test('ACP JSON-RPC client handles child stdin errors and fails pending calls', async () => {
  const child = fakeChild();
  const client = new AcpJsonRpcClient(child);
  const pending = client.call('initialize', { protocolVersion: 1 });
  const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  child.stdin!.emit('error', epipe);
  await assert.rejects(pending, /write EPIPE/);
  client.close();
});

test('ACP runtime preserves latest context usage when reporting billable turn usage', async () => {
  const sessionId = `usage-${Date.now()}`;
  const scripted = scriptedChild((frame, { send }) => {
    if (frame.method === 'initialize') send({ id: frame.id, result: { protocolVersion: 1 } });
    if (frame.method === 'session/new') send({ id: frame.id, result: { sessionId } });
    if (frame.method === 'session/prompt') {
      send({
        method: 'session/update',
        params: { sessionId, update: { sessionUpdate: 'usage_update', used: 4096, size: 1048576 } },
      });
      send({
        id: frame.id,
        result: {
          stopReason: 'end_turn',
          usage: { inputTokens: 200, outputTokens: 36, totalTokens: 236 },
        },
      });
    }
  });
  const preset: AcpProviderPreset = {
    provider: 'antigravity',
    command: () => 'fake-acp',
    args: [],
    spawnProcess: () => scripted.child,
  };
  const { messages, writer } = collectingWriter();
  try {
    await createAcpRuntime(preset).run('hello', { sessionId: 'app-usage', cwd: process.cwd() }, writer, runtimeContext);
    const budgetMessages = messages.filter((message) => message.kind === 'status' && message.text === 'token_budget');
    const finalBudget = budgetMessages[budgetMessages.length - 1]?.tokenBudget as Record<string, unknown>;
    assert.equal(finalBudget.used, 4096);
    assert.equal(finalBudget.total, 1048576);
    assert.equal(finalBudget.totalTokens, 236);
    assert.equal(finalBudget.inputTokens, 200);
    assert.equal(finalBudget.outputTokens, 36);
  } finally {
    await rm(acpTranscript.path(sessionId), { force: true });
  }
});

test('ACP abort wakes post-settle continuation immediately and preserves replacement run handle', async () => {
  const appSessionId = `abort-cont-${Date.now()}`;
  const firstSessionId = `${appSessionId}-first`;
  const secondSessionId = `${appSessionId}-second`;
  let firstInContinuation = false;
  let secondPromptStarted = false;
  let secondKilled = false;

  const firstAgent = scriptedChild((frame, { send }) => {
    if (frame.method === 'initialize') send({ id: frame.id, result: { protocolVersion: 1 } });
    if (frame.method === 'session/new') send({ id: frame.id, result: { sessionId: firstSessionId } });
    if (frame.method === 'session/prompt') {
      send({
        method: 'session/update',
        params: {
          sessionId: firstSessionId,
          update: { sessionUpdate: 'tool_call', toolCallId: 'bg-1', title: 'Background task', status: 'in_progress' },
        },
      });
      send({ id: frame.id, result: { stopReason: 'end_turn' } });
      firstInContinuation = true;
    }
  });
  const secondAgent = scriptedChild((frame, { send }) => {
    if (frame.method === 'initialize') send({ id: frame.id, result: { protocolVersion: 1 } });
    if (frame.method === 'session/new') send({ id: frame.id, result: { sessionId: secondSessionId } });
    if (frame.method === 'session/prompt') {
      secondPromptStarted = true;
    }
  });
  const originalSecondKill = secondAgent.child.kill.bind(secondAgent.child);
  secondAgent.child.kill = ((signal?: NodeJS.Signals | number) => {
    secondKilled = true;
    return originalSecondKill(signal);
  }) as typeof secondAgent.child.kill;

  let spawnIndex = 0;
  const runtime = createAcpRuntime({
    provider: 'antigravity',
    command: () => 'fake-acp',
    args: [],
    spawnProcess: () => (spawnIndex++ === 0 ? firstAgent.child : secondAgent.child),
    appendTranscript: async () => undefined,
  });

  const first = collectingWriter();
  const second = collectingWriter();
  const firstRun = runtime.run('first', { sessionId: appSessionId, cwd: process.cwd() }, first.writer, runtimeContext);
  await waitFor(() => firstInContinuation);

  const startedAt = Date.now();
  assert.equal(await runtime.abort(appSessionId), true);
  // Start replacement run before the first run's cleanup completes.
  const secondRun = runtime.run('second', { sessionId: appSessionId, cwd: process.cwd() }, second.writer, runtimeContext);
  await firstRun;
  assert.ok(Date.now() - startedAt < 2_000, 'abort must wake post-settle continuation promptly');

  await waitFor(() => secondPromptStarted);
  // First run's finally must not have deleted second run's activeRuns entry.
  assert.equal(await runtime.abort(appSessionId), true);
  await secondRun;
  assert.equal(secondKilled, true);
});

test('ACP post-settle continuation timeout fails the run with exit code 1', async () => {
  const sessionId = `timeout-${Date.now()}`;
  const scripted = scriptedChild((frame, { send }) => {
    if (frame.method === 'initialize') send({ id: frame.id, result: { protocolVersion: 1 } });
    if (frame.method === 'session/new') send({ id: frame.id, result: { sessionId } });
    if (frame.method === 'session/prompt') {
      send({
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'tool_call', toolCallId: 'bg-timeout', title: 'Stuck tool', status: 'in_progress' },
        },
      });
      send({ id: frame.id, result: { stopReason: 'end_turn' } });
    }
  });
  const runtime = createAcpRuntime({
    provider: 'antigravity',
    command: () => 'fake-acp',
    args: [],
    spawnProcess: () => scripted.child,
    appendTranscript: async () => undefined,
    postSettleTimeoutMs: 40,
  });
  const { messages, writer } = collectingWriter();
  await assert.rejects(
    runtime.run('wait', { sessionId: 'app-timeout', cwd: process.cwd() }, writer, runtimeContext),
    /timed out/,
  );
  assert.equal(messages.find((message) => message.kind === 'complete')?.exitCode, 1);
});

test('ACP serializes per-session transcript writes in receive order and drains before settle', async () => {
  const sessionId = `order-${Date.now()}`;
  const persistedChunks: string[] = [];
  let pendingWrites = 0;
  const scripted = scriptedChild((frame, { send }) => {
    if (frame.method === 'initialize') send({ id: frame.id, result: { protocolVersion: 1 } });
    if (frame.method === 'session/new') send({ id: frame.id, result: { sessionId } });
    if (frame.method === 'session/prompt') {
      for (const token of ['first', 'second', 'third', 'fourth']) {
        send({
          method: 'session/update',
          params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: token } } },
        });
      }
      send({ id: frame.id, result: { stopReason: 'end_turn' } });
    }
  });
  const runtime = createAcpRuntime({
    provider: 'antigravity',
    command: () => 'fake-acp',
    args: [],
    spawnProcess: () => scripted.child,
    // Reverse delays: without a per-session queue, "fourth" would land before "first".
    appendTranscript: async (_sid, message) => {
      pendingWrites += 1;
      try {
        const delayMs = message.content === 'first' ? 35 : message.content === 'second' ? 20 : 5;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (message.kind === 'stream_delta' && message.content) {
          persistedChunks.push(message.content);
        }
      } finally {
        pendingWrites -= 1;
      }
    },
  });
  const { messages, writer } = collectingWriter();
  await runtime.run('hello', { sessionId: 'app-order', cwd: process.cwd() }, writer, runtimeContext);
  assert.equal(pendingWrites, 0, 'all transcript writes must drain before run settles');
  assert.deepEqual(persistedChunks, ['first', 'second', 'third', 'fourth']);
  assert.equal(messages.find((message) => message.kind === 'complete')?.exitCode, 0);
});

test('ACP routes transcript persistence failures from notifications into run error handling', async () => {
  const sessionId = `write-err-${Date.now()}`;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  const scripted = scriptedChild((frame, { send }) => {
    if (frame.method === 'initialize') send({ id: frame.id, result: { protocolVersion: 1 } });
    if (frame.method === 'session/new') send({ id: frame.id, result: { sessionId } });
    if (frame.method === 'session/prompt') {
      send({
        method: 'session/update',
        params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'chunk' } } },
      });
      send({ id: frame.id, result: { stopReason: 'end_turn' } });
    }
  });
  const runtime = createAcpRuntime({
    provider: 'antigravity',
    command: () => 'fake-acp',
    args: [],
    spawnProcess: () => scripted.child,
    appendTranscript: async (_sid, message) => {
      if (message.kind === 'stream_delta') {
        throw new Error('disk full');
      }
    },
  });
  const { messages, writer } = collectingWriter();
  try {
    await assert.rejects(
      runtime.run('hello', { sessionId: 'app-write-err', cwd: process.cwd() }, writer, runtimeContext),
      /disk full/,
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
    assert.equal(messages.find((message) => message.kind === 'error')?.content, 'disk full');
    assert.equal(messages.find((message) => message.kind === 'complete')?.exitCode, 1);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
