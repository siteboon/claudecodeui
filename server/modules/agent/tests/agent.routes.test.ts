import assert from 'node:assert/strict';
import * as nodeCrypto from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import test, { after, before, mock } from 'node:test';

import express from 'express';

import { parseRepositoryUrl } from '@/modules/forges/index.js';

import { createAgentRouter } from '../agent.routes.js';

type AgentDependencies = Parameters<typeof createAgentRouter>[0];

// The route logs every step. Under `npm test` each file's output shares its
// stdout with the runner's serialized results, and this much of it makes
// Node's runner intermittently fail the whole file ("Unable to deserialize
// cloned data"). These tests assert on responses and calls, never on logs.
before(() => {
  mock.method(console, 'log', () => undefined);
  mock.method(console, 'error', () => undefined);
  mock.method(console, 'warn', () => undefined);
});
after(() => {
  mock.restoreAll();
});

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
    forgejoTokens: { getActiveForgejoToken: () => null },
    // Detection without the network or the credentials database: github.com
    // is GitHub, git.example.com is a Forgejo instance, anything else is unknown.
    forges: {
      resolveRepositoryForge: async (repositoryUrl: string, _userId: number, forgeOverride: 'github' | 'forgejo' | null = null) => {
        const repository = parseRepositoryUrl(repositoryUrl);
        if (!repository) return null;
        const detected = repository.host === 'github.com' ? 'github' : repository.host === 'git.example.com' ? 'forgejo' : null;
        const forge = forgeOverride ?? detected;
        return { repository, forge, instanceUrl: forge === 'forgejo' ? `${repository.webOrigin}${repository.basePath}` : null };
      },
      createForgejoPullRequest: async () => { throw new Error('Forgejo API should not be called'); },
      getForgejoDefaultBranch: async () => { throw new Error('Forgejo API should not be called'); },
    },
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
    assert.equal(body.error, 'Either repositoryUrl (or githubUrl) or projectPath is required');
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
    assert.match(body.error, /Unsupported repository host/);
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
  assert.equal(cloneEnvironment?.CLOUDCLI_GIT_TOKEN, token);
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

test('Forgejo cloning scopes the stored instance token to that instance', async () => {
  let cloneArgs: readonly string[] = [];
  let cloneEnvironment: NodeJS.ProcessEnv | undefined;
  const tokenLookups: Array<[number, string]> = [];
  const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => { throw new Error('missing'); },
      mkdir: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    forgejoTokens: {
      getActiveForgejoToken: (userId: number, instanceUrl: string) => {
        tokenLookups.push([userId, instanceUrl]);
        return 'forgejo-secret';
      },
    },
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
      body: JSON.stringify({ repositoryUrl: 'https://git.example.com/team/repo.git', message: 'Run', stream: false }),
    });
    assert.equal(response.status, 500);
  });

  assert.deepEqual(tokenLookups, [[1, 'https://git.example.com']]);
  assert.equal(cloneArgs[4], 'https://git.example.com/team/repo.git');
  assert.equal(cloneArgs.join(' ').includes('forgejo-secret'), false);
  assert.equal(cloneEnvironment?.CLOUDCLI_GIT_TOKEN, 'forgejo-secret');
  assert.equal(cloneEnvironment?.GIT_CONFIG_KEY_1, 'credential.https://git.example.com.helper');
});

test('Agent route rejects a forge value it does not know', async () => {
  await withAgentServer(createDependencies(), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectPath: '/home/test/project', message: 'Run', forge: 'gitlab', stream: false }),
    });
    assert.equal(response.status, 400);
  });
});

test('Agent route pushes a branch and opens a Forgejo pull request for an ssh Forgejo remote', async () => {
  const spawnedArguments: string[][] = [];
  const pullRequests: unknown[] = [];
  const pushEnvironments: Array<NodeJS.ProcessEnv | undefined> = [];
  const spawnProcess = ((_command: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
    spawnedArguments.push([...args]);
    if (args[0] === 'push') pushEnvironments.push(options.env);
    const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    process.nextTick(() => {
      if (args[0] === 'config') {
        child.stdout.end('git@git.example.com:team/repo.git\n');
      } else if (args[0] === 'log') {
        child.stdout.end('Add the feature');
      } else {
        child.stdout.end();
      }
      child.emit('close', 0);
    });
    return child;
  }) as unknown as AgentDependencies['spawnProcess'];

  let responseBody: { branch?: { name: string; url: string }; pullRequest?: { number: number; url: string } } = {};
  await withAgentServer(createDependencies({
    fileSystem: { access: async () => undefined } as unknown as AgentDependencies['fileSystem'],
    spawnProcess,
    models: {
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'default-model' }),
    } as unknown as AgentDependencies['models'],
    queryClaude: (async () => undefined) as AgentDependencies['queryClaude'],
    forgejoTokens: { getActiveForgejoToken: () => 'forgejo-secret' },
    forges: {
      ...createDependencies().forges,
      createForgejoPullRequest: async (input) => {
        pullRequests.push(input);
        return { number: 7, url: 'https://git.example.com/team/repo/pulls/7' };
      },
    },
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectPath: '/home/test/project',
        message: 'Add the feature',
        branchName: 'feature/thing',
        createPR: true,
        stream: false,
      }),
    });
    assert.equal(response.status, 200);
    responseBody = await response.json() as typeof responseBody;
  });

  assert.deepEqual(responseBody.branch, {
    name: 'feature/thing',
    url: 'https://git.example.com/team/repo/src/branch/feature/thing',
  });
  assert.deepEqual(responseBody.pullRequest, { number: 7, url: 'https://git.example.com/team/repo/pulls/7' });
  assert.ok(spawnedArguments.some((args) => args.join(' ') === 'push -u origin feature/thing'));
  // An ssh remote has no https origin to scope the token to: the push uses
  // the machine's ssh keys and never sees the token.
  const pushEnvironment = pushEnvironments[0];
  assert.equal(pushEnvironments.length, 1);
  assert.equal(pushEnvironment?.CLOUDCLI_GIT_TOKEN, undefined);
  assert.equal(Object.values(pushEnvironment ?? {}).includes('forgejo-secret'), false);
  assert.equal(pushEnvironment?.GIT_TERMINAL_PROMPT, '0');
  assert.equal(pullRequests.length, 1);
  const pullRequest = pullRequests[0] as { instanceUrl: string; token: string; head: string; base: string; title: string };
  assert.equal(pullRequest.instanceUrl, 'https://git.example.com');
  assert.equal(pullRequest.token, 'forgejo-secret');
  assert.equal(pullRequest.head, 'feature/thing');
  assert.equal(pullRequest.base, 'main');
  assert.equal(pullRequest.title, 'Add the feature');
});

/**
 * A git stand-in for the branch/PR path: `config` reports `remoteUrl`, every
 * other command succeeds. Records each command's arguments and, when asked,
 * each push's environment.
 */
function createGitRemoteSpawn(
  remoteUrl: string,
  spawnedArguments: string[][],
  pushEnvironments: Array<NodeJS.ProcessEnv | undefined> = [],
) {
  return ((_command: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
    spawnedArguments.push([...args]);
    if (args[0] === 'push') pushEnvironments.push(options.env);
    const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    process.nextTick(() => {
      child.stdout.end(args[0] === 'config' ? `${remoteUrl}\n` : '');
      child.emit('close', 0);
    });
    return child;
  }) as unknown as AgentDependencies['spawnProcess'];
}

for (const { remoteUrl, token, credentialOrigin } of [
  { remoteUrl: 'https://github.com/owner/repo.git', token: 'github-secret', credentialOrigin: 'https://github.com' },
  { remoteUrl: 'https://git.example.com/team/repo.git', token: 'forgejo-secret', credentialOrigin: 'https://git.example.com' },
]) {
  test(`Agent route pushes the branch to ${remoteUrl} with the token scoped to ${credentialOrigin}`, async () => {
    const spawnedArguments: string[][] = [];
    const pushEnvironments: Array<NodeJS.ProcessEnv | undefined> = [];
    let responseBody: { branch?: { name: string } } = {};

    await withAgentServer(createDependencies({
      fileSystem: { access: async () => undefined } as unknown as AgentDependencies['fileSystem'],
      spawnProcess: createGitRemoteSpawn(remoteUrl, spawnedArguments, pushEnvironments),
      models: {
        getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'default-model' }),
      } as unknown as AgentDependencies['models'],
      queryClaude: (async () => undefined) as AgentDependencies['queryClaude'],
      githubTokens: { getActiveGithubToken: () => 'github-secret' },
      forgejoTokens: { getActiveForgejoToken: () => 'forgejo-secret' },
    }), async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/agent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          projectPath: '/home/test/project',
          message: 'Add the feature',
          branchName: 'feature/thing',
          createBranch: true,
          stream: false,
        }),
      });
      assert.equal(response.status, 200);
      responseBody = await response.json() as typeof responseBody;
    });

    assert.equal(responseBody.branch?.name, 'feature/thing');
    const pushArguments = spawnedArguments.find((args) => args[0] === 'push');
    assert.deepEqual(pushArguments, ['push', '-u', 'origin', 'feature/thing']);
    assert.equal(spawnedArguments.flat().join(' ').includes(token), false);
    assert.equal(pushEnvironments.length, 1);
    const pushEnvironment = pushEnvironments[0];
    assert.equal(pushEnvironment?.CLOUDCLI_GIT_TOKEN, token);
    assert.equal(pushEnvironment?.GIT_CONFIG_KEY_0, 'credential.helper');
    assert.equal(pushEnvironment?.GIT_CONFIG_VALUE_0, '');
    assert.equal(pushEnvironment?.GIT_CONFIG_KEY_1, `credential.${credentialOrigin}.helper`);
    assert.equal(pushEnvironment?.GIT_TERMINAL_PROMPT, '0');
  });
}

for (const { remoteUrl, forge, expectedError } of [
  { remoteUrl: 'git@git.example.com:team/repo.git', forge: 'github', expectedError: /Invalid GitHub URL/ },
  { remoteUrl: 'git@github.com:owner/repo.git', forge: 'forgejo', expectedError: /github\.com is GitHub/ },
]) {
  test(`Agent route refuses forge "${forge}" for the remote ${remoteUrl} before pushing or opening a PR`, async () => {
    const spawnedArguments: string[][] = [];
    const pullRequests: unknown[] = [];
    let octokitCreated = false;
    let responseBody: { branch?: unknown; pullRequest?: { error?: string } } = {};

    await withAgentServer(createDependencies({
      fileSystem: { access: async () => undefined } as unknown as AgentDependencies['fileSystem'],
      spawnProcess: createGitRemoteSpawn(remoteUrl, spawnedArguments),
      models: {
        getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'default-model' }),
      } as unknown as AgentDependencies['models'],
      queryClaude: (async () => undefined) as AgentDependencies['queryClaude'],
      githubTokens: { getActiveGithubToken: () => 'github-secret' },
      forgejoTokens: { getActiveForgejoToken: () => 'forgejo-secret' },
      forges: {
        ...createDependencies().forges,
        createForgejoPullRequest: async (input) => {
          pullRequests.push(input);
          return { number: 1, url: 'unexpected' };
        },
      },
      GithubClient: class {
        constructor() { octokitCreated = true; }
      } as unknown as AgentDependencies['GithubClient'],
    }), async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/agent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          projectPath: '/home/test/project',
          message: 'Add the feature',
          branchName: 'feature/thing',
          createPR: true,
          forge,
          forgejoToken: 'request-forgejo-secret',
          stream: false,
        }),
      });
      assert.equal(response.status, 200);
      responseBody = await response.json() as typeof responseBody;
    });

    assert.match(responseBody.pullRequest?.error ?? '', expectedError);
    assert.equal(spawnedArguments.some((args) => args[0] === 'push'), false);
    assert.equal(spawnedArguments.some((args) => args[0] === 'checkout'), false);
    assert.deepEqual(pullRequests, []);
    assert.equal(octokitCreated, false);
  });
}

/**
 * Runs the branch/PR path of the route against a checkout whose origin is
 * `remoteUrl`, with both forges' pull request calls recorded: `pullRequestBases`
 * gets the base each one was opened against, `defaultBranchLookups` every
 * repository the forge was asked about.
 */
async function openPullRequestFor(
  remoteUrl: string,
  options: {
    requestBody?: Record<string, unknown>;
    /** What each forge reports as the default branch; an Error makes the lookup fail. */
    defaultBranch?: string | Error;
  } = {},
): Promise<{
  status: number;
  pullRequest?: { number?: number; url?: string; error?: string };
  pullRequestBases: string[];
  defaultBranchLookups: string[];
  agentRan: boolean;
}> {
  const pullRequestBases: string[] = [];
  const defaultBranchLookups: string[] = [];
  let agentRan = false;
  const reportDefaultBranch = (): string => {
    if (options.defaultBranch instanceof Error) throw options.defaultBranch;
    return options.defaultBranch ?? 'main';
  };

  let status = 0;
  let pullRequest: { number?: number; url?: string; error?: string } | undefined;
  await withAgentServer(createDependencies({
    fileSystem: { access: async () => undefined } as unknown as AgentDependencies['fileSystem'],
    spawnProcess: createGitRemoteSpawn(remoteUrl, []),
    models: {
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'default-model' }),
    } as unknown as AgentDependencies['models'],
    queryClaude: (async () => { agentRan = true; }) as AgentDependencies['queryClaude'],
    githubTokens: { getActiveGithubToken: () => 'github-secret' },
    forgejoTokens: { getActiveForgejoToken: () => 'forgejo-secret' },
    forges: {
      ...createDependencies().forges,
      getForgejoDefaultBranch: async (target) => {
        defaultBranchLookups.push(`forgejo:${target.instanceUrl}/${target.repository.owner}/${target.repository.repo}:${target.token}`);
        return reportDefaultBranch();
      },
      createForgejoPullRequest: async (input) => {
        pullRequestBases.push(input.base);
        return { number: 7, url: 'https://git.example.com/team/repo/pulls/7' };
      },
    },
    GithubClient: class {
      constructor(private readonly options: { auth: string }) {}

      repos = {
        get: async ({ owner, repo }: { owner: string; repo: string }) => {
          defaultBranchLookups.push(`github:${owner}/${repo}:${this.options.auth}`);
          return { data: { default_branch: reportDefaultBranch() } };
        },
      };

      pulls = {
        create: async ({ base }: { base: string }) => {
          pullRequestBases.push(base);
          return { data: { number: 42, html_url: 'https://github.com/owner/repo/pull/42' } };
        },
      };
    } as unknown as AgentDependencies['GithubClient'],
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectPath: '/home/test/project',
        message: 'Add the feature',
        branchName: 'feature/thing',
        createPR: true,
        stream: false,
        ...options.requestBody,
      }),
    });
    status = response.status;
    pullRequest = (await response.json() as { pullRequest?: typeof pullRequest }).pullRequest;
  });

  return { status, pullRequest, pullRequestBases, defaultBranchLookups, agentRan };
}

for (const { forge, remoteUrl, expectedLookup, expectedPullRequest } of [
  {
    forge: 'GitHub',
    remoteUrl: 'https://github.com/owner/repo.git',
    expectedLookup: 'github:owner/repo:github-secret',
    expectedPullRequest: { number: 42, url: 'https://github.com/owner/repo/pull/42' },
  },
  {
    forge: 'Forgejo',
    remoteUrl: 'https://git.example.com/team/repo.git',
    expectedLookup: 'forgejo:https://git.example.com/team/repo:forgejo-secret',
    expectedPullRequest: { number: 7, url: 'https://git.example.com/team/repo/pulls/7' },
  },
]) {
  test(`Agent route opens a ${forge} pull request against the repository's default branch`, async () => {
    const result = await openPullRequestFor(remoteUrl, { defaultBranch: 'master' });

    assert.equal(result.status, 200);
    assert.deepEqual(result.pullRequest, expectedPullRequest);
    assert.deepEqual(result.defaultBranchLookups, [expectedLookup]);
    assert.deepEqual(result.pullRequestBases, ['master']);
  });

  test(`Agent route opens a ${forge} pull request against baseBranch without asking for the default`, async () => {
    const result = await openPullRequestFor(remoteUrl, {
      defaultBranch: 'master',
      requestBody: { baseBranch: ' release/2.x ' },
    });

    assert.equal(result.status, 200);
    assert.deepEqual(result.pullRequest, expectedPullRequest);
    assert.deepEqual(result.defaultBranchLookups, []);
    assert.deepEqual(result.pullRequestBases, ['release/2.x']);
  });

  test(`Agent route falls back to main when ${forge} cannot be asked for the default branch`, async () => {
    const result = await openPullRequestFor(remoteUrl, { defaultBranch: new Error('lookup refused') });

    assert.equal(result.status, 200);
    assert.deepEqual(result.pullRequest, expectedPullRequest);
    assert.deepEqual(result.pullRequestBases, ['main']);
  });
}

test('Agent route refuses an invalid baseBranch before the agent runs', async () => {
  for (const baseBranch of ['bad branch', 'ends.lock', '..', 42, '   ']) {
    const result = await openPullRequestFor('https://git.example.com/team/repo.git', { requestBody: { baseBranch } });

    assert.equal(result.status, 400, String(baseBranch));
    assert.equal(result.agentRan, false, String(baseBranch));
    assert.deepEqual(result.pullRequestBases, [], String(baseBranch));
  }
});

test('Agent route treats an empty or null baseBranch as not given', async () => {
  for (const baseBranch of ['', null]) {
    const result = await openPullRequestFor('https://git.example.com/team/repo.git', {
      defaultBranch: 'develop',
      requestBody: { baseBranch },
    });

    assert.equal(result.status, 200, String(baseBranch));
    assert.deepEqual(result.pullRequestBases, ['develop'], String(baseBranch));
  }
});

test('Agent capabilities list the forges a run can clone from and open pull requests on', async () => {
  await withAgentServer(createDependencies(), async (baseUrl) => {
    const body = await (await fetch(`${baseUrl}/api/agent/capabilities`)).json() as { forges: string[] };
    assert.deepEqual(body.forges, ['github', 'forgejo']);
  });
});

test('Agent route refuses a link to a repository page before cloning', async () => {
  await withAgentServer(createDependencies(), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        repositoryUrl: 'https://git.example.com/team/repo/src/branch/main',
        message: 'Run',
        stream: false,
      }),
    });
    const body = await response.json() as { error: string };

    assert.equal(response.status, 500);
    assert.match(body.error, /link to a page of the repository/);
    assert.match(body.error, /Use https:\/\/git\.example\.com\/team\/repo$/);
  });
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
    assert.deepEqual(byProvider, { sessionId: 'app-1', providerSessionId: 'prov-1', provider: 'codex', processing: true });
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
