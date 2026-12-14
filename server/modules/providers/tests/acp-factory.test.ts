import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import {
  createAcpAccountProbe,
  execCli,
  type AcpAccount,
  type AcpAccountProbe,
} from '@/modules/providers/acp/acp-account.js';
import { assertCliVersion, resolveCliBinary } from '@/modules/providers/acp/acp-binary.js';
import { createAcpModelCache } from '@/modules/providers/acp/acp-model-cache.js';
import { AcpProvider, type AcpProviderDefinition } from '@/modules/providers/acp/acp-provider.js';
import type { AcpProviderPreset } from '@/modules/providers/acp/acp-runtime.js';
import { antigravityPreset } from '@/modules/providers/list/antigravity/antigravity-preset.js';
import { antigravityDefinition } from '@/modules/providers/list/antigravity/antigravity.provider.js';
import type { IProviderMcp } from '@/shared/interfaces.js';

const patchHomeDir = (nextHomeDir: string) => {
  const original = os.homedir;
  (os as any).homedir = () => nextHomeDir;
  return () => {
    (os as any).homedir = original;
  };
};

// ---------------------------------------------------------------------------
// resolveCliBinary
// ---------------------------------------------------------------------------

const spec = { name: 'fakeagent', envVars: ['FAKE_AGENT_PATH', 'FAKE_AGENT_BIN'], fallbackDirs: [['.local', 'bin'], ['.fake', 'bin']] };

test('resolveCliBinary prefers the first non-empty env override, in order', () => {
  const isExecutable = () => true;
  assert.equal(
    resolveCliBinary(spec, { env: { FAKE_AGENT_PATH: ' /opt/a ', FAKE_AGENT_BIN: '/opt/b', PATH: '/usr/bin' }, isExecutable }),
    '/opt/a',
  );
  assert.equal(
    resolveCliBinary(spec, { env: { FAKE_AGENT_PATH: '  ', FAKE_AGENT_BIN: '/opt/b', PATH: '/usr/bin' }, isExecutable }),
    '/opt/b',
  );
});

test('resolveCliBinary returns the matched PATH executable before fallback dirs', () => {
  const checked: string[] = [];
  const onPath = path.join('/usr', 'bin', 'fakeagent');
  const fallback = path.join('/home/u', '.local', 'bin', 'fakeagent');
  const isExecutable = (filePath: string) => {
    checked.push(filePath);
    return filePath === onPath || filePath === fallback;
  };
  const resolved = resolveCliBinary(spec, {
    env: { PATH: ['/nope', '/usr/bin'].join(path.delimiter) },
    homeDirectory: '/home/u',
    isExecutable,
  });
  assert.equal(resolved, onPath);
  assert.ok(!checked.includes(fallback), 'fallback dirs are not consulted once PATH has the binary');
});

test('resolveCliBinary resolves a match on a relative PATH entry to an absolute path', () => {
  const relative = path.join('bin', 'fakeagent');
  const resolved = resolveCliBinary(spec, {
    env: { PATH: 'bin' },
    homeDirectory: '/home/u',
    isExecutable: (filePath) => filePath === relative,
  });
  assert.equal(resolved, path.resolve(relative));
  assert.ok(path.isAbsolute(resolved));
});

test('resolveCliBinary tries home fallback dirs in order, then falls back to the bare name', () => {
  const second = path.join('/home/u', '.fake', 'bin', 'fakeagent');
  const checked: string[] = [];
  const resolved = resolveCliBinary(spec, {
    env: { PATH: '/usr/bin' },
    homeDirectory: '/home/u',
    isExecutable: (filePath) => {
      checked.push(filePath);
      return filePath === second;
    },
  });
  assert.equal(resolved, second);
  assert.deepEqual(checked.slice(-2), [path.join('/home/u', '.local', 'bin', 'fakeagent'), second]);

  assert.equal(
    resolveCliBinary(spec, { env: { PATH: '/usr/bin' }, homeDirectory: '/home/u', isExecutable: () => false }),
    'fakeagent',
  );
  assert.equal(
    resolveCliBinary({ name: 'other', envVars: [] }, { env: {}, isExecutable: () => false }),
    'other',
  );
});

// ---------------------------------------------------------------------------
// createAcpModelCache
// ---------------------------------------------------------------------------

test('createAcpModelCache starts from its default and keeps the reported selection when valid', () => {
  const cache = createAcpModelCache({ OPTIONS: [{ value: 'base', label: 'Base' }], DEFAULT: 'base' });
  assert.equal(cache.get().DEFAULT, 'base');

  cache.update([]);
  assert.equal(cache.get().DEFAULT, 'base', 'an empty report keeps the previous list');

  const values = [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }];
  cache.update(values, 'b');
  assert.deepEqual(cache.get(), { OPTIONS: values, DEFAULT: 'b' });

  cache.update(values, 'missing');
  assert.equal(cache.get().DEFAULT, 'a', 'an unknown selection falls back to the first model');

  cache.update(values);
  assert.equal(cache.get().DEFAULT, 'a');
});

test('separate model caches do not share state', () => {
  const one = createAcpModelCache({ OPTIONS: [], DEFAULT: 'x' });
  const two = createAcpModelCache({ OPTIONS: [], DEFAULT: 'y' });
  one.update([{ value: 'z', label: 'Z' }]);
  assert.equal(one.get().DEFAULT, 'z');
  assert.equal(two.get().DEFAULT, 'y');
});

// ---------------------------------------------------------------------------
// createAcpAccountProbe
// ---------------------------------------------------------------------------

type Frame = { id?: number | string; method?: string; params?: unknown };
type Reply = { result?: unknown; error?: { code: number; message: string } };

/** A fake ACP agent that answers each request with `answer(method)` and logs lifecycle events. */
function fakeAgent(
  answer: (method: string, spawn: number) => Reply,
  events: string[] = [],
  /** Optional hold before replying, per spawn (1-based) and method. */
  gate?: (spawn: number, method: string) => Promise<void> | undefined,
) {
  const calls: string[] = [];
  let spawns = 0;
  const spawnProcess = (command: string) => {
    spawns += 1;
    const spawnIndex = spawns;
    events.push(`spawn:${command}`);
    const child = new EventEmitter() as ChildProcess;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    Object.assign(child, {
      stdin,
      stdout,
      stderr: new PassThrough(),
      exitCode: null,
      kill: () => {
        setImmediate(() => {
          events.push('exit');
          child.emit('exit', 0, null);
        });
        return true;
      },
    });
    readline.createInterface({ input: stdin }).on('line', (line) => {
      const frame = JSON.parse(line) as Frame;
      if (frame.id === undefined || !frame.method) return;
      calls.push(frame.method);
      const method = frame.method;
      const reply = () => stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: frame.id, ...answer(method, spawnIndex) })}\n`);
      const hold = gate?.(spawnIndex, method);
      if (hold) void hold.then(reply);
      else reply();
    });
    return child;
  };
  return { spawnProcess, calls, spawns: () => spawns };
}

const signedIn = (method: string): Reply => {
  if (method === 'initialize') {
    return { result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } };
  }
  if (method === 'session/new') {
    return {
      result: {
        sessionId: 'probe-1',
        models: { availableModels: [{ modelId: 'm-1', name: 'Model 1' }], currentModelId: 'm-1' },
        _meta: { fake: { user: 'dev@example.com' } },
      },
    };
  }
  return { result: null };
};

const signedOut = (method: string): Reply => (method === 'session/new'
  ? { error: { code: -32000, message: 'Authentication required' } }
  : signedIn(method));

function fakePreset(overrides: Partial<AcpProviderPreset> = {}): AcpProviderPreset {
  return { provider: 'antigravity', command: () => '/fake/agent', args: ['acp'], ...overrides };
}

const noDelete = async () => undefined;

test('a signed-in probe reads identity, refreshes models, and is cached', async () => {
  const models = createAcpModelCache({ OPTIONS: [], DEFAULT: 'none' });
  const probe = createAcpAccountProbe({
    preset: fakePreset({ updateModels: models.update }),
    signInHint: 'sign in to fake',
    readIdentity: (session) => {
      const user = (session._meta as { fake?: { user?: unknown } } | undefined)?.fake?.user;
      return typeof user === 'string' ? user : null;
    },
  });
  const agent = fakeAgent(signedIn);
  let clock = 0;
  const deps = { spawnProcess: agent.spawnProcess, now: () => clock, deleteSession: noDelete };

  const account = await probe.get({}, deps);
  assert.deepEqual(account, { authenticated: true, identity: 'dev@example.com', error: null });
  assert.deepEqual(agent.calls, ['initialize', 'session/new', 'session/close']);
  assert.equal(models.get().DEFAULT, 'm-1');

  clock += 4 * 60_000;
  assert.equal(await probe.get({}, deps), account, 'a signed-in result is reused for minutes');
  assert.equal(agent.spawns(), 1);

  clock += 2 * 60_000;
  await probe.get({}, deps);
  assert.equal(agent.spawns(), 2, 'and probed again after the signed-in TTL');

  await probe.get({ force: true }, deps);
  assert.equal(agent.spawns(), 3, 'force bypasses the cache');
});

test('a probe without readIdentity reports no identity', async () => {
  const probe = createAcpAccountProbe({ preset: fakePreset(), signInHint: 'hint' });
  const account = await probe.get({}, { spawnProcess: fakeAgent(signedIn).spawnProcess });
  assert.deepEqual(account, { authenticated: true, identity: null, error: null });
  assert.equal(probe.signInHint, 'hint');
});

test('a signed-out probe uses the sign-in hint and a short cache', async () => {
  const probe = createAcpAccountProbe({ preset: fakePreset(), signInHint: 'sign in to fake' });
  const agent = fakeAgent(signedOut);
  let clock = 1_000;
  const deps = { spawnProcess: agent.spawnProcess, now: () => clock, deleteSession: noDelete };

  const account = await probe.get({}, deps);
  assert.deepEqual(account, { authenticated: false, identity: null, error: 'sign in to fake' });
  clock += 5_000;
  await probe.get({}, deps);
  assert.equal(agent.spawns(), 1, 'reused within the short signed-out TTL');
  clock += 20_000;
  await probe.get({}, deps);
  assert.equal(agent.spawns(), 2, 'and retried soon after');

  // Errors that do not look like a sign-in problem are passed through.
  const broken = createAcpAccountProbe({ preset: fakePreset(), signInHint: 'sign in to fake' });
  const other = await broken.get({}, {
    spawnProcess: fakeAgent((method) => (method === 'initialize'
      ? { error: { code: -32603, message: 'agent crashed' } }
      : signedIn(method))).spawnProcess,
  });
  assert.equal(other.authenticated, false);
  assert.match(other.error ?? '', /agent crashed/);
});

test('an older probe that settles after a forced refresh does not overwrite its result', async () => {
  const probe = createAcpAccountProbe({ preset: fakePreset(), signInHint: 'hint' });
  let releaseFirst!: () => void;
  const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve; });
  // Spawn 1 is signed out and held on session/new; spawn 2 (the forced refresh) is signed in.
  const agent = fakeAgent(
    (method, spawn) => (spawn === 1 ? signedOut(method) : signedIn(method)),
    [],
    (spawn, method) => (spawn === 1 && method === 'session/new' ? firstHeld : undefined),
  );
  const deps = { spawnProcess: agent.spawnProcess, now: () => 0, deleteSession: noDelete };

  const older = probe.get({}, deps);
  const forced = await probe.get({ force: true }, deps);
  assert.equal(forced.authenticated, true);
  releaseFirst();
  assert.equal((await older).authenticated, false, 'the older caller still gets its own answer');

  const next = await probe.get({}, deps);
  assert.equal(next.authenticated, true, 'the cache keeps the newer forced result');
  assert.equal(agent.spawns(), 2);
});

test('concurrent callers share one probe; reset clears the cache', async () => {
  const probe = createAcpAccountProbe({ preset: fakePreset(), signInHint: 'hint' });
  const agent = fakeAgent(signedIn);
  const deps = { spawnProcess: agent.spawnProcess, now: () => 0, deleteSession: noDelete };
  const results: AcpAccount[] = await Promise.all([probe.get({}, deps), probe.get({}, deps), probe.get({}, deps)]);
  assert.equal(agent.spawns(), 1);
  assert.equal(results[0], results[1]);
  assert.equal(results[1], results[2]);

  probe.reset();
  await probe.get({}, deps);
  assert.equal(agent.spawns(), 2);
});

test('deleteSession runs after the agent exits, gets the binary, and its failure is ignored', async () => {
  const events: string[] = [];
  const deleted: Array<[string, string]> = [];
  const probe = createAcpAccountProbe({
    preset: fakePreset(),
    signInHint: 'hint',
    async deleteSession(binary, sessionId) {
      events.push('delete');
      deleted.push([binary, sessionId]);
    },
  });
  const account = await probe.get({ force: true }, { spawnProcess: fakeAgent(signedIn, events).spawnProcess });
  assert.equal(account.authenticated, true);
  assert.deepEqual(deleted, [['/fake/agent', 'probe-1']]);
  assert.deepEqual(events, ['spawn:/fake/agent', 'exit', 'delete']);

  // A signed-out agent created no session, so nothing is deleted.
  await probe.get({ force: true }, { spawnProcess: fakeAgent(signedOut).spawnProcess });
  assert.equal(deleted.length, 1);

  // A dependency override replaces the configured cleanup, and a failure does not fail the probe.
  const failing = createAcpAccountProbe({
    preset: fakePreset(),
    signInHint: 'hint',
    deleteSession: async () => {
      throw new Error('configured cleanup must not run');
    },
  });
  let overrideCalls = 0;
  const again = await failing.get({ force: true }, {
    spawnProcess: fakeAgent(signedIn).spawnProcess,
    deleteSession: async () => {
      overrideCalls += 1;
      throw new Error('busy');
    },
  });
  assert.equal(overrideCalls, 1);
  assert.deepEqual(again, { authenticated: true, identity: null, error: null });

  // Without any cleanup configured the probe still succeeds.
  const plain = createAcpAccountProbe({ preset: fakePreset(), signInHint: 'hint' });
  assert.equal((await plain.get({}, { spawnProcess: fakeAgent(signedIn).spawnProcess })).authenticated, true);
});

test('execCli escalates SIGTERM to SIGKILL and settles within a hard deadline', { skip: process.platform === 'win32' }, async () => {
  const startedAt = Date.now();
  await assert.rejects(
    execCli(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
      100,
      80,
    ),
    /timed out/,
  );
  assert.ok(Date.now() - startedAt < 2_000, 'SIGTERM-ignoring child should be SIGKILLed promptly');
});

test('probe cleanup escalates to SIGKILL and waits for confirmed exit before deleting session', async () => {
  const events: string[] = [];
  const spawnProcess = () => {
    events.push('spawn');
    const child = new EventEmitter() as ChildProcess;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    Object.assign(child, {
      stdin,
      stdout,
      stderr: new PassThrough(),
      exitCode: null,
      signalCode: null,
      kill: (signal?: NodeJS.Signals | number) => {
        events.push(`kill:${String(signal ?? 'SIGTERM')}`);
        if (signal === 'SIGKILL') {
          setTimeout(() => {
            Object.assign(child, { signalCode: 'SIGKILL' });
            events.push('exit');
            child.emit('exit', null, 'SIGKILL');
          }, 20);
        }
        return true;
      },
    });
    readline.createInterface({ input: stdin }).on('line', (line) => {
      const frame = JSON.parse(line) as Frame;
      if (frame.id === undefined || !frame.method) return;
      stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: frame.id, ...signedIn(frame.method) })}\n`);
    });
    return child;
  };
  const probe = createAcpAccountProbe({
    preset: fakePreset(),
    signInHint: 'hint',
    async deleteSession() {
      events.push('delete');
    },
  });
  const account = await probe.get({ force: true }, { spawnProcess, killGraceMs: 25 });
  assert.equal(account.authenticated, true);
  assert.deepEqual(events, ['spawn', 'kill:SIGTERM', 'kill:SIGKILL', 'exit', 'delete']);
});

// ---------------------------------------------------------------------------
// assertCliVersion and the agy preset's availability check
// ---------------------------------------------------------------------------

test('assertCliVersion uses one label for both errors when given a string', { skip: process.platform === 'win32' }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-factory-version-'));
  try {
    assert.throws(
      () => assertCliVersion(path.join(dir, 'missing'), 'Fake CLI', '1.0.0'),
      { message: 'Fake CLI is not installed or did not report a version' },
    );
    const old = await writeVersionScript(dir, '0.9.0');
    assert.throws(() => assertCliVersion(old, 'Fake CLI', '1.0.0'), { message: 'Fake CLI 1.0.0 or newer is required (found 0.9.0)' });
    assert.doesNotThrow(() => assertCliVersion(old, 'Fake CLI'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('agy assertAvailable keeps its exact missing and too-old messages', { skip: process.platform === 'win32' }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-factory-agy-'));
  const saved = { ANTIGRAVITY_BINARY_PATH: process.env.ANTIGRAVITY_BINARY_PATH, AGY_BINARY_PATH: process.env.AGY_BINARY_PATH };
  try {
    delete process.env.AGY_BINARY_PATH;
    process.env.ANTIGRAVITY_BINARY_PATH = path.join(dir, 'missing-agy');
    await assert.rejects(antigravityPreset.assertAvailable!(), {
      message: 'Antigravity CLI (agy) is not installed or did not report a version',
    });

    process.env.ANTIGRAVITY_BINARY_PATH = await writeVersionScript(dir, '1.5.11');
    await assert.rejects(antigravityPreset.assertAvailable!(), {
      message: 'Antigravity CLI 1.5.12 or newer is required (found 1.5.11)',
    });

    process.env.ANTIGRAVITY_BINARY_PATH = await writeVersionScript(dir, '1.5.12');
    await antigravityPreset.assertAvailable!();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// AcpProvider assembled from a definition
// ---------------------------------------------------------------------------

async function writeVersionScript(dir: string, version: string): Promise<string> {
  const script = path.join(dir, `agent-${version}`);
  await fs.writeFile(script, `#!/bin/sh\necho "fake-agent ${version}"\n`, { mode: 0o755 });
  return script;
}

function fakeAccountProbe(account: AcpAccount): AcpAccountProbe & {
  calls: number;
  forceFlags: Array<boolean | undefined>;
} {
  const probe = {
    signInHint: 'Not signed in; run fake login',
    calls: 0,
    forceFlags: [] as Array<boolean | undefined>,
    async get(options?: { force?: boolean }) {
      probe.calls += 1;
      probe.forceFlags.push(options?.force);
      return account;
    },
    reset() {},
  };
  return probe;
}

function fakeDefinition(overrides: Partial<AcpProviderDefinition> & { command?: string } = {}): AcpProviderDefinition {
  const { command = '/nonexistent/fake-agent', ...rest } = overrides;
  return {
    preset: fakePreset({ command: () => command, minimumVersion: '1.2.0' }),
    label: 'Fake CLI',
    models: createAcpModelCache({ OPTIONS: [{ value: 'fm', label: 'Fake Model' }], DEFAULT: 'fm' }),
    account: fakeAccountProbe({ authenticated: true, identity: 'Pro plan', error: null }),
    authMethod: 'fake',
    mcpConfig: ['.fake', 'config', 'mcp.json'],
    skillDirs: { project: ['.fake-proj', 'skills'], user: ['.fake-user', 'skills'] },
    ...rest,
  };
}

test('AcpProvider auth reports a missing CLI without probing the account', async () => {
  const account = fakeAccountProbe({ authenticated: true, identity: 'x', error: null });
  const provider = new AcpProvider(fakeDefinition({ account }));
  const status = await provider.auth.getStatus();
  assert.equal(status.provider, 'antigravity');
  assert.equal(status.installed, false);
  assert.equal(status.authenticated, false);
  assert.equal(status.method, null);
  assert.equal(status.error, 'Fake CLI is not installed');
  assert.equal(account.calls, 0);
});

test('AcpProvider auth reports a CLI older than the minimum version', { skip: process.platform === 'win32' }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-factory-auth-'));
  try {
    const account = fakeAccountProbe({ authenticated: true, identity: 'x', error: null });
    const provider = new AcpProvider(fakeDefinition({ command: await writeVersionScript(dir, '1.1.9'), account }));
    const status = await provider.auth.getStatus();
    assert.equal(status.installed, true);
    assert.equal(status.installedVersion, '1.1.9');
    assert.equal(status.authenticated, false);
    assert.equal(status.error, 'Fake CLI 1.2.0 or newer is required');
    assert.equal(account.calls, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('AcpProvider auth reports the probed account when the CLI is supported', { skip: process.platform === 'win32' }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-factory-auth-'));
  try {
    const command = await writeVersionScript(dir, '1.2.0');
    const provider = new AcpProvider(fakeDefinition({ command }));
    assert.deepEqual(await provider.auth.getStatus(), {
      provider: 'antigravity',
      installed: true,
      installedVersion: '1.2.0',
      authenticated: true,
      email: 'Pro plan',
      method: 'fake',
    });

    const signedOutProvider = new AcpProvider(fakeDefinition({
      command,
      account: fakeAccountProbe({ authenticated: false, identity: null, error: null }),
    }));
    const status = await signedOutProvider.auth.getStatus();
    assert.equal(status.authenticated, false);
    assert.equal(status.method, null);
    assert.equal(status.error, 'Not signed in; run fake login', 'falls back to the probe sign-in hint');

    const erroredProvider = new AcpProvider(fakeDefinition({
      command,
      account: fakeAccountProbe({ authenticated: false, identity: null, error: 'boom' }),
    }));
    assert.equal((await erroredProvider.auth.getStatus()).error, 'boom');

    const forceProbe = fakeAccountProbe({ authenticated: true, identity: 'Pro plan', error: null });
    const forceProvider = new AcpProvider(fakeDefinition({ command, account: forceProbe }));
    await forceProvider.auth.getStatus({ force: true });
    assert.deepEqual(forceProbe.forceFlags, [true]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('AcpProvider models come from the definition cache', async () => {
  const definition = fakeDefinition();
  const provider = new AcpProvider(definition);
  assert.deepEqual(await provider.models.getSupportedModels(), { OPTIONS: [{ value: 'fm', label: 'Fake Model' }], DEFAULT: 'fm' });
  definition.models.update([{ value: 'n1', label: 'N1' }, { value: 'n2', label: 'N2' }], 'n2');
  assert.deepEqual(await provider.models.getCurrentActiveModel(), { model: 'n2' });
});

test('AcpProvider MCP reads and writes user stdio servers in the configured JSON file', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-factory-mcp-'));
  const restore = patchHomeDir(home);
  try {
    const configPath = path.join(home, '.fake', 'config', 'mcp.json');
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, JSON.stringify({
      keep: 'other settings',
      mcpServers: { existing: { command: 'node', args: ['a.js'] }, broken: { url: 'http://x' } },
    }), 'utf8');

    const provider = new AcpProvider(fakeDefinition());
    const listed = await provider.mcp.listServers();
    assert.deepEqual(listed.user.map((server) => server.name), ['existing']);
    assert.deepEqual(listed.project, []);
    assert.equal(listed.user[0]!.provider, 'antigravity');
    assert.equal(listed.user[0]!.transport, 'stdio');

    await provider.mcp.upsertServer({
      name: 'added', scope: 'user', transport: 'stdio', command: 'npx', args: ['-y', 'srv'], env: { K: 'v' },
    });
    const written = JSON.parse(await fs.readFile(configPath, 'utf8')) as Record<string, any>;
    assert.equal(written.keep, 'other settings');
    assert.deepEqual(written.mcpServers.added, { command: 'npx', args: ['-y', 'srv'], env: { K: 'v' } });
    assert.ok(written.mcpServers.existing);

    await assert.rejects(
      provider.mcp.upsertServer({ name: 'remote', scope: 'user', transport: 'http', url: 'http://x' }),
      'http transport is not supported',
    );
    await assert.rejects(
      provider.mcp.upsertServer({ name: 'proj', scope: 'project', transport: 'stdio', command: 'x' }),
      'only the user scope is supported',
    );

    const removed = await provider.mcp.removeServer({ name: 'added', scope: 'user' });
    assert.equal(removed.removed, true);
    const after = JSON.parse(await fs.readFile(configPath, 'utf8')) as Record<string, any>;
    assert.equal(after.mcpServers.added, undefined);

    // Concurrent upserts against the same JSON file must serialize the full read-modify-write.
    await Promise.all([
      provider.mcp.upsertServer({ name: 'concurrent-a', scope: 'user', transport: 'stdio', command: 'node', args: ['a.js'] }),
      provider.mcp.upsertServer({ name: 'concurrent-b', scope: 'user', transport: 'stdio', command: 'node', args: ['b.js'] }),
      provider.mcp.upsertServer({ name: 'concurrent-c', scope: 'user', transport: 'stdio', command: 'node', args: ['c.js'] }),
    ]);
    const afterConcurrent = JSON.parse(await fs.readFile(configPath, 'utf8')) as Record<string, any>;
    assert.deepEqual(Object.keys(afterConcurrent.mcpServers).sort(), ['broken', 'concurrent-a', 'concurrent-b', 'concurrent-c', 'existing']);
  } finally {
    restore();
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('AcpProvider uses a definition MCP provider when one is given', async () => {
  const created: string[] = [];
  const custom: IProviderMcp = {
    listServers: async () => ({ user: [], local: [], project: [] }),
    listServersForScope: async () => [],
    upsertServer: async () => {
      throw new Error('custom');
    },
    removeServer: async (input) => ({ removed: false, provider: 'antigravity', name: input.name, scope: 'user' }),
  };
  const provider = new AcpProvider(fakeDefinition({
    createMcp(id) {
      created.push(id);
      return custom;
    },
  }));
  assert.equal(provider.mcp, custom);
  assert.deepEqual(created, ['antigravity']);
});

test('AcpProvider skills come from the project and home directories in the definition', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-factory-skills-'));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  const restore = patchHomeDir(home);
  const writeSkill = async (skillsRoot: string, name: string) => {
    await fs.mkdir(path.join(skillsRoot, name), { recursive: true });
    await fs.writeFile(path.join(skillsRoot, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} skill\n---\n`, 'utf8');
  };
  try {
    await writeSkill(path.join(workspace, '.fake-proj', 'skills'), 'proj-skill');
    await writeSkill(path.join(home, '.fake-user', 'skills'), 'user-skill');
    // Directories of other layouts are ignored.
    await writeSkill(path.join(home, '.agents', 'skills'), 'foreign-skill');

    const provider = new AcpProvider(fakeDefinition());
    const skills = await provider.skills.listSkills({ workspacePath: workspace });
    const byName = Object.fromEntries(skills.map((skill) => [skill.name, skill]));
    assert.deepEqual(Object.keys(byName).sort(), ['proj-skill', 'user-skill']);
    assert.equal(byName['proj-skill']!.scope, 'project');
    assert.equal(byName['proj-skill']!.command, '/proj-skill');
    assert.equal(byName['user-skill']!.scope, 'user');
    assert.equal(byName['user-skill']!.provider, 'antigravity');
    assert.equal(
      byName['user-skill']!.sourcePath,
      path.join(home, '.fake-user', 'skills', 'user-skill', 'SKILL.md'),
    );
  } finally {
    restore();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('AcpProvider wires sessions and a no-op synchronizer for the definition provider', async () => {
  const provider = new AcpProvider(fakeDefinition());
  assert.equal(provider.id, 'antigravity');
  assert.equal(await provider.sessionSynchronizer.synchronize(), 0);
  assert.equal(await provider.sessionSynchronizer.synchronizeFile('x'), null);
  const messages = provider.sessions.normalizeMessage({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'hi' },
  }, 's1');
  assert.ok(messages.length > 0);
  assert.ok(messages.every((message) => message.provider === 'antigravity'));
  assert.deepEqual(antigravityDefinition.skillDirs, {
    project: ['.agents', 'skills'],
    user: ['.gemini', 'config', 'skills'],
  });
});
