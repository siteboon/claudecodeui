import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import Database from 'better-sqlite3';

import { AntigravityProviderModels } from '@/modules/providers/list/antigravity/antigravity-models.provider.js';
import { createAntigravityRuntime } from '@/modules/providers/list/antigravity/antigravity-runtime.provider.js';
import { AntigravitySessionsProvider } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import type { AnyRecord, ProviderRuntimeContext, ProviderRuntimeWriter, SideQuestionRequest } from '@/shared/types.js';

const sessionsProvider = new AntigravitySessionsProvider();
/** Stands in for the project's MCP config files, which a chat reads before it starts the CLI. */
const withProjectServers = (servers: AnyRecord[] = []) => ({ listAcpProjectServers: async () => servers });
/** The catalog of an account that `agy models` offers one model at two levels. */
const readHydrogenCatalog = () => new AntigravityProviderModels({
  readListing: async () => 'gemini-4-hydrogen-high\tHydrogen (High)\ngemini-4-hydrogen-low\tHydrogen (Low)\n',
}).getSupportedModels();
function createRuntimeContext(overrides: Partial<ProviderRuntimeContext> = {}): ProviderRuntimeContext {
  return {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async (_sessionId, requestedModel) => requestedModel || undefined,
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: '' }),
    normalizeMessage: (raw, sessionId) => sessionsProvider.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    ...overrides,
  };
}
type FakeProcess = EventEmitter & {
  stdin: PassThrough; stdout: PassThrough; stderr: PassThrough;
  signals: Array<NodeJS.Signals | undefined>;
  kill(signal?: NodeJS.Signals): boolean;
};
function createFakeProcess(autoClose = true): FakeProcess {
  const child = new EventEmitter() as FakeProcess;
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.signals = [];
  child.kill = (signal) => {
    child.signals.push(signal);
    if (autoClose) queueMicrotask(() => child.emit('close', null, signal));
    return true;
  };
  return child;
}
function emitEvent(child: FakeProcess, event: AnyRecord): void {
  child.stdout.write(`${JSON.stringify(event)}\n`);
}
const initialized = new WeakSet<FakeProcess>();
function emitInit(child: FakeProcess, id = 'native-id'): void {
  initialized.add(child);
  emitEvent(child, { event: 'init', conversation_id: id, init: { cwd: '/workspace' } });
}
function emitDelta(child: FakeProcess, text: string): void {
  emitEvent(child, { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: text } });
}
function finish(child: FakeProcess, id = 'native-id', response = ''): void {
  if (!initialized.has(child)) emitInit(child, id);
  emitEvent(child, { event: 'result', result: { conversation_id: id, status: 'SUCCESS', response } });
  child.emit('close', 0, null);
}
function createWriter(onMessage?: (message: AnyRecord) => void) {
  const messages: AnyRecord[] = [];
  let id: string | null = null;
  const writer: ProviderRuntimeWriter = {
    userId: null,
    send(data) { const message = data as AnyRecord; messages.push(message); onMessage?.(message); },
    setSessionId(sessionId) { id = sessionId; },
  };
  return { writer, messages, getProviderSessionId: () => id };
}
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
/** The finished replies of a run, which every reader gets, streamed or not. */
const readReplies = (messages: AnyRecord[]) => messages
  .filter((message) => message.kind === 'text').map((message) => message.content);

test('AGY forwards model effort and both attachment types through the shared prompt envelopes', async () => {
  const child = createFakeProcess();
  let args: string[] = [];
  let stdin = '';
  child.stdin.on('data', (data) => { stdin += String(data); });
  const runtime = createAntigravityRuntime({ spawnProcess: (_command, flags) => { args = flags; return child as never; } });
  const { writer } = createWriter();
  const pending = runtime.run('Explain these', {
    model: 'gemini', effort: 'high',
    images: [{ path: '/assets/screen.png', name: '화면.png' }],
    files: [{ path: '/assets/spec.txt', name: '요구사항.txt' }],
  }, writer, createRuntimeContext({ getProviderModels: async () => ({
    DEFAULT: 'gemini', OPTIONS: [{ value: 'gemini', label: 'Gemini', effort: {
      default: 'low', values: [{ value: 'low', modelId: 'gemini-low' }, { value: 'high', modelId: 'gemini-high' }],
    } }],
  }) }));
  await tick();
  assert.equal(args[args.indexOf('--model') + 1], 'gemini-high');
  assert.equal(args.includes('--effort'), false, 'AGY rejects --effort next to a level-suffixed model');
  const prompt = JSON.parse(stdin).message.content;
  assert.match(prompt, /<images_input>[\s\S]*screen.png/);
  assert.match(prompt, /<files_input>[\s\S]*spec.txt/);
  assert.match(prompt, /요구사항.txt/);
  assert.ok(!args.includes(prompt), 'attachments and prompt stay off argv');
  finish(child);
  await pending;
});

test('AGY emits live tool calls/results once and reports usage without double-counting cache or thinking', async () => {
  const child = createFakeProcess();
  const runtime = createAntigravityRuntime({ spawnProcess: () => child as never });
  const { writer, messages } = createWriter();
  const pending = runtime.run('Read', {}, writer, createRuntimeContext());
  await tick(); emitInit(child);
  const step = { step_type: 'tool', step_index: 3, state: 'ACTIVE', tool_info: { name: 'read_file', parameters: { path: 'test.txt' } } };
  emitEvent(child, { event: 'step_update', step_update: step });
  for (let i = 0; i < 2; i += 1) emitEvent(child, { event: 'step_update', step_update: {
    ...step, state: 'DONE', tool_info: { ...step.tool_info, output: 'file contents' },
  } });
  emitEvent(child, { event: 'result', result: { conversation_id: 'native-id', status: 'SUCCESS', response: 'done',
    usage: { input_tokens: 100, output_tokens: 30, thinking_tokens: 20, cache_read_tokens: 70 } } });
  child.emit('close', 0, null); await pending;
  assert.equal(messages.filter((message) => message.kind === 'tool_use').length, 1);
  assert.equal(messages.filter((message) => message.kind === 'tool_result').length, 1);
  assert.equal(messages.find((message) => message.kind === 'tool_use')?.id, 'native-id-3-call');
  assert.equal(messages.find((message) => message.kind === 'tool_result')?.id, 'native-id-3');
  const budget = messages.find((message) => message.text === 'token_budget')?.tokenBudget;
  assert.equal(budget.used, 130);
  assert.equal(budget.total, undefined);
});

test('AGY live tool events select the shared rows and preserve literal argument text', async () => {
  const child = createFakeProcess();
  const runtime = createAntigravityRuntime({ spawnProcess: () => child as never });
  const { writer, messages } = createWriter();
  const pending = runtime.run('Use tools', { sessionId: 'app-id' }, writer, createRuntimeContext());
  await tick();
  emitInit(child);

  const command = { CommandLine: '"./script with spaces"', toolSummary: 'Run script', WaitMsBeforeAsync: 500 };
  const view = { AbsolutePath: '/project/file with spaces.ts', StartLine: 2, EndLine: 4 };
  const edit = { Path: '/project/file.ts', Target: '"old"', Replacement: '', ArtifactMetadata: { purpose: 'fixture' } };
  const write = { TargetFile: '/project/new.ts', CodeContent: '"use strict";\n', Overwrite: false };
  const fallback = JSON.stringify({ nested: { value: '"keep the original"' } });
  const tools = [
    { name: 'run_command', parameters: command },
    { name: 'view_file', parameters: JSON.stringify(JSON.stringify(view)) },
    { name: 'edit_file', parameters: edit },
    { name: 'write_to_file', parameters: write },
    { name: 'mcp_example_read_file', parameters: fallback },
  ];
  for (const [index, tool_info] of tools.entries()) {
    emitEvent(child, { event: 'step_update', step_update: {
      step_type: 'tool', step_index: index + 1, state: 'DONE',
      tool_info: { ...tool_info, output: 'tool output' },
    } });
  }
  finish(child);
  await pending;

  const calls = messages.filter((message) => message.kind === 'tool_use');
  const results = messages.filter((message) => message.kind === 'tool_result');
  assert.deepEqual(calls.map(({ toolName, toolInput }) => [toolName, toolInput]), [
    ['Bash', { ...command, command: command.CommandLine, description: command.toolSummary }],
    ['Read', { ...view, file_path: view.AbsolutePath }],
    ['Edit', { ...edit, file_path: edit.Path, old_string: edit.Target, new_string: edit.Replacement }],
    ['Write', { ...write, file_path: write.TargetFile, content: write.CodeContent }],
    ['mcp_example_read_file', fallback],
  ]);
  assert.deepEqual(results.map(({ toolId }) => toolId), calls.map(({ toolId }) => toolId));
  assert.equal(results[0]?.content, 'tool output');
});

test('AGY runs a model at its own default when it does not offer the chosen level', async () => {
  const context = createRuntimeContext({ getProviderModels: async () => ({
    DEFAULT: 'fixed',
    OPTIONS: [
      { value: 'fixed', label: 'Fixed' },
      { value: 'adjustable', label: 'Adjustable', effort: { values: [{ value: 'low' }] } },
    ],
  }) });
  for (const { model, effort, expected } of [
    { model: 'fixed', effort: 'high', expected: ['--model', 'fixed'] },
    { model: 'adjustable', effort: 'max', expected: ['--model', 'adjustable'] },
    { model: 'adjustable', effort: 'low', expected: ['--model', 'adjustable', '--effort', 'low'] },
  ]) {
    const child = createFakeProcess();
    let args: string[] = [];
    const runtime = createAntigravityRuntime({ spawnProcess: (_command, flags) => { args = flags; return child as never; } });
    const pending = runtime.run('hello', { model, effort }, createWriter().writer, context);
    await tick();
    assert.deepEqual(args.slice(4, 4 + expected.length), expected);
    assert.equal(args.includes('--effort'), expected.includes('--effort'));
    finish(child);
    await pending;
  }
});

test('AGY resumes a recorded model at the requested level, asking for the catalog only when it needs it', async () => {
  const catalog = await readHydrogenCatalog();
  for (const selection of [
    { recordedModel: 'gemini-4-hydrogen', effort: 'low', nativeModel: 'gemini-4-hydrogen-low', probes: 1 },
    { recordedModel: 'gemini-4-hydrogen-high', effort: 'default', nativeModel: 'gemini-4-hydrogen-high', probes: 0 },
    { recordedModel: 'gemini-4-hydrogen', effort: 'default', nativeModel: 'gemini-4-hydrogen', probes: 0 },
    { recordedModel: 'gemini-4-hydrogen-low', effort: undefined, nativeModel: 'gemini-4-hydrogen-low', probes: 0 },
  ]) {
    const child = createFakeProcess();
    let args: string[] = [];
    let probes = 0;
    const runtime = createAntigravityRuntime({ spawnProcess: (_command, flags) => {
      args = flags;
      return child as never;
    } });
    const { writer } = createWriter();
    const pending = runtime.run('Continue', { sessionId: 'app-id', effort: selection.effort }, writer, createRuntimeContext({
      resolveProviderSessionId: () => 'native-id',
      resolveResumeModel: async () => selection.recordedModel,
      getProviderModels: async () => { probes += 1; return catalog; },
    }));
    await tick();
    assert.equal(args[args.indexOf('--conversation') + 1], 'native-id');
    assert.equal(args[args.indexOf('--model') + 1], selection.nativeModel);
    assert.equal(args.includes('--effort'), false);
    assert.equal(probes, selection.probes);
    finish(child);
    await pending;
  }
});

test('AGY starts without a model on "Default", since the CLI refuses it as a model id', async () => {
  for (const options of [
    { model: 'default' },
    { model: 'default', effort: 'default' },
    // Left over from another model; "Default" has no levels to pick from.
    { model: 'default', effort: 'high' },
  ]) {
    const child = createFakeProcess();
    let args: string[] = [];
    const runtime = createAntigravityRuntime({ spawnProcess: (_command, flags) => { args = flags; return child as never; } });
    const pending = runtime.run('hello', options, createWriter().writer, createRuntimeContext({
      getProviderModels: readHydrogenCatalog,
    }));
    await tick();
    assert.equal(args.includes('--model'), false);
    assert.equal(args.includes('--effort'), false);
    finish(child);
    await pending;
  }
});

function sideQuestion(overrides: Partial<SideQuestionRequest> = {}): SideQuestionRequest {
  return {
    appSessionId: 'parent-app', providerSessionId: 'parent-native', projectPath: '/workspace',
    question: 'Which file was discussed?', model: 'agy-model', signal: new AbortController().signal,
    ...overrides,
  };
}

test('AGY side questions stream on an independent native snapshot with enforced read-only settings', async () => {
  const child = createFakeProcess();
  let disposed = false;
  let args: string[] = [];
  let stdin = '';
  child.stdin.on('data', (data) => { stdin += String(data); });
  const runtime = createAntigravityRuntime({
    forkProvider: { forkSideQuestion: async (input) => {
      assert.equal(input.providerSessionId, 'parent-native');
      return { providerSessionId: 'side-native', jsonlPath: '/side/transcript.jsonl', workingDirectory: '/isolated-agent', agentName: 'readonly-agent', dispose: async () => { disposed = true; } };
    } },
    spawnProcess: (_command, flags) => { args = flags; return child as never; },
  });
  const chunks: string[] = [];
  const pending = runtime.askSideQuestion!(sideQuestion(), { delta: (text) => chunks.push(text) }, createRuntimeContext());
  await tick();
  assert.equal(args[args.indexOf('--conversation') + 1], 'side-native');
  assert.equal(args[args.indexOf('--model') + 1], 'agy-model');
  assert.equal(args.includes('--effort'), false);
  assert.equal(args[args.indexOf('--mode') + 1], 'plan');
  assert.equal(args[args.indexOf('--agent') + 1], 'readonly-agent');
  assert.equal(args[args.indexOf('--add-dir') + 1], '/workspace');
  assert.ok(args.includes('--disable-slash-commands'));
  assert.ok(!args.includes('--dangerously-skip-permissions'));
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.deepEqual(settings.permissions.deny, ['write_file(*)', 'command(*)', 'unsandboxed(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)']);
  assert.equal(settings.toolPermission, 'request-review');
  assert.deepEqual(settings.permissions.allow, ['read_file(/workspace)']);
  assert.match(JSON.parse(stdin).message.content, /Side conversation boundary/);
  assert.match(JSON.parse(stdin).message.content, /Which file was discussed/);
  assert.equal(runtime.abort('parent-app'), false, 'side questions never claim the parent process slot');
  const emitStep = (step_index: number, text_delta: string) => emitEvent(child, { event: 'step_update', step_update: {
    conversation_id: 'side-native', step_type: 'agent_response', step_index, text_delta,
  } });
  emitInit(child, 'side-native');
  emitStep(1, 'Looking it up…');
  emitStep(3, 'src/');
  emitStep(3, 'main.ts');
  finish(child, 'side-native', 'src/main.ts');
  assert.deepEqual(await pending, { status: 'done', answer: 'Looking it up…\n\nsrc/main.ts' });
  assert.deepEqual(chunks, ['Looking it up…', '\n\nsrc/', 'main.ts']);
  assert.equal(disposed, true);
});

test('dismissing an AGY side question retains its snapshot until the process closes and leaves the parent running', async () => {
  const parent = createFakeProcess();
  const side = createFakeProcess(false);
  let calls = 0;
  let disposed = false;
  const controller = new AbortController();
  const runtime = createAntigravityRuntime({
    forkProvider: { forkSideQuestion: async () => ({
      providerSessionId: 'side-native', jsonlPath: '/side/transcript.jsonl', workingDirectory: '/isolated-agent', agentName: 'readonly-agent', dispose: async () => { disposed = true; },
    }) },
    spawnProcess: () => (++calls === 1 ? parent : side) as never,
  });
  const main = runtime.run('continue', { sessionId: 'parent-app' }, createWriter().writer,
    createRuntimeContext({ resolveProviderSessionId: () => 'parent-native' }));
  await tick();
  const chunks: string[] = [];
  const pending = runtime.askSideQuestion!(sideQuestion({ signal: controller.signal }), { delta: (text) => chunks.push(text) }, createRuntimeContext());
  await tick();
  controller.abort();
  await tick();
  assert.deepEqual(side.signals, ['SIGTERM']);
  assert.deepEqual(parent.signals, []);
  assert.equal(disposed, false);
  emitEvent(side, { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'late' } });
  side.emit('close', null, 'SIGTERM');
  assert.equal((await pending).status, 'error');
  assert.equal(disposed, true);
  assert.deepEqual(chunks, []);
  finish(parent, 'parent-native');
  await main;
});

test('AGY side-question startup failures and dismiss during snapshot always dispose the owned copy', async () => {
  for (const failure of ['dismiss', 'spawn', 'model'] as const) {
    const controller = new AbortController();
    let disposed = false;
    let forked = false;
    let spawned = 0;
    const runtime = createAntigravityRuntime({
      forkProvider: { forkSideQuestion: async () => {
        forked = true;
        if (failure === 'dismiss') controller.abort();
        return { providerSessionId: 'side-native', jsonlPath: '/side/transcript.jsonl', workingDirectory: '/isolated-agent', agentName: 'readonly-agent', dispose: async () => { disposed = true; } };
      } },
      spawnProcess: () => { spawned += 1; throw new Error('spawn failed'); },
    });
    const outcome = await runtime.askSideQuestion!(sideQuestion({ signal: controller.signal }), { delta() {} }, createRuntimeContext({
      resolveResumeModel: async () => { if (failure === 'model') throw new Error('model failed'); return 'agy-model'; },
    }));
    assert.equal(outcome.status, 'error');
    assert.equal(forked, failure !== 'model');
    assert.equal(disposed, failure !== 'model');
    assert.equal(spawned, failure === 'spawn' ? 1 : 0);
    assert.match(outcome.status === 'error' ? outcome.error : '', failure === 'dismiss' ? /dismissed/ : failure === 'spawn' ? /spawn failed/ : /model failed/);
  }
});

test('a run that cannot ask passes the permission mode on as native flags', async () => {
  const review = ['--settings', JSON.stringify({ agentMode: '', toolPermission: 'request-review' }), '--dangerously-skip-permissions=false'];
  for (const [permissionMode, expected] of [
    ['plan', ['--mode', 'plan']],
    ['acceptEdits', ['--mode', 'accept-edits']],
    ['auto', ['--mode', 'auto', '--dangerously-skip-permissions=false']],
    ['bypassPermissions', ['--dangerously-skip-permissions']],
    ['default', review],
    [undefined, review],
  ] as const) {
    const child = createFakeProcess();
    let args: string[] = [];
    const runtime = createAntigravityRuntime({ spawnProcess: (_command, flags) => { args = flags; return child as never; } });
    const run = runtime.run('hi', { permissionMode }, createWriter().writer, createRuntimeContext());
    await tick();
    assert.deepEqual(args.slice(4), expected);
    finish(child);
    await run;
  }
});

test('AGY sends each finished message once, and its pieces before it only when asked to stream', async () => {
  for (const streamsText of [true, false]) {
    const child = createFakeProcess();
    const runtime = createAntigravityRuntime({ spawnProcess: () => child as never });
    const { writer, messages } = createWriter();
    const pending = runtime.run('Read', { streamsText }, writer, createRuntimeContext());
    await tick();
    emitInit(child);
    emitDelta(child, '\n');
    emitDelta(child, 'Reading ');
    emitDelta(child, 'the file.');
    emitEvent(child, { event: 'step_update', step_update: {
      step_type: 'tool', step_index: 2, state: 'DONE',
      tool_info: { name: 'read_file', parameters: { path: 'a.txt' }, output: 'contents' },
    } });
    emitDelta(child, 'It says hello.');
    finish(child, 'native-id', 'It says hello.');
    await pending;

    const shown = messages
      .filter((message) => ['stream_delta', 'text', 'tool_use', 'tool_result'].includes(message.kind))
      .map((message) => [message.kind, message.content, message.startsStreamedText ?? message.replacesStreamedText]);
    assert.deepEqual(shown, streamsText ? [
      ['stream_delta', '\nReading ', true],
      ['stream_delta', 'the file.', undefined],
      ['text', 'Reading the file.', true],
      ['tool_use', undefined, undefined],
      ['tool_result', 'contents', undefined],
      ['stream_delta', 'It says hello.', true],
      ['text', 'It says hello.', true],
    ] : [
      ['text', 'Reading the file.', undefined],
      ['tool_use', undefined, undefined],
      ['tool_result', 'contents', undefined],
      ['text', 'It says hello.', undefined],
    ]);
  }
});

test('AGY binds init before exit and streams split NDJSON without repeating result text', async () => {
  const child = createFakeProcess();
  let args: string[] = [];
  let cwd = '';
  const runtime = createAntigravityRuntime({ spawnProcess: (_command, values, options) => {
    args = values; cwd = options.cwd!; return child as never;
  } });
  const output = createWriter();
  let completed = false;
  const run = runtime.run('Hi', { cwd: '/workspace', sessionId: 'app', permissionMode: 'acceptEdits', streamsText: true },
    output.writer, createRuntimeContext()).then(() => { completed = true; });
  await tick();
  const init = JSON.stringify({ event: 'init', conversation_id: 'own-id' }) + '\n';
  child.stdout.write(init.slice(0, 19)); child.stdout.write(init.slice(19));
  emitDelta(child, 'assistant '); emitDelta(child, 'response');
  assert.equal(output.getProviderSessionId(), 'own-id');
  assert.equal(completed, false);
  finish(child, 'own-id', 'assistant response'); await run;
  assert.deepEqual(readReplies(output.messages), ['assistant response']);
  assert.equal(output.messages.filter((m) => m.kind === 'stream_delta').map((m) => m.content).join(''), 'assistant response');
  assert.equal(output.messages.filter((m) => m.kind === 'session_created').length, 1);
  assert.equal(output.messages.filter((m) => m.kind === 'complete').length, 1);
  assert.deepEqual(args, ['--input-format', 'stream-json', '--output-format', 'stream-json', '--mode', 'accept-edits']);
  assert.equal(cwd, '/workspace');
  assert.deepEqual(JSON.parse(child.stdin.read().toString()), { event: 'user', message: { content: 'Hi' } });
});

test('fresh runs overlap and ignore another conversation appearing on disk mid-run', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agy-concurrent-'));
  context.mock.method(os, 'homedir', () => root);
  const children: FakeProcess[] = [];
  const runtime = createAntigravityRuntime({ spawnProcess: () => {
    const child = createFakeProcess(); children.push(child); return child as never;
  } });
  const first = createWriter(); const second = createWriter();
  try {
    const runA = runtime.run('first', { sessionId: 'app-a' }, first.writer, createRuntimeContext());
    await tick(); emitInit(children[0], 'native-a');
    const runB = runtime.run('second', { sessionId: 'app-b' }, second.writer, createRuntimeContext());
    await tick();
    assert.equal(children.length, 2, 'a long first turn must not block another new chat');
    const foreign = path.join(root, '.gemini', 'antigravity-cli', 'brain', 'foreign', '.system_generated', 'logs');
    await mkdir(foreign, { recursive: true });
    await writeFile(path.join(foreign, 'transcript.jsonl'), JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'first' }));
    await tick();
    assert.equal(second.getProviderSessionId(), null, 'a foreign transcript in the provider home must not bind a pending run');
    emitInit(children[1], 'native-b'); finish(children[1], 'native-b'); await runB;
    assert.equal(first.getProviderSessionId(), 'native-a');
    finish(children[0], 'native-a'); await runA;
    assert.equal(second.getProviderSessionId(), 'native-b');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('stream parser preserves split UTF-8 and filters control tags, excluding successful stderr', async () => {
  const child = createFakeProcess();
  const runtime = createAntigravityRuntime({ spawnProcess: () => child as never });
  const output = createWriter();
  const run = runtime.run('Hi', { streamsText: true }, output.writer, createRuntimeContext()); await tick(); emitInit(child);
  const event = JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '한🙂字<WAITING_FOR_E' } }) + '\n';
  for (const byte of Buffer.from(event)) child.stdout.write(Buffer.from([byte]));
  emitDelta(child, 'VENTS></WAITING_FOR_EVENTS> done');
  child.stderr.write('diagnostic '.repeat(20000));
  finish(child); await run;
  assert.equal(output.messages.filter((m) => m.kind === 'stream_delta').map((m) => m.content).join(''), '한🙂字 done');
  assert.deepEqual(readReplies(output.messages), ['한🙂字 done']);
  assert.equal(output.messages.some((m) => String(m.content).includes('diagnostic')), false);
});

test('failure diagnostics are bounded and never appear as assistant text', async () => {
  const child = createFakeProcess();
  const runtime = createAntigravityRuntime({ spawnProcess: () => child as never });
  const output = createWriter();
  const run = runtime.run('Hi', {}, output.writer, createRuntimeContext());
  const rejection = assert.rejects(run, /tail diagnostic/); await tick(); emitInit(child);
  child.stderr.write('x'.repeat(200000)); child.stderr.write('tail diagnostic'); child.emit('close', 1, null);
  await rejection;
  const errors = output.messages.filter((m) => m.kind === 'error');
  assert.equal(errors.length, 1); assert.ok(String(errors[0].content).length < 66000);

  const reporting = createFakeProcess();
  const reported = createWriter();
  const failing = createAntigravityRuntime({ spawnProcess: () => reporting as never })
    .run('Hi', {}, reported.writer, createRuntimeContext());
  const reportedRejection = assert.rejects(failing); await tick(); emitInit(reporting);
  emitEvent(reporting, { event: 'result', result: { conversation_id: 'native-id', status: 'ERROR', error: 'x'.repeat(100_000) } });
  reporting.emit('close', 1, null); await reportedRejection;
  assert.equal(reported.messages.find((m) => m.kind === 'error')?.content.length, 65536);
  assert.deepEqual(readReplies(output.messages), []);
});

test('a result-only response is retained and a failing result cannot be reported successful', async () => {
  for (const status of ['SUCCESS', 'ERROR']) {
    const child = createFakeProcess();
    const runtime = createAntigravityRuntime({ spawnProcess: () => child as never });
    const output = createWriter();
    const run = runtime.run('Hi', {}, output.writer, createRuntimeContext());
    const checked = status === 'ERROR' ? assert.rejects(run, /quota/) : run;
    await tick(); emitInit(child);
    emitEvent(child, { event: 'result', result: { conversation_id: 'native-id', status, response: 'answer', error: 'quota' } });
    child.emit('close', 0, null); await checked;
    assert.equal(output.messages.find((m) => m.kind === 'complete')?.exitCode, status === 'SUCCESS' ? 0 : 1);
    assert.deepEqual(readReplies(output.messages), status === 'SUCCESS' ? ['answer'] : []);
  }
});

test('abort retains a stubborn process through SIGTERM and escalates to SIGKILL', async () => {
  const child = createFakeProcess(false);
  const runtime = createAntigravityRuntime({ spawnProcess: () => child as never, abortTimeoutMs: 20 });
  const output = createWriter(); const run = runtime.run('wait', { sessionId: 'app' }, output.writer, createRuntimeContext());
  await tick(); assert.equal(await runtime.abort('app'), true); assert.equal(await runtime.abort('app'), true);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(await runtime.abort('app'), true, 'still tracked until exit');
  child.emit('exit', null, 'SIGKILL'); child.emit('close', null, 'SIGKILL'); await run;
  assert.equal(await runtime.abort('app'), false);
  assert.equal(output.messages.some((m) => m.kind === 'complete'), false);
});

test('an aborted old process exiting cannot erase its replacement or kill it later', async (t) => {
  // Mocked, so a slow machine cannot reach the kill deadline before the process exits.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const children = [createFakeProcess(false), createFakeProcess(false)]; let index = 0;
  const runtime = createAntigravityRuntime({ spawnProcess: () => children[index++] as never, abortTimeoutMs: 20 });
  const oldRun = runtime.run('old', { sessionId: 'same' }, createWriter().writer, createRuntimeContext());
  await tick(); await runtime.abort('same');
  const newRun = runtime.run('new', { sessionId: 'same' }, createWriter().writer, createRuntimeContext());
  await tick(); children[0].emit('exit', null, 'SIGTERM'); children[0].emit('close', null, 'SIGTERM'); await oldRun;
  assert.equal(await runtime.abort('same'), true); assert.deepEqual(children[1].signals, ['SIGTERM']);
  children[1].emit('close', null, 'SIGTERM'); await newRun;
  t.mock.timers.tick(30);
  assert.deepEqual(children[0].signals, ['SIGTERM']); assert.deepEqual(children[1].signals, ['SIGTERM']);
});

test('abort during model lookup prevents a subprocess starting', async () => {
  let resolveModel!: (value: undefined) => void;
  const runtime = createAntigravityRuntime({ spawnProcess: () => { throw new Error('must not spawn'); } });
  const run = runtime.run('wait', { sessionId: 'startup' }, createWriter().writer, createRuntimeContext({
    resolveResumeModel: () => new Promise((resolve) => { resolveModel = resolve; }),
  }));
  assert.equal(await runtime.abort('startup'), true); resolveModel(undefined); await run;
});

test('a stop reaches a run that is starting while the stopped one before it is still ending', async () => {
  const stubborn = createFakeProcess(false); let spawned = 0;
  let resolveModel!: (value: undefined) => void;
  const runtime = createAntigravityRuntime({
    spawnProcess: () => {
      spawned += 1;
      if (spawned > 1) throw new Error('the stopped run must not start a process');
      return stubborn as never;
    },
    abortTimeoutMs: 1000,
  });
  const oldRun = runtime.run('old', { sessionId: 'same' }, createWriter().writer, createRuntimeContext());
  await tick(); assert.equal(await runtime.abort('same'), true);
  const newRun = runtime.run('new', { sessionId: 'same' }, createWriter().writer, createRuntimeContext({
    resolveResumeModel: () => new Promise((resolve) => { resolveModel = resolve; }),
  }));
  await tick(); assert.equal(await runtime.abort('same'), true);
  resolveModel(undefined); await newRun;
  assert.equal(spawned, 1);
  stubborn.emit('exit', null, 'SIGTERM'); stubborn.emit('close', null, 'SIGTERM'); await oldRun;
});

for (const failure of ['model', 'spawn', 'error', 'probe']) {
  test(`AGY reports one terminal lifecycle and recovers after ${failure} failure`, async () => {
    let fail = true;
    const runtime = createAntigravityRuntime({ spawnProcess: () => {
      if (fail && failure === 'spawn') throw new Error('spawn failed');
      const child = createFakeProcess();
      queueMicrotask(() => {
        if (fail && failure === 'error') child.emit('error', new Error('spawn failed'));
        if (fail && failure === 'probe') child.emit('close', 127, null);
        else { emitInit(child); finish(child); }
      });
      return child as never;
    } });
    const context = createRuntimeContext({
      resolveResumeModel: async () => { if (fail && failure === 'model') throw new Error('model failed'); return undefined; },
      isProviderInstalled: async () => { if (fail && failure === 'probe') throw new Error('probe failed'); return true; },
    });
    const output = createWriter();
    await assert.rejects(runtime.run('fail', { sessionId: 'app' }, output.writer, context));
    assert.equal(output.messages.filter((m) => m.kind === 'error').length, 1);
    assert.equal(output.messages.filter((m) => m.kind === 'complete').length, 1);
    fail = false; await runtime.run('recover', { sessionId: 'app' }, createWriter().writer, context);
  });
}

test('AGY resumes only its specified native id and refuses mismatched output ids', async () => {
  const child = createFakeProcess(); let args: string[] = [];
  const runtime = createAntigravityRuntime({ spawnProcess: (_command, values) => { args = values; return child as never; } });
  const output = createWriter();
  const run = runtime.run('continue', { sessionId: 'app' }, output.writer, createRuntimeContext({ resolveProviderSessionId: () => 'existing' }));
  const checked = assert.rejects(run, /inconsistent/); await tick();
  assert.equal(args[args.indexOf('--conversation') + 1], 'existing');
  emitInit(child, 'foreign'); await checked;
  assert.equal(output.getProviderSessionId(), 'existing');
});

test('missing protocol metadata fails closed instead of guessing a conversation', async () => {
  const child = createFakeProcess();
  const runtime = createAntigravityRuntime({ spawnProcess: () => child as never });
  const run = runtime.run('Hi', {}, createWriter().writer, createRuntimeContext());
  const checked = assert.rejects(run, /stream-json/); await tick(); child.emit('close', 0, null); await checked;
});

test('configured executable receives multiline leading-dash prompt only on stdin', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agy-stdin-'));
  const previous = process.env.AGY_CLI_PATH;
  try {
    const executable = path.join(root, 'fake agy');
    const program = path.join(root, 'probe.cjs');
    const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
    await writeFile(program, `let input = '';\nprocess.stdin.setEncoding('utf8');\nprocess.stdin.on('data', chunk => input += chunk);\nprocess.stdin.on('end', () => {\n const prompt = JSON.parse(input).message.content;\n if (process.argv.some(arg => arg.includes('secret prompt'))) process.exit(9);\n console.log(JSON.stringify({event:'init', conversation_id:'stdin-native'}));\n console.log(JSON.stringify({event:'result', result:{conversation_id:'stdin-native',status:'SUCCESS',response:prompt}}));\n});\n`);
    await writeFile(executable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(program)} \"$@\"\n`);
    await chmod(executable, 0o755); process.env.AGY_CLI_PATH = `"${executable}"`;
    const output = createWriter(); const prompt = '-secret prompt\nsecond line';
    await createAntigravityRuntime().run(prompt, {}, output.writer, createRuntimeContext());
    assert.deepEqual(readReplies(output.messages), [prompt]);
  } finally {
    if (previous === undefined) delete process.env.AGY_CLI_PATH; else process.env.AGY_CLI_PATH = previous;
    await rm(root, { recursive: true, force: true });
  }
});


test('a run aborted after its process exited settles although a child still holds the pipes', async () => {
  const child = createFakeProcess(false);
  const runtime = createAntigravityRuntime({ spawnProcess: () => child as never, drainTimeoutMs: 20 });
  const run = runtime.run('probe', { sessionId: 'app' }, createWriter().writer, createRuntimeContext());
  await tick();
  emitInit(child);
  child.emit('exit', 0, null);
  assert.equal(await runtime.abort('app'), true);
  const keepAlive = setTimeout(() => {}, 500);
  await run;
  clearTimeout(keepAlive);
  assert.equal(child.stdout.destroyed, true);
});

test('abort after exit suppresses output until close', async () => {
  const child = createFakeProcess(false);
  const runtime = createAntigravityRuntime({ spawnProcess: () => child as never });
  const { writer, messages } = createWriter();
  const pending = runtime.run('hello', { sessionId: 'app' }, writer, createRuntimeContext());
  await tick();
  child.emit('exit', 0, null);
  assert.equal(runtime.abort('app'), true);
  emitInit(child, 'late-native');
  emitDelta(child, 'late answer');
  finish(child, 'late-native');
  await pending;
  assert.ok(!messages.some((message) => ['session_created', 'stream_delta', 'text', 'complete'].includes(String(message.kind))));
});

for (const { name, delta, response } of [
  { name: 'a literal marker prefix', delta: null, response: 'literal <' },
  { name: 'an empty delta', delta: '', response: 'present answer' },
  { name: 'a delta of control tags only', delta: '<WAITING_FOR_EVENTS></WAITING_FOR_EVENTS>', response: 'answer' },
]) {
  test(`terminal text survives ${name}`, async () => {
    const child = createFakeProcess();
    const output = createWriter();
    const runtime = createAntigravityRuntime({ spawnProcess: () => child as never });
    const pending = runtime.run('prompt', {}, output.writer, createRuntimeContext());
    await tick(); emitInit(child);
    if (delta !== null) emitDelta(child, delta);
    finish(child, 'native-id', response); await pending;
    assert.deepEqual(readReplies(output.messages), [response]);
  });
}


test('result-only subprocesses cannot bind fresh or successfully resume known conversations', async () => {
  for (const known of [null, 'native-id']) {
    const child = createFakeProcess();
    const { writer, getProviderSessionId } = createWriter();
    const runtime = createAntigravityRuntime({ spawnProcess: () => child as never });
    const pending = runtime.run('prompt', { sessionId: 'app' }, writer, createRuntimeContext({ resolveProviderSessionId: () => known }));
    await tick();
    emitEvent(child, { event: 'result', result: { conversation_id: 'native-id', status: 'SUCCESS', response: 'answer' } });
    child.emit('close', 0, null);
    await assert.rejects(pending, /init/);
    assert.equal(getProviderSessionId(), known);
  }
});

// Exercise the real notification preference boundary rather than replacing the notifier.
import { notificationPreferencesDb, sessionsDb } from '@/modules/database/index.js';
for (const outcome of ['success', 'failure', 'abort'] as const) {
  test(`AGY notification lookup failure preserves ${outcome} settlement`, async (t) => {
    const child = createFakeProcess();
    const runtime = createAntigravityRuntime({ spawnProcess: () => child as never });
    const { writer, messages } = createWriter();
    writer.userId = 1;
    t.mock.method(sessionsDb, 'getSessionById', () => null);
    t.mock.method(sessionsDb, 'getSessionByProviderSessionId', () => null);
    const lookup = t.mock.method(notificationPreferencesDb, 'getPreferences', () => { throw new Error('notification lookup failed'); });
    const run = runtime.run('probe', { sessionId: `notify-${outcome}` }, writer, createRuntimeContext());
    const settled = outcome === 'failure' ? assert.rejects(run) : run;
    await tick();
    emitInit(child);
    if (outcome === 'success') finish(child);
    else if (outcome === 'failure') child.emit('close', 1, null);
    else await runtime.abort(`notify-${outcome}`);
    await settled;
    assert.equal(lookup.mock.callCount(), 1);
    assert.equal(messages.filter((message) => message.kind === 'complete').length, outcome === 'abort' ? 0 : 1);
    assert.equal(messages.filter((message) => message.kind === 'error').length, outcome === 'failure' ? 1 : 0);
    assert.equal(await runtime.abort(`notify-${outcome}`), false);
    child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
  });
}

for (const stage of ['model', 'catalog']) {
  test(`cancellation wins over rejected ${stage} startup lookup`, async () => {
    let reject!: (error: Error) => void;
    const lookup = new Promise<never>((_resolve, failure) => { reject = failure; });
    const output = createWriter();
    const runtime = createAntigravityRuntime({ spawnProcess: () => { throw new Error('must not spawn'); } });
    const context = createRuntimeContext(stage === 'model'
      ? { resolveResumeModel: () => lookup }
      : { getProviderModels: () => lookup });
    const run = runtime.run('cancel me', { sessionId: 'cancel-startup', model: 'model', effort: 'high' }, output.writer, context);
    const settled = assert.doesNotReject(run);
    await tick();
    assert.equal(await runtime.abort('cancel-startup'), true);
    reject(new Error('lookup rejected after cancellation'));
    await settled;
    assert.equal(output.messages.length, 0);
  });
}

test('a stalled side question times out and disposes after close', async () => {
  const child = createFakeProcess(false);
  let disposed = false;
  const runtime = createAntigravityRuntime({
    sideQuestionTimeoutMs: 10, abortTimeoutMs: 10,
    forkProvider: { forkSideQuestion: async () => ({ providerSessionId: 'side-native', jsonlPath: '/side/transcript.jsonl', workingDirectory: '/isolated', agentName: 'readonly', dispose: async () => { disposed = true; } }) },
    spawnProcess: () => child as never,
  });
  const kill = child.kill;
  let escalated!: () => void;
  const escalation = new Promise<void>(resolve => { escalated = resolve; });
  child.kill = signal => { const result = kill(signal); if (signal === 'SIGKILL') escalated(); return result; };
  const pending = runtime.askSideQuestion!(sideQuestion(), { delta() {} }, createRuntimeContext());
  const watchdog = setTimeout(() => { child.emit('close', null, 'SIGKILL'); escalated(); }, 2000);
  await escalation;
  clearTimeout(watchdog);
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(disposed, false, 'storage remains owned until close');
  child.emit('close', null, 'SIGKILL');
  const outcome = await pending;
  assert.equal(outcome.status, 'error');
  assert.match(outcome.status === 'error' ? outcome.error : '', /timed out/);
  assert.equal(disposed, true);
  child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
});


for (const rejectProbe of [false, true]) test(`abort wins during install probe (reject=${rejectProbe})`, async () => {
  let release!: () => void;
  const probe = new Promise<boolean>((resolve, reject) => { release = () => rejectProbe ? reject(new Error('probe failed')) : resolve(false); });
  const child = createFakeProcess(); const output = createWriter();
  const runtime = createAntigravityRuntime({ spawnProcess: () => child as never });
  const pending = runtime.run('probe', { sessionId: 'abort-install' }, output.writer, createRuntimeContext({ isProviderInstalled: () => probe }));
  await tick(); child.emit('close', 127, null); await tick();
  assert.equal(await runtime.abort('abort-install'), true);
  release(); await pending;
  assert.equal(output.messages.some((message) => message.kind === 'error' || message.kind === 'complete'), false);
});


test('successful side process exit cancels deadline during inherited pipe drain', async () => {
  const child = createFakeProcess();
  const runtime = createAntigravityRuntime({ sideQuestionTimeoutMs: 30, drainTimeoutMs: 60,
    spawnProcess: () => child as never,
    forkProvider: { forkSideQuestion: async () => ({ providerSessionId: 'side-native', jsonlPath: '/side/transcript.jsonl', workingDirectory: '/isolated', agentName: 'readonly', dispose: async () => {} }) },
  });
  const pending = runtime.askSideQuestion!(sideQuestion(), { delta() {} }, createRuntimeContext());
  await tick(); emitInit(child, 'side-native');
  emitEvent(child, { event: 'result', result: { conversation_id: 'side-native', status: 'SUCCESS', response: 'ok' } });
  child.emit('exit', 0, null);
  const keepAlive = setTimeout(() => {}, 500);
  try { assert.equal((await pending).status, 'done'); assert.deepEqual(child.signals, []); }
  finally { clearTimeout(keepAlive); }
});

test('missing executable receives install guidance', async () => {
  const child = createFakeProcess(); const output = createWriter();
  const runtime = createAntigravityRuntime({ spawnProcess: () => child as never });
  const pending = runtime.run('probe', {}, output.writer, createRuntimeContext());
  const rejected = assert.rejects(pending, /not installed/);
  await tick(); child.emit('error', Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' })); child.emit('close', -2, null);
  await rejected;
});


test('native terminal error before init is preserved without binding', async () => {
  const child = createFakeProcess(); const output = createWriter();
  const runtime = createAntigravityRuntime({ spawnProcess: () => child as never });
  const pending = runtime.run('/model', {}, output.writer, createRuntimeContext());
  const rejected = assert.rejects(pending, /use a separate --print invocation/);
  await tick(); emitEvent(child, { event: 'result', result: { conversation_id: 'unbound-error', status: 'ERROR', error: 'use a separate --print invocation' } }); child.emit('close', 1, null);
  await rejected; assert.equal(output.getProviderSessionId(), null);
});


test('a failed stdin prompt terminates the child but settles only after close', async () => {
  const child = createFakeProcess(false); const output = createWriter();
  const runtime = createAntigravityRuntime({ spawnProcess: () => child as never });
  const pending = runtime.run('prompt', { sessionId: 'failed-stdin' }, output.writer, createRuntimeContext());
  const rejected = assert.rejects(pending, /input write failed/); let settled = false;
  pending.then(() => { settled = true; }, () => { settled = true; });
  await tick(); child.stdin.emit('error', new Error('input write failed')); await tick();
  assert.deepEqual(child.signals, ['SIGTERM']); assert.equal(settled, false);
  child.emit('close', 1, null); await rejected;
  assert.equal(await runtime.abort('failed-stdin'), false);
});

function createAcpHarness(
  providerSessionId: string | null = null,
  options: AnyRecord = {},
  configOptions: AnyRecord[] = [],
  sessionExtra: AnyRecord = {},
  userId: number | null = null,
  projectServers: AnyRecord[] = [],
) {
  const child = createFakeProcess();
  const sent: AnyRecord[] = [];
  const nativeId = providerSessionId ?? 'acp-native';
  let args: string[] = [];
  const reply = (id: number | string, result: AnyRecord) => emitEvent(child, { jsonrpc: '2.0', id, result });
  child.stdin.on('data', (data) => {
    const frame = JSON.parse(String(data));
    sent.push(frame);
    if (frame.method === 'initialize') {
      reply(frame.id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } });
    } else if (frame.method === 'session/new' || frame.method === 'session/resume') {
      reply(frame.id, { ...(providerSessionId ? {} : { sessionId: nativeId }), configOptions, ...sessionExtra });
    } else if (['session/set_mode', 'session/set_config_option', 'session/close'].includes(frame.method)) {
      reply(frame.id, {});
    }
  });
  child.stdin.on('finish', () => child.emit('close', 0, null));
  const runtime = createAntigravityRuntime({ mcpProvider: withProjectServers(projectServers), spawnProcess: (_command, flags) => {
    args = flags;
    return child as never;
  } });
  const { messages, writer, getProviderSessionId } = createWriter();
  writer.isWebSocketWriter = true;
  writer.userId = userId;
  const run = runtime.run('please run the tool', { sessionId: 'app', permissionMode: 'default', ...options },
    writer, createRuntimeContext({
      resolveProviderSessionId: () => providerSessionId,
      getProviderModels: readHydrogenCatalog,
    }));
  const ask = (id: string, sessionId = nativeId, options = [
    { optionId: 'always', kind: 'allow_always' },
    { optionId: 'yes', kind: 'allow_once' },
    { optionId: 'no', kind: 'reject_once' },
  ]) => emitEvent(child, {
    jsonrpc: '2.0', id, method: 'session/request_permission',
    params: { sessionId, options, toolCall: {
      name: 'run_command', toolCallId: 'tool-1', rawInput: { CommandLine: 'printf hello' },
    } },
  });
  const result = (id: string) => sent.find((frame) => frame.id === id && !frame.method)?.result;
  return { child, sent, messages, getProviderSessionId, runtime, run, ask, result, reply, flags: () => args };
}

test('AGY ACP default mode exposes one-time approvals and binds the native session before prompting', async () => {
  const acp = createAcpHarness();
  await tick();
  assert.deepEqual(acp.flags(), ['acp', '--dangerously-skip-permissions=false']);
  assert.equal(acp.getProviderSessionId(), 'acp-native');
  assert.equal(acp.sent.find((frame) => frame.method === 'session/set_mode')?.params.modeId, 'default');
  assert.equal(acp.sent.find((frame) => frame.method === 'session/prompt')?.params.prompt[0].text, 'please run the tool');

  acp.ask('permit-1');
  acp.ask('permit-2');
  assert.equal(acp.result('permit-1'), undefined, 'the tool must wait for explicit approval');
  assert.equal(acp.result('permit-2'), undefined);
  const pending = acp.runtime.permissions?.listPending('app') as AnyRecord[];
  assert.equal(pending.length, 2);
  assert.deepEqual(pending[0].context, { onceOnly: true });
  assert.deepEqual(pending[0].input, { CommandLine: 'printf hello' });
  assert.equal(pending[0].answer, undefined, 'do not expose the internal resolver to clients');
  assert.deepEqual(acp.runtime.permissions?.listPending('other-app'), []);
  acp.runtime.permissions?.resolve(pending[0].requestId, { allow: true, rememberEntry: 'always' });
  acp.runtime.permissions?.resolve(pending[1].requestId, { allow: false });
  acp.runtime.permissions?.resolve(pending[1].requestId, { allow: true });
  assert.deepEqual(acp.result('permit-1'), { outcome: { outcome: 'selected', optionId: 'yes' } });
  assert.deepEqual(acp.result('permit-2'), { outcome: { outcome: 'selected', optionId: 'no' } });
  assert.equal(acp.messages.filter((message) => message.kind === 'permission_resolved').length, 2);
  assert.deepEqual(acp.runtime.permissions?.listPending('app'), []);
  assert.deepEqual(acp.messages.filter((message) => message.kind === 'error').map((message) => message.content),
    ['Antigravity tool approval was denied.']);

  const prompt = acp.sent.find((frame) => frame.method === 'session/prompt');
  acp.reply(prompt?.id, { stopReason: 'end_turn' });
  await acp.run;
  assert.ok(acp.sent.some((frame) => frame.method === 'session/close'));
  assert.equal(acp.messages.at(-1)?.kind, 'complete');
  assert.equal(acp.messages.at(-1)?.success, true);
});

test('AGY ACP tells the user once per approval, and a failing notification leaves the approval working', async (t) => {
  t.mock.method(sessionsDb, 'getSessionById', () => null);
  t.mock.method(sessionsDb, 'getSessionByProviderSessionId', () => null);
  const reported: AnyRecord[] = [];
  t.mock.method(notificationPreferencesDb, 'getPreferences', () => {
    reported.push({});
    throw new Error('notification lookup failed');
  });
  const acp = createAcpHarness(null, {}, [], {}, 1);
  await tick();
  assert.equal(reported.length, 0);

  acp.ask('permit-1');
  assert.equal(reported.length, 1);
  const [pending] = (acp.runtime.permissions?.listPending('app') ?? []) as AnyRecord[];
  acp.runtime.permissions?.resolve(pending.requestId, { allow: true });
  assert.deepEqual(acp.result('permit-1'), { outcome: { outcome: 'selected', optionId: 'yes' } });
  assert.equal(reported.length, 1, 'an answered approval is not reported again');

  acp.reply(acp.sent.find((frame) => frame.method === 'session/prompt')?.id, { stopReason: 'end_turn' });
  await acp.run;
  assert.equal(acp.messages.at(-1)?.success, true);
});

test('AGY ACP waits two minutes, explains a timeout, and leaves the turn able to finish', async (t) => {
  const acp = createAcpHarness();
  await tick();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  acp.ask('permit-timeout');
  const [pending] = (acp.runtime.permissions?.listPending('app') ?? []) as AnyRecord[];
  t.mock.timers.tick(119_999);
  assert.equal(acp.result('permit-timeout'), undefined);
  t.mock.timers.tick(1);
  assert.deepEqual(acp.result('permit-timeout'), { outcome: { outcome: 'cancelled' } });
  assert.equal(acp.messages.filter((message) => message.kind === 'permission_cancelled').length, 1);
  assert.deepEqual(acp.runtime.permissions?.listPending('app'), []);
  acp.runtime.permissions?.resolve(pending.requestId, { allow: true });
  assert.equal(acp.sent.filter((frame) => frame.id === 'permit-timeout').length, 1);
  assert.deepEqual(acp.messages.filter((message) => message.kind === 'error').map((message) => message.content),
    ['Antigravity tool approval timed out.']);
  t.mock.timers.reset();

  acp.reply(acp.sent.find((frame) => frame.method === 'session/prompt')?.id, { stopReason: 'end_turn' });
  await acp.run;
  assert.equal(acp.messages.at(-1)?.kind, 'complete');
  assert.equal(acp.messages.at(-1)?.success, true);
});

test('AGY ACP applies the selected variant and waits for tool arguments before rendering a Bash row', async () => {
  const acp = createAcpHarness('existing-native', { model: 'gemini-4-hydrogen', effort: 'low' }, [
    { id: 'model', category: 'model', currentValue: 'neon', options: [{ value: 'gemini-4-hydrogen' }] },
    { id: 'thought_level', currentValue: 'high', options: [{ value: 'high' }, { value: 'low' }] },
  ]);
  await tick();
  assert.deepEqual(acp.sent.filter((frame) => frame.method === 'session/set_config_option')
    .map(({ params }) => [params.configId, params.value]), [
    ['model', 'gemini-4-hydrogen'],
    ['thought_level', 'low'],
  ]);

  const sendUpdate = (update: AnyRecord) => emitEvent(acp.child, {
    jsonrpc: '2.0', method: 'session/update',
    params: { sessionId: 'existing-native', update: { toolCallId: 'tool-1', ...update } },
  });
  sendUpdate({ sessionUpdate: 'tool_call', name: 'run_command', status: 'pending' });
  assert.equal(acp.messages.some((message) => message.kind === 'tool_use'), false);
  sendUpdate({ sessionUpdate: 'tool_call_update', rawInput: { CommandLine: 'printf hello' }, status: 'in_progress' });
  sendUpdate({ sessionUpdate: 'tool_call_update', rawOutput: 'hello', status: 'completed' });

  const calls = acp.messages.filter((message) => message.kind === 'tool_use');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.toolName, 'Bash');
  assert.equal(calls[0]?.toolInput.command, 'printf hello');
  const result = acp.messages.find((message) => message.kind === 'tool_result');
  assert.equal(result?.toolId, calls[0]?.toolId);
  assert.equal(result?.content, 'hello');
  const prompt = acp.sent.find((frame) => frame.method === 'session/prompt');
  acp.reply(prompt?.id, { stopReason: 'end_turn' });
  await acp.run;
});

test('AGY ACP leaves the model as the CLI has it on "Default"', async () => {
  const acp = createAcpHarness('existing-native', { model: 'default' }, [
    { id: 'model', category: 'model', currentValue: 'neon', options: [{ value: 'neon' }] },
    { id: 'thought_level', currentValue: 'high', options: [{ value: 'high' }] },
  ]);
  await tick();
  assert.equal(acp.sent.some((frame) => frame.method === 'session/set_config_option'), false);
  const prompt = acp.sent.find((frame) => frame.method === 'session/prompt');
  assert.ok(prompt);
  acp.reply(prompt.id, { stopReason: 'end_turn' });
  await acp.run;
});

test('AGY ACP resumes the same conversation, refuses unsafe options and retracts a pending request on abort', async () => {
  const acp = createAcpHarness('existing-native');
  await tick();
  assert.equal(acp.getProviderSessionId(), 'existing-native');
  assert.equal(acp.sent.find((frame) => frame.method === 'session/resume')?.params.sessionId, 'existing-native');
  assert.equal(acp.messages.some((message) => message.kind === 'session_created'), false);

  acp.ask('wrong-session', 'other-native');
  acp.ask('scope-too-wide', 'existing-native', [{ optionId: 'yes', kind: 'allow_always' }]);
  for (const id of ['wrong-session', 'scope-too-wide']) {
    assert.deepEqual(acp.result(id), { outcome: { outcome: 'cancelled' } });
  }
  assert.deepEqual(acp.runtime.permissions?.listPending('app'), []);

  acp.ask('ambiguous-rejection', 'existing-native', [
    { optionId: 'approve', kind: 'allow_once' },
    { optionId: 'other', kind: 'reject_once' },
    { optionId: 'other', kind: 'allow_always' },
  ]);
  const [ambiguous] = (acp.runtime.permissions?.listPending('app') ?? []) as AnyRecord[];
  assert.ok(ambiguous);
  acp.runtime.permissions?.resolve(ambiguous.requestId, { allow: false });
  assert.deepEqual(acp.result('ambiguous-rejection'), { outcome: { outcome: 'cancelled' } });

  acp.ask('withdrawn');
  emitEvent(acp.child, { jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: 'withdrawn' } });
  assert.deepEqual(acp.result('withdrawn'), { outcome: { outcome: 'cancelled' } });
  acp.ask('waiting');
  const [request] = (acp.runtime.permissions?.listPending('app') ?? []) as AnyRecord[];
  assert.ok(request);
  assert.equal(await acp.runtime.abort('app'), true);
  await acp.run;
  acp.runtime.permissions?.resolve(request.requestId, { allow: true });
  assert.ok(acp.sent.some((frame) => frame.method === 'session/cancel'));
  assert.deepEqual(acp.result('waiting'), { outcome: { outcome: 'cancelled' } });
  assert.equal(acp.messages.filter((message) => message.kind === 'permission_cancelled').length, 2);
  assert.deepEqual(acp.runtime.permissions?.listPending('app'), []);
  assert.deepEqual(acp.child.signals, [], 'give ACP a chance to save the cancelled conversation before sending signals');
});

test('AGY without ACP uses protected headless mode and surfaces native denied actions without failing the turn', async () => {
  const probe = createFakeProcess();
  const print = createFakeProcess();
  const args: string[][] = [];
  const runtime = createAntigravityRuntime({ mcpProvider: withProjectServers(), spawnProcess: (_command, flags) => {
    args.push(flags);
    return (args.length === 1 ? probe : print) as never;
  } });
  const { writer, messages } = createWriter();
  writer.isWebSocketWriter = true;
  const run = runtime.run('print fallback', { sessionId: 'app' }, writer, createRuntimeContext());
  await tick();
  probe.stderr.write('agy: unknown command "acp"');
  probe.emit('close', 1, null);
  await tick();
  assert.equal(args.length, 2);
  const flags = args[1];
  assert.equal(flags.includes('--dangerously-skip-permissions'), false);
  assert.equal(flags.includes('--dangerously-skip-permissions=false'), true);
  assert.deepEqual(JSON.parse(flags[flags.indexOf('--settings') + 1]), { agentMode: '', toolPermission: 'request-review' });
  emitInit(print);
  emitEvent(print, { event: 'result', result: {
    conversation_id: 'native-id', status: 'SUCCESS', response: 'response still delivered',
    denied_actions: [{ action: 'command', display_name: 'Bash' }, { action: 'write_file' }],
  } });
  print.emit('close', 0, null);
  await run;
  const notice = messages.find((message) => message.kind === 'error');
  assert.match(notice?.content, /blocked these actions: Bash, write_file/);
  assert.match(notice?.content, /Headless runs automatically deny/);
  assert.match(notice?.content, /permission rules/);
  assert.equal(messages.some((message) => message.kind === 'permission_request'), false);
  assert.deepEqual(readReplies(messages), ['response still delivered']);
  assert.equal(messages.at(-1)?.kind, 'complete');
  assert.equal(messages.at(-1)?.success, true);
});

test('AGY does not replay a submitted ACP turn through headless mode', async () => {
  const acp = createAcpHarness();
  await tick();
  const prompt = acp.sent.find((frame) => frame.method === 'session/prompt');
  const failure = assert.rejects(acp.run, /prompt unsupported/);
  emitEvent(acp.child, { jsonrpc: '2.0', id: prompt?.id, error: { code: -32601, message: 'prompt unsupported' } });
  await failure;
  assert.equal(acp.sent.filter((frame) => frame.method === 'session/prompt').length, 1);
  assert.deepEqual(acp.flags(), ['acp', '--dangerously-skip-permissions=false']);
});

test('AGY runs every mode except bypass over ACP and switches the native session to it', async () => {
  for (const [permissionMode, modeId] of [['auto', 'auto'], ['acceptEdits', 'accept-edits'], ['plan', 'plan']]) {
    const acp = createAcpHarness(null, { permissionMode });
    await tick();
    assert.deepEqual(acp.flags(), ['acp', '--dangerously-skip-permissions=false'], permissionMode);
    assert.equal(acp.sent.find((frame) => frame.method === 'session/set_mode')?.params.modeId, modeId);
    const prompt = acp.sent.find((frame) => frame.method === 'session/prompt');
    acp.reply(prompt?.id, { stopReason: 'end_turn' });
    await acp.run;
  }
});

test('AGY falls back to headless mode when the ACP session does not offer the chosen mode', async () => {
  const probe = createFakeProcess();
  const print = createFakeProcess();
  const sent: AnyRecord[] = [];
  const args: string[][] = [];
  probe.stdin.on('data', (data) => {
    const frame = JSON.parse(String(data));
    sent.push(frame);
    if (frame.method === 'initialize') {
      emitEvent(probe, { jsonrpc: '2.0', id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (frame.method === 'session/new') {
      emitEvent(probe, { jsonrpc: '2.0', id: frame.id, result: {
        sessionId: 'acp-native', modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'plan' }] },
      } });
    }
  });
  probe.stdin.on('finish', () => probe.emit('close', 0, null));
  const runtime = createAntigravityRuntime({ mcpProvider: withProjectServers(), spawnProcess: (_command, flags) => {
    args.push(flags);
    return (args.length === 1 ? probe : print) as never;
  } });
  const { writer } = createWriter();
  writer.isWebSocketWriter = true;
  const run = runtime.run('hi', { sessionId: 'app', permissionMode: 'acceptEdits' }, writer, createRuntimeContext());
  for (let i = 0; i < 5 && args.length < 2; i += 1) await tick();
  assert.equal(sent.some((frame) => frame.method === 'session/set_mode'), false);
  assert.equal(sent.some((frame) => frame.method === 'session/prompt'), false, 'never prompt in the wrong mode');
  assert.equal(args.length, 2);
  assert.equal(args[1][args[1].indexOf('--mode') + 1], 'accept-edits');
  finish(print); await run;
});

test('AGY asks for approval in the same chat when the CLI does not offer Auto, and says so once', async () => {
  const children: Array<{ child: FakeProcess; args: string[]; sent: AnyRecord[] }> = [];
  const runtime = createAntigravityRuntime({ mcpProvider: withProjectServers(), spawnProcess: (_command, args) => {
    const child = createFakeProcess();
    const sent: AnyRecord[] = [];
    child.stdin.on('data', (data) => {
      const frame = JSON.parse(String(data));
      sent.push(frame);
      const results: Record<string, AnyRecord> = {
        initialize: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } },
        'session/new': { sessionId: 'acp-native', modes: {
          currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'plan' }],
        } },
      };
      if (frame.method === 'session/prompt') {
        emitEvent(child, { jsonrpc: '2.0', id: 'ask', method: 'session/request_permission', params: {
          sessionId: 'acp-native', options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
          toolCall: { name: 'run_command', toolCallId: 'call_1', rawInput: { CommandLine: 'ls -la' } },
        } });
      } else if (frame.method) emitEvent(child, { jsonrpc: '2.0', id: frame.id, result: results[frame.method] ?? {} });
    });
    child.stdin.on('finish', () => child.emit('close', 0, null));
    children.push({ child, args, sent });
    return child as never;
  } });
  const { writer, messages } = createWriter();
  writer.isWebSocketWriter = true;

  for (const turn of [0, 1]) {
    const run = runtime.run('list it', { sessionId: 'app', permissionMode: 'auto' }, writer, createRuntimeContext());
    await tick();
    const { child, sent } = children[turn];
    assert.equal(sent.find((frame) => frame.method === 'session/set_mode')?.params.modeId, 'default');
    const [request] = (runtime.permissions?.listPending('app') ?? []) as AnyRecord[];
    assert.ok(request, 'the command waits for the user instead of being refused');
    runtime.permissions?.resolve(request.requestId, { allow: true });
    assert.deepEqual(sent.find((frame) => frame.id === 'ask')?.result, { outcome: { outcome: 'selected', optionId: 'allow' } });
    emitEvent(child, { jsonrpc: '2.0', id: sent.find((frame) => frame.method === 'session/prompt')?.id, result: { stopReason: 'end_turn' } });
    await run;
  }

  assert.deepEqual(children.map(({ args }) => args[0]), ['acp', 'acp'], 'no headless run, which would refuse the command');
  assert.equal(messages.some((message) => message.kind === 'error'), false);
  const notices = messages.filter((message) => message.kind === 'task_notification');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].status, 'info');
  assert.match(notices[0].summary, /Auto isn't available here/);
});

test('AGY ACP hands the project\'s MCP servers to new and resumed sessions', async () => {
  const servers = [{ name: 'docs', command: 'node', args: ['server.js'], env: [] }];
  for (const [providerSessionId, method] of [[null, 'session/new'], ['existing-native', 'session/resume']] as const) {
    const acp = createAcpHarness(providerSessionId, {}, [], {}, null, servers);
    await tick();
    assert.deepEqual(acp.sent.find((frame) => frame.method === method)?.params.mcpServers, servers);
    acp.reply(acp.sent.find((frame) => frame.method === 'session/prompt')?.id, { stopReason: 'end_turn' });
    await acp.run;
  }
});

test('AGY ACP gives live replies and tool calls the ids their saved rows have', async (context) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-live-ids-'));
  context.after(() => rm(home, { recursive: true, force: true }));
  context.mock.method(os, 'homedir', () => home);
  // The second turn of a conversation, as the CLI saves it: two calls at once, then one without a word before it.
  const saved = [
    { step_index: 6, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'please run the tool' },
    { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'I will read both.', tool_calls: [
      { name: 'read_file', args: { Path: '"a.txt"' } }, { name: 'read_file', args: { Path: '"b.txt"' } },
    ] },
    { step_index: 8, source: 'MODEL', type: 'GENERIC', content: 'alpha' },
    { step_index: 9, source: 'MODEL', type: 'GENERIC', content: 'beta' },
    { step_index: 10, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"ls"' } }] },
    { step_index: 11, source: 'MODEL', type: 'GENERIC', content: 'a.txt b.txt' },
    { step_index: 12, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Both read.' },
    { step_index: 13, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Done.' },
  ];
  const transcriptPath = path.join(home, 'transcript.jsonl');
  await writeFile(transcriptPath, saved.map((step) => JSON.stringify(step)).join('\n'));
  const conversations = path.join(home, '.gemini', 'antigravity-cli', 'conversations');
  await mkdir(conversations, { recursive: true });
  const db = new Database(path.join(conversations, 'existing-native.db'));
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)');
  const addStep = db.prepare('INSERT INTO steps VALUES (?, ?, ?)');
  // The response that makes a call names it as well.
  for (const [index, type, payload] of [
    [7, 15, 'call_1 call_2'], [8, 132, 'call_1'], [9, 132, 'call_2'], [10, 15, 'call_3'], [11, 132, 'call_3'],
  ] as const) addStep.run(index, type, Buffer.from(`\x0a\x06${payload}\x12`));
  db.close();

  const acp = createAcpHarness('existing-native', { streamsText: true });
  await tick();
  const update = (fields: AnyRecord) => emitEvent(acp.child, {
    jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'existing-native', update: fields },
  });
  const say = (step: number, text: string) => update({
    sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, messageId: `step-${step}`,
  });
  const call = (toolCallId: string, name: string, rawInput: AnyRecord) => update({
    sessionUpdate: 'tool_call', toolCallId, name, status: 'in_progress', rawInput,
  });
  const complete = (toolCallId: string, output: string) => update({
    sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', rawOutput: { output, exit_code: 0 },
  });
  say(7, 'I will ');
  say(7, 'read both.');
  call('call_1', 'read_file', { Path: 'a.txt' });
  call('call_2', 'read_file', { Path: 'b.txt' });
  complete('call_2', 'beta');
  complete('call_1', 'alpha');
  call('call_3', 'run_command', { CommandLine: 'ls' });
  complete('call_3', 'a.txt b.txt');
  say(12, '\n\nBoth read.');
  say(13, '\n\nDone.');
  // A call the database does not know, as after a change in the CLI.
  call('call_unknown', 'run_command', { CommandLine: 'pwd' });
  acp.reply(acp.sent.find((frame) => frame.method === 'session/prompt')?.id, { stopReason: 'end_turn' });
  await acp.run;

  const describe = (rows: AnyRecord[]) => rows
    .filter((row) => ['text', 'tool_use', 'tool_result'].includes(row.kind) && row.role !== 'user')
    .map((row) => [row.id, row.kind, row.toolId ?? row.content].join(' ')).sort();
  const live = acp.messages.filter((message) => !String(message.id).includes('call_unknown'));
  const history = await sessionsProvider.fetchHistory('app', { providerSessionId: 'existing-native', transcriptPath });
  assert.deepEqual(describe(live), describe(history.messages));
  assert.equal(describe(live).length, 9);
  assert.equal(acp.messages.find((message) => message.id === 'app-11')?.content, 'a.txt b.txt');
  assert.equal(acp.messages.find((message) => message.toolInput?.command === 'pwd')?.id, 'app-call_unknown-call');
});

test('AGY bypass mode keeps the headless skip-permissions run', async () => {
  const child = createFakeProcess();
  let args: string[] = [];
  const runtime = createAntigravityRuntime({ spawnProcess: (_command, flags) => { args = flags; return child as never; } });
  const { writer } = createWriter();
  writer.isWebSocketWriter = true;
  const run = runtime.run('hi', { sessionId: 'app', permissionMode: 'bypassPermissions' }, writer, createRuntimeContext());
  await tick();
  assert.equal(args.includes('acp'), false);
  assert.equal(args.includes('--dangerously-skip-permissions'), true);
  finish(child); await run;
});
