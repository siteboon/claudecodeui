import assert from 'node:assert/strict';
import * as nodeCrypto from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import express from 'express';

import { createAgentRouter } from '../agent.routes.js';

type AgentDependencies = Parameters<typeof createAgentRouter>[0];

function createDependencies(
  overrides: Partial<AgentDependencies> = {},
): AgentDependencies {
  const unexpectedProviderCall = async (): Promise<never> => {
    throw new Error('Provider runtime should not be called');
  };

  return {
    fileSystem: {} as AgentDependencies['fileSystem'],
    crypto: nodeCrypto,
    homeDirectory: () => '/home/test',
    spawnProcess: (() => { throw new Error('spawn should not run'); }) as unknown as
      AgentDependencies['spawnProcess'],
    platformMode: true,
    users: { getFirstUser: () => ({ id: 1, username: 'test-user' }) },
    apiKeys: { validateApiKey: () => undefined },
    githubTokens: { getActiveGithubToken: () => null },
    projects: { createProjectPath: () => ({ outcome: 'created' }) },
    models: {} as AgentDependencies['models'],
    sessions: {
      getSessionById: () => null,
      getSessionByProviderSessionId: () => null,
      createAppSession: () => ({ sessionId: 'app-session-1' }),
    },
    // A registry stand-in: the runtime writes straight to the audience, which
    // is all the tests above this file's registration tests need.
    runs: {
      startRun: ((input: { connection: { send(data: string): void } | null }) => ({
        // The gateway writer's shape: a runtime that feature-detects it (codex)
        // hands it objects to serialize, as the real one expects.
        writer: { isWebSocketWriter: true, send: (data: unknown) => input.connection?.send(JSON.stringify(data)), getSessionId: () => null },
        events: [],
      })) as unknown as AgentDependencies['runs']['startRun'],
      completeRunIfCurrent: () => undefined,
      isProcessing: () => false,
    },
    queryClaude: unexpectedProviderCall as AgentDependencies['queryClaude'],
    queryCursor: unexpectedProviderCall as AgentDependencies['queryCursor'],
    queryCodex: unexpectedProviderCall as AgentDependencies['queryCodex'],
    queryOpenCode: unexpectedProviderCall as AgentDependencies['queryOpenCode'],
    queryAntigravity: unexpectedProviderCall as AgentDependencies['queryAntigravity'],
    GithubClient: class {} as unknown as AgentDependencies['GithubClient'],
    ...overrides,
  };
}

async function withAgentServer(
  dependencies: AgentDependencies,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use('/api/agent', createAgentRouter(dependencies));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('Agent route rejects missing project input before invoking provider dependencies', async () => {
  await withAgentServer(createDependencies(), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'Inspect this project', stream: false }),
    });
    const body = await response.json() as { error: string };

    assert.equal(response.status, 400);
    assert.equal(body.error, 'Either githubUrl or projectPath is required');
  });
});

test('Agent route validates API keys through the injected repository', async () => {
  const receivedKeys: string[] = [];
  await withAgentServer(createDependencies({
    platformMode: false,
    apiKeys: {
      validateApiKey: (apiKey) => {
        receivedKeys.push(apiKey);
        return undefined;
      },
    },
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'invalid-key' },
      body: JSON.stringify({ projectPath: '/workspace/project', message: 'Run' }),
    });
    assert.equal(response.status, 401);
  });

  assert.deepEqual(receivedKeys, ['invalid-key']);
});

test('Agent route rejects GitHub lookalike hosts before cloning', async () => {
  await withAgentServer(createDependencies(), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        githubUrl: 'https://github.com.evil.example/owner/repo',
        message: 'Run',
        stream: false,
      }),
    });
    const body = await response.json() as { error: string };

    assert.equal(response.status, 500);
    assert.equal(body.error, 'Invalid GitHub URL');
  });
});

test('GitHub cloning keeps credentials out of arguments and remote URL', async () => {
  const token = 'secret-token';
  let cloneArgs: readonly string[] = [];
  let cloneEnvironment: NodeJS.ProcessEnv | undefined;
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => { throw new Error('missing'); },
      mkdir: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    githubTokens: { getActiveGithubToken: () => token },
    spawnProcess: ((_command: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
      cloneArgs = args;
      cloneEnvironment = options.env;
      process.nextTick(() => child.emit('error', new Error('expected test failure')));
      return child;
    }) as unknown as AgentDependencies['spawnProcess'],
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        githubUrl: 'https://github.com/owner/repo.git',
        message: 'Run',
        stream: false,
      }),
    });
    assert.equal(response.status, 500);
  });

  assert.deepEqual(cloneArgs.slice(0, 5), [
    'clone', '--depth', '1', '--', 'https://github.com/owner/repo.git',
  ]);
  assert.equal(cloneArgs.length, 6);
  assert.equal(cloneArgs.join(' ').includes(token), false);
  assert.equal(cloneEnvironment?.CLOUDCLI_GITHUB_TOKEN, token);
  assert.equal(cloneEnvironment?.GIT_CONFIG_KEY_0, 'credential.helper');
  assert.equal(cloneEnvironment?.GIT_CONFIG_VALUE_0, '');
  assert.equal(cloneEnvironment?.GIT_CONFIG_KEY_1, 'credential.https://github.com.helper');
});

test('Agent route reuses a matching checkout without cloning or deleting it', async () => {
  const spawnedArguments: string[][] = [];
  const removedPaths: string[] = [];
  const spawnProcess = ((_command: string, args: readonly string[]) => {
    spawnedArguments.push([...args]);
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    process.nextTick(() => {
      child.stdout.end('https://github.com/owner/repo.git\n');
      child.emit('close', 0);
    });
    return child;
  }) as unknown as AgentDependencies['spawnProcess'];

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
      rm: async (targetPath: string) => { removedPaths.push(targetPath); },
    } as unknown as AgentDependencies['fileSystem'],
    spawnProcess,
    models: {
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'default-model' }),
    } as unknown as AgentDependencies['models'],
    queryClaude: (async () => undefined) as AgentDependencies['queryClaude'],
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        githubUrl: 'https://github.com/owner/repo.git',
        projectPath: '/home/test/.claude/external-projects/existing',
        message: 'Run',
        stream: false,
        cleanup: true,
      }),
    });
    assert.equal(response.status, 200);
  });

  assert.deepEqual(spawnedArguments, [['config', '--get', 'remote.origin.url']]);
  assert.deepEqual(removedPaths, []);
});

test('Agent route starts opencode on the catalog default when the request names no model', async () => {
  const opencodeCalls: { model?: string }[] = [];

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async (provider: string) => ({ OPTIONS: [], DEFAULT: `${provider}-catalog-default` }),
    } as unknown as AgentDependencies['models'],
    queryOpenCode: (async (_prompt: string, options: { model?: string }) => {
      opencodeCalls.push(options);
    }) as unknown as AgentDependencies['queryOpenCode'],
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectPath: '/home/test/project',
        message: 'Run',
        provider: 'opencode',
        stream: false,
      }),
    });
    assert.equal(response.status, 200);
  });

  assert.deepEqual(opencodeCalls.map((call) => call.model), ['opencode-catalog-default']);
});

test('Agent route starts codex on the catalog default when the request names no model', async () => {
  const codexCalls: { model?: string }[] = [];

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    models: {
      // `getProviderModels` resolves to a `ProviderModelsDefinition` - `OPTIONS`
      // and `DEFAULT`, with nothing wrapped around it.
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'catalog-default' }),
    } as unknown as AgentDependencies['models'],
    queryCodex: (async (_prompt: string, options: { model?: string }) => {
      codexCalls.push(options);
    }) as unknown as AgentDependencies['queryCodex'],
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectPath: '/home/test/project',
        message: 'Run',
        provider: 'codex',
        stream: false,
      }),
    });
    assert.equal(response.status, 200);
  });

  assert.deepEqual(codexCalls.map((call) => call.model), ['catalog-default']);
});

/**
 * Runs one Agent request with no `model` against stub catalogs and returns the
 * model each provider runtime was started with, plus the catalogs read.
 */
async function runWithoutModel(
  provider: 'claude' | 'cursor',
  catalogs: Record<string, { OPTIONS: { value: string; isCustom?: boolean }[]; DEFAULT: string; CUSTOM_MODELS_ONLY?: boolean }>,
  requestedModel?: string,
): Promise<{ models: (string | undefined)[]; catalogReads: string[] }> {
  const models: (string | undefined)[] = [];
  const catalogReads: string[] = [];
  const recordModel = (async (_prompt: string, options: { model?: string }) => {
    models.push(options.model);
  }) as unknown as AgentDependencies['queryClaude'];

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async (catalogProvider: string) => {
        catalogReads.push(catalogProvider);
        return catalogs[catalogProvider];
      },
    } as unknown as AgentDependencies['models'],
    queryClaude: recordModel,
    queryCursor: recordModel,
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectPath: '/home/test/project',
        message: 'Run',
        provider,
        stream: false,
        ...(requestedModel ? { model: requestedModel } : {}),
      }),
    });
    assert.equal(response.status, 200);
  });

  return { models, catalogReads };
}

async function startClaudeRunWith(extraBody: Record<string, unknown>): Promise<{ unattended?: boolean; permissionMode?: string; enforcePermissionMode?: boolean }> {
  const runOptions: { unattended?: boolean; permissionMode?: string; enforcePermissionMode?: boolean }[] = [];
  await withAgentServer(createDependencies({
    fileSystem: { access: async () => undefined } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async () => ({ OPTIONS: [{ value: 'sonnet' }], DEFAULT: 'sonnet' }),
    } as unknown as AgentDependencies['models'],
    queryClaude: (async (_prompt: string, options: { unattended?: boolean }) => {
      runOptions.push(options);
    }) as unknown as AgentDependencies['queryClaude'],
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectPath: '/home/test/project', message: 'Run', provider: 'claude', stream: false, ...extraBody }),
    });
    assert.equal(response.status, 200);
  });

  assert.equal(runOptions.length, 1);
  return runOptions[0];
}

test('Agent route marks a Claude run unattended by default, as no person can answer an MCP server there', async () => {
  assert.equal((await startClaudeRunWith({})).unattended, true);
});

test('Agent route runs Claude attended when the caller says a person is watching', async () => {
  const attended = await startClaudeRunWith({ unattended: false });
  assert.equal(attended.unattended, false);
  // The runtime test pins that onElicitation survives this mode.
  assert.equal(attended.permissionMode, 'bypassPermissions');
  // curl -d sends every field as a string, as it does for stream and cleanup.
  assert.equal((await startClaudeRunWith({ unattended: 'false' })).unattended, false);
});

test('Agent route keeps a Claude run unattended for any value other than false', async () => {
  // Waiting on a form nobody sees holds the run, so a malformed value keeps the declining default.
  for (const value of [true, 'true', 'no', 0, null]) {
    assert.equal((await startClaudeRunWith({ unattended: value })).unattended, true, `unattended: ${JSON.stringify(value)}`);
  }
});

test('Agent route starts Claude and Cursor on the first custom model while only custom models are listed', async () => {
  // What the Providers service returns with "Use only my models" on.
  const customOnly = (value: string) => ({
    OPTIONS: [{ value, isCustom: true }, { value: `${value}-mini`, isCustom: true }],
    DEFAULT: value,
    CUSTOM_MODELS_ONLY: true,
  });
  const catalogs = { claude: customOnly('gateway/claude'), cursor: customOnly('gateway/cursor') };

  assert.deepEqual(await runWithoutModel('claude', catalogs), {
    models: ['gateway/claude'],
    catalogReads: ['claude'],
  });
  assert.deepEqual(await runWithoutModel('cursor', catalogs), {
    models: ['gateway/cursor'],
    catalogReads: ['cursor'],
  });
  // A model named in the request still wins.
  assert.deepEqual((await runWithoutModel('claude', catalogs, 'opus')).models, ['opus']);
  assert.deepEqual((await runWithoutModel('cursor', catalogs, 'gpt-5')).models, ['gpt-5']);
});

test('Agent route starts Claude on its built-in default and leaves Cursor to its CLI while built-in models are listed', async () => {
  const catalogs = {
    claude: {
      OPTIONS: [{ value: 'default', isCustom: false }, { value: 'gateway/claude', isCustom: true }],
      DEFAULT: 'default',
      CUSTOM_MODELS_ONLY: false,
    },
    cursor: {
      OPTIONS: [{ value: 'auto', isCustom: false }, { value: 'gateway/cursor', isCustom: true }],
      DEFAULT: 'auto',
      CUSTOM_MODELS_ONLY: false,
    },
  };

  // Claude's built-in DEFAULT is what its runtime falls back to anyway.
  assert.deepEqual((await runWithoutModel('claude', catalogs)).models, ['default']);
  // Cursor leaves the choice to its CLI, as before.
  assert.deepEqual((await runWithoutModel('cursor', catalogs)).models, [undefined]);

  // The flag on with no custom models lists the built-ins, so Cursor still
  // leaves the choice to its CLI.
  const flagWithoutCustomModels = {
    ...catalogs,
    cursor: { OPTIONS: [{ value: 'auto', isCustom: false }], DEFAULT: 'auto', CUSTOM_MODELS_ONLY: true },
  };
  assert.deepEqual((await runWithoutModel('cursor', flagWithoutCustomModels)).models, [undefined]);
});

test('Agent route reads no model catalog for a continued session of an unregistered provider', async () => {
  // A legacy row (e.g. 'gemini', removed in #964) has no catalog: the
  // Providers service throws "Unsupported provider" for it. Continuing such a
  // session runs no provider runtime, as before, instead of failing on the
  // catalog read.
  const catalogReads: string[] = [];

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async (catalogProvider: string) => {
        catalogReads.push(catalogProvider);
        throw new Error(`Unsupported provider "${catalogProvider}"`);
      },
    } as unknown as AgentDependencies['models'],
    sessions: {
      getSessionById: () => ({
        session_id: 'legacy-session',
        provider: 'gemini',
        provider_session_id: null,
        project_path: '/home/test/project',
      }),
      getSessionByProviderSessionId: () => null,
      createAppSession: () => { throw new Error('a continued session must not create a row'); },
    },
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectPath: '/home/test/project',
        message: 'Run',
        sessionId: 'legacy-session',
        stream: false,
      }),
    });
    assert.equal(response.status, 200);
  });

  assert.deepEqual(catalogReads, []);
});

test('Agent route keeps bypassing permissions when the request names no permissionMode', async () => {
  assert.equal((await startClaudeRunWith({})).permissionMode, 'bypassPermissions');
});

test('Agent route passes an allowed permissionMode to the Claude runtime', async () => {
  for (const mode of ['default', 'acceptEdits', 'plan']) {
    assert.equal((await startClaudeRunWith({ permissionMode: mode })).permissionMode, mode);
  }
});

test('Agent route maps permissionMode per provider and rejects modes a provider cannot honour', async () => {
  const codexModes: (string | undefined)[] = [];
  const dependencies = createDependencies({
    fileSystem: { access: async () => undefined } as unknown as AgentDependencies['fileSystem'],
    models: { getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'm' }) } as unknown as AgentDependencies['models'],
    queryCodex: (async (_prompt: string, options: { permissionMode?: string }) => {
      codexModes.push(options.permissionMode);
    }) as unknown as AgentDependencies['queryCodex'],
  });
  await withAgentServer(dependencies, async (baseUrl) => {
    const post = (body: Record<string, unknown>) => fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectPath: '/home/test/project', message: 'Run', stream: false, ...body }),
    });
    assert.equal((await post({ provider: 'codex', permissionMode: 'acceptEdits' })).status, 200);
    // Codex `default` is refused: the Codex runtime cannot surface approval requests, so none could be answered.
    for (const [provider, permissionMode] of [['codex', 'default'], ['codex', 'plan'], ['cursor', 'default'], ['claude', 'yolo'], ['claude', 42]]) {
      const response = await post({ provider, permissionMode });
      assert.equal(response.status, 400, `${provider}/${String(permissionMode)}`);
      assert.match(((await response.json()) as { error: string }).error, /permissionMode must be one of/);
    }
  });
  assert.deepEqual(codexModes, ['acceptEdits']);
});

test('Agent capabilities list the permission modes per provider behind the same API key check', async () => {
  await withAgentServer(createDependencies(), async (baseUrl) => {
    const body = await (await fetch(`${baseUrl}/api/agent/capabilities`)).json() as { permissionModes: Record<string, string[]> };
    assert.deepEqual(body.permissionModes.cursor, ['bypassPermissions']);
    assert.deepEqual(body.permissionModes.antigravity, ['bypassPermissions']);
    assert.deepEqual(body.permissionModes.codex, ['bypassPermissions', 'acceptEdits']);
    assert.ok(body.permissionModes.claude.includes('acceptEdits'));
  });
  await withAgentServer(createDependencies({ platformMode: false }), async (baseUrl) => {
    assert.equal((await fetch(`${baseUrl}/api/agent/capabilities`)).status, 401);
  });
});

test('Agent session status reports whether a run is in progress without starting one', async () => {
  const row = { session_id: 'app-1', provider_session_id: 'prov-1', provider: 'codex', project_path: '/p' };
  let processing = true;
  const dependencies = createDependencies({
    sessions: {
      getSessionById: (id: string) => (id === 'app-1' ? row : null),
      getSessionByProviderSessionId: (id: string) => (id === 'prov-1' ? row : null),
      createAppSession: () => { throw new Error('must not create'); },
    } as unknown as AgentDependencies['sessions'],
    runs: {
      ...createDependencies().runs,
      startRun: (() => { throw new Error('must not start'); }) as unknown as AgentDependencies['runs']['startRun'],
      isProcessing: () => processing,
    },
  });
  await withAgentServer(dependencies, async (baseUrl) => {
    const byProvider = await (await fetch(`${baseUrl}/api/agent/sessions/prov-1`)).json() as Record<string, unknown>;
    assert.deepEqual(byProvider, {
      sessionId: 'app-1',
      providerSessionId: 'prov-1',
      provider: 'codex',
      processing: true,
      needsInput: false,
      pendingApprovalCount: 0,
    });
    processing = false;
    assert.equal(((await (await fetch(`${baseUrl}/api/agent/sessions/app-1`)).json()) as { processing: boolean }).processing, false);
    assert.equal((await fetch(`${baseUrl}/api/agent/sessions/nope`)).status, 404);
  });
});

test('Agent route enforces an explicitly requested Claude mode and leaves the implicit default as before', async () => {
  const explicit = await startClaudeRunWith({ permissionMode: 'default' });
  assert.equal(explicit.permissionMode, 'default');
  assert.equal(explicit.enforcePermissionMode, true);
  const implicit = await startClaudeRunWith({});
  assert.equal(implicit.permissionMode, 'bypassPermissions');
  assert.equal(implicit.enforcePermissionMode, false);
});
test('Agent route admits Antigravity with the supported headless permission mode', async () => {
  const modes: (string | undefined)[] = [];
  const dependencies = createDependencies({
    fileSystem: { access: async () => undefined } as unknown as AgentDependencies['fileSystem'],
    models: { getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'agy-model' }) } as unknown as AgentDependencies['models'],
    queryAntigravity: (async (_prompt: string, options: { permissionMode?: string }) => {
      modes.push(options.permissionMode);
    }) as unknown as AgentDependencies['queryAntigravity'],
  });
  await withAgentServer(dependencies, async (baseUrl) => {
    const post = (permissionMode?: string) => fetch(`${baseUrl}/api/agent`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'antigravity', projectPath: '/home/test/project', message: 'Run', stream: false, permissionMode }),
    });
    assert.equal((await post()).status, 200);
    assert.equal((await post('bypassPermissions')).status, 200);
    assert.equal((await post('default')).status, 400);
    assert.equal((await post('plan')).status, 400);
  });
  assert.deepEqual(modes, ['bypassPermissions', 'bypassPermissions']);
});

const SESSION_ROW_CLAUDE = { session_id: 'session-app', provider_session_id: 'session-native', provider: 'claude', project_path: '/home/test/app' };
const SESSION_ROW_CODEX = { session_id: 'worker-app', provider_session_id: 'worker-native', provider: 'codex', project_path: '/home/test/app-worktree' };

test('Agent capabilities advertise sessionAbort, sessionMessages, and needsInput', async () => {
  await withAgentServer(createDependencies(), async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/agent/capabilities`);
    assert.equal(res.status, 200);
    const body = await res.json() as Record<string, unknown>;
    assert.equal(body.sessionAbort, true);
    assert.equal(body.sessionMessages, true);
    assert.equal(body.needsInput, true);
  });
});

test('Agent session status includes needsInput and pendingApprovalCount from runtime', async () => {
  const approvals = [{ requestId: 'req-1' }, { requestId: 'req-2' }];
  const deps = createDependencies({
    sessions: {
      getSessionById: (id) => (id === 'session-app' ? SESSION_ROW_CLAUDE : null),
      getSessionByProviderSessionId: () => null,
      createAppSession: () => ({ sessionId: 'unused' }),
    },
    runs: {
      ...createDependencies().runs,
      isProcessing: (id) => id === 'session-app',
    },
    runtime: {
      abort: async () => true,
      getPendingApprovalsForSession: (id) => (id === 'session-app' ? approvals : []),
    },
  });
  await withAgentServer(deps, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/agent/sessions/session-app`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      sessionId: 'session-app',
      providerSessionId: 'session-native',
      provider: 'claude',
      processing: true,
      needsInput: true,
      pendingApprovalCount: 2,
    });
  });
});

test('Agent session abort cancels an active run and is idempotent when idle', async () => {
  const abortedCalls: Array<{ provider: string; sessionId: string }> = [];
  const completedCalls: Array<{ exitCode?: number; aborted?: boolean }> = [];
  let activeRun: { appSessionId: string; provider: string; status: 'running' | 'completed' } | null = {
    appSessionId: 'worker-app',
    provider: 'codex',
    status: 'running',
  };
  const deps = createDependencies({
    sessions: {
      getSessionById: (id) => (id === 'worker-app' ? SESSION_ROW_CODEX : null),
      getSessionByProviderSessionId: (id) => (id === 'worker-native' ? SESSION_ROW_CODEX : null),
      createAppSession: () => ({ sessionId: 'unused' }),
    },
    runs: {
      ...createDependencies().runs,
      getRun: ((id: string) => (id === 'worker-app' ? activeRun : undefined)) as unknown as AgentDependencies['runs']['getRun'],
      completeRunIfCurrent: ((_run: unknown, outcome: { exitCode?: number; aborted?: boolean }) => {
        completedCalls.push(outcome);
        if (activeRun) activeRun = { ...activeRun, status: 'completed' };
      }) as unknown as AgentDependencies['runs']['completeRunIfCurrent'],
    },
    runtime: {
      abort: async (provider, sessionId) => {
        abortedCalls.push({ provider, sessionId });
        return true;
      },
      getPendingApprovalsForSession: () => [],
    },
  });

  await withAgentServer(deps, async (baseUrl) => {
    const missing = await fetch(`${baseUrl}/api/agent/sessions/unknown/abort`, { method: 'POST' });
    assert.equal(missing.status, 404);

    // Resolving by provider-native id aborts the active run.
    const first = await fetch(`${baseUrl}/api/agent/sessions/worker-native/abort`, { method: 'POST' });
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { sessionId: 'worker-app', aborted: true, wasProcessing: true });

    // Second call when already idle is idempotent and does not call runtime.abort again.
    const second = await fetch(`${baseUrl}/api/agent/sessions/worker-app/abort`, { method: 'POST' });
    assert.equal(second.status, 200);
    assert.deepEqual(await second.json(), { sessionId: 'worker-app', aborted: false, wasProcessing: false });
  });

  assert.deepEqual(abortedCalls, [{ provider: 'codex', sessionId: 'worker-app' }]);
  assert.deepEqual(completedCalls, [{ exitCode: 0, aborted: true }]);
});

test('Agent session messages strictly filter transcript rows, support includeToolSummary, and paginate from tail', async () => {
  const rawTranscript = [
    { id: 'm1', kind: 'text', role: 'user', timestamp: '2026-01-01T00:00:01Z', content: 'First prompt' },
    { id: 'm2', kind: 'thinking', role: 'assistant', timestamp: '2026-01-01T00:00:02Z', content: 'SECRET REASONING' },
    {
      id: 'm3', kind: 'tool_use', role: 'assistant', timestamp: '2026-01-01T00:00:03Z',
      toolName: 'Edit', toolInput: { file_path: 'src/app.ts', new_string: 'HUGE FILE CONTENT' },
      toolResult: { content: 'RAW STDOUT BLOB', isError: false },
    },
    {
      id: 'm4', kind: 'tool_use', role: 'assistant', timestamp: '2026-01-01T00:00:04Z',
      toolName: 'Bash', toolInput: { command: 'npm test' },
      toolResult: { content: 'FAILED STACK TRACE', isError: true },
    },
    { id: 'm5', kind: 'tool_result', role: 'user', timestamp: '2026-01-01T00:00:05Z', content: 'RAW TOOL RESULT' },
    { id: 'm6', kind: 'text', role: 'assistant', timestamp: '2026-01-01T00:00:06Z', content: 'First reply' },
    { id: 'm7', kind: 'text', role: 'user', timestamp: '2026-01-01T00:00:07Z', content: 'Second prompt' },
    { id: 'm8', kind: 'text', role: 'assistant', timestamp: '2026-01-01T00:00:08Z', content: 'Second reply' },
  ];
  const deps = createDependencies({
    sessions: {
      getSessionById: (id) => (id === 'session-app' ? SESSION_ROW_CLAUDE : null),
      getSessionByProviderSessionId: () => null,
      createAppSession: () => ({ sessionId: 'unused' }),
      fetchHistory: async () => ({ messages: rawTranscript, total: rawTranscript.length, hasMore: false, offset: 0, limit: null }),
    },
  });

  await withAgentServer(deps, async (baseUrl) => {
    const missing = await fetch(`${baseUrl}/api/agent/sessions/nope/messages`);
    assert.equal(missing.status, 404);

    const badLimit = await fetch(`${baseUrl}/api/agent/sessions/session-app/messages?limit=0`);
    assert.equal(badLimit.status, 400);

    // Default includeToolSummary=0: only user/assistant visible text, no thinking, no raw tool output.
    const plainRes = await fetch(`${baseUrl}/api/agent/sessions/session-app/messages?limit=2&offset=0`);
    assert.equal(plainRes.status, 200);
    const plain = await plainRes.json() as { messages: Array<{ id: string; role: string; kind: string; text: string }>; total: number; hasMore: boolean };
    assert.equal(plain.total, 4);
    assert.equal(plain.hasMore, true);
    assert.deepEqual(plain.messages.map((m) => [m.id, m.role, m.text]), [
      ['m7', 'user', 'Second prompt'],
      ['m8', 'assistant', 'Second reply'],
    ]);

    // Older page via offset=2.
    const olderRes = await fetch(`${baseUrl}/api/agent/sessions/session-app/messages?limit=2&offset=2`);
    const older = await olderRes.json() as { messages: Array<{ id: string; text: string }>; hasMore: boolean };
    assert.equal(older.hasMore, false);
    assert.deepEqual(older.messages.map((m) => m.id), ['m1', 'm6']);

    // includeToolSummary=1 includes compact one-line tool summaries without raw output or thinking.
    const summaryRes = await fetch(`${baseUrl}/api/agent/sessions/session-app/messages?includeToolSummary=1`);
    const withTools = await summaryRes.json() as { messages: Array<{ id: string; kind: string; text: string }>; total: number };
    assert.equal(withTools.total, 6);
    const serialized = JSON.stringify(withTools);
    assert.equal(serialized.includes('SECRET REASONING'), false);
    assert.equal(serialized.includes('RAW STDOUT BLOB'), false);
    assert.equal(serialized.includes('RAW TOOL RESULT'), false);
    assert.deepEqual(
      withTools.messages.filter((m) => m.kind === 'tool_summary').map((m) => m.text),
      ['[edited src/app.ts]', '[command npm test (failed)]'],
    );
  });
});

test('Agent session abort keeps the run active when runtime cancellation returns false', async () => {
  const abortedCalls: Array<{ provider: string; sessionId: string }> = [];
  const completedCalls: Array<{ exitCode?: number; aborted?: boolean }> = [];
  const activeRun = {
    appSessionId: 'session-app',
    provider: 'claude',
    status: 'running' as const,
  };
  const deps = createDependencies({
    sessions: {
      getSessionById: (id) => (id === 'session-app' ? SESSION_ROW_CLAUDE : null),
      getSessionByProviderSessionId: () => null,
      createAppSession: () => ({ sessionId: 'unused' }),
    },
    runs: {
      ...createDependencies().runs,
      isProcessing: (id) => id === 'session-app' && activeRun.status === 'running',
      getRun: ((id: string) => (id === 'session-app' ? activeRun : undefined)) as unknown as AgentDependencies['runs']['getRun'],
      completeRunIfCurrent: ((_run: unknown, outcome: { exitCode?: number; aborted?: boolean }) => {
        completedCalls.push(outcome);
      }) as unknown as AgentDependencies['runs']['completeRunIfCurrent'],
    },
    runtime: {
      abort: async (provider, sessionId) => {
        abortedCalls.push({ provider, sessionId });
        return false;
      },
      getPendingApprovalsForSession: () => [],
    },
  });

  await withAgentServer(deps, async (baseUrl) => {
    const abortRes = await fetch(`${baseUrl}/api/agent/sessions/session-app/abort`, { method: 'POST' });
    assert.equal(abortRes.status, 200);
    assert.deepEqual(await abortRes.json(), { sessionId: 'session-app', aborted: false, wasProcessing: true });

    const statusRes = await fetch(`${baseUrl}/api/agent/sessions/session-app`);
    assert.equal(statusRes.status, 200);
    assert.equal(((await statusRes.json()) as { processing: boolean }).processing, true);
  });

  assert.deepEqual(abortedCalls, [{ provider: 'claude', sessionId: 'session-app' }]);
  assert.deepEqual(completedCalls, []);
});

test('Agent session messages parse serialized JSON tool inputs and tolerate malformed strings', async () => {
  const rawTranscript = [
    {
      id: 'c1', kind: 'tool_use', role: 'assistant', timestamp: '2026-01-01T00:00:01Z',
      toolName: 'Bash', toolInput: JSON.stringify({ command: 'npm run test' }),
      toolResult: { content: 'ok', isError: false },
    },
    {
      id: 'c2', kind: 'tool_use', role: 'assistant', timestamp: '2026-01-01T00:00:02Z',
      toolName: 'Edit', toolInput: JSON.stringify({ file_path: 'src/codex.ts' }),
      toolResult: { content: 'ok', isError: false },
    },
    {
      id: 'c3', kind: 'tool_use', role: 'assistant', timestamp: '2026-01-01T00:00:03Z',
      toolName: 'WebSearch', toolInput: JSON.stringify({ query: 'codex history format' }),
      toolResult: { content: 'ok', isError: false },
    },
    {
      id: 'c4', kind: 'tool_use', role: 'assistant', timestamp: '2026-01-01T00:00:04Z',
      toolName: 'Bash', toolInput: '{invalid json',
      toolResult: { content: 'ok', isError: false },
    },
    {
      id: 'c5', kind: 'tool_use', role: 'assistant', timestamp: '2026-01-01T00:00:05Z',
      toolName: 'CustomTool', toolInput: JSON.stringify(['not', 'an', 'object']),
      toolResult: { content: 'ok', isError: false },
    },
    {
      id: 'c6', kind: 'tool_use', role: 'assistant', timestamp: '2026-01-01T00:00:06Z',
      toolName: 'Bash', toolInput: JSON.stringify({ command: 'sleep 30' }),
    },
  ];
  const deps = createDependencies({
    sessions: {
      getSessionById: (id) => (id === 'worker-app' ? SESSION_ROW_CODEX : null),
      getSessionByProviderSessionId: () => null,
      createAppSession: () => ({ sessionId: 'unused' }),
      fetchHistory: async () => ({ messages: rawTranscript, total: rawTranscript.length, hasMore: false, offset: 0, limit: null }),
    },
  });

  await withAgentServer(deps, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/agent/sessions/worker-app/messages?includeToolSummary=1`);
    assert.equal(res.status, 200);
    const body = await res.json() as { messages: Array<{ kind: string; text: string }> };
    assert.deepEqual(
      body.messages.map((m) => m.text),
      [
        '[command npm run test (ok)]',
        '[edited src/codex.ts]',
        '[tool WebSearch codex history format]',
        '[command (ok)]',
        '[tool CustomTool]',
        '[command sleep 30 (running)]',
      ],
    );
  });
});
