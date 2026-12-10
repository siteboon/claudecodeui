import assert from 'node:assert/strict';
import * as nodeCrypto from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import express from 'express';

import { createAgentRouter, normalizeGitHubUrl, redactRemoteUrl } from '../agent.routes.js';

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

async function flushAsyncWork(): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function createCleanupFileSystem(options: {
  directoryExists?: boolean;
} = {}) {
  const { directoryExists = true } = options;
  const realpathCalls: string[] = [];
  const removedPaths: string[] = [];
  let mkdirCalls = 0;

  const fileSystem = {
    access: directoryExists
      ? async () => undefined
      : async () => {
          throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        },
    mkdir: async () => {
      mkdirCalls += 1;
      return undefined;
    },
    realpath: async (targetPath: string) => {
      realpathCalls.push(targetPath);
      return targetPath;
    },
    rm: async (targetPath: string) => {
      removedPaths.push(targetPath);
    },
  } as unknown as AgentDependencies['fileSystem'];

  return {
    fileSystem,
    realpathCalls,
    removedPaths,
    getMkdirCalls: () => mkdirCalls,
  };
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

test('Agent route reuses a matching checkout without cloning or deleting it', async (t) => {
  const spawnedArguments: string[][] = [];
  const { fileSystem, realpathCalls, removedPaths, getMkdirCalls } = createCleanupFileSystem();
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
    fileSystem,
    spawnProcess,
    models: {
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'default-model' }),
    } as unknown as AgentDependencies['models'],
    queryClaude: (async () => undefined) as AgentDependencies['queryClaude'],
  }), async (baseUrl) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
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
      await response.json();

      t.mock.timers.tick(5000);
      await flushAsyncWork();
    } finally {
      t.mock.timers.reset();
    }
  });

  assert.deepEqual(spawnedArguments, [['config', '--get', 'remote.origin.url']]);
  assert.equal(getMkdirCalls(), 0);
  assert.deepEqual(realpathCalls, []);
  assert.deepEqual(removedPaths, []);
});

test('Agent route rejects an existing directory checked out to a different repository without cloning', async () => {
  const spawnedArguments: string[][] = [];
  const { fileSystem, realpathCalls, removedPaths, getMkdirCalls } = createCleanupFileSystem();
  const spawnProcess = ((_command: string, args: readonly string[]) => {
    spawnedArguments.push([...args]);
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    process.nextTick(() => {
      child.stdout.end('https://github.com/owner/other-repo.git\n');
      child.emit('close', 0);
    });
    return child;
  }) as unknown as AgentDependencies['spawnProcess'];

  await withAgentServer(createDependencies({
    fileSystem,
    spawnProcess,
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
    const body = await response.json() as { success: boolean; error: string };

    assert.equal(response.status, 500);
    assert.equal(body.success, false);
    assert.ok(
      body.error.includes('already exists with a different repository (https://github.com/owner/other-repo.git). Expected: https://github.com/owner/repo.git'),
    );
  });

  assert.deepEqual(spawnedArguments, [['config', '--get', 'remote.origin.url']]);
  assert.equal(getMkdirCalls(), 0);
  assert.deepEqual(realpathCalls, []);
  assert.deepEqual(removedPaths, []);
});

test('redactRemoteUrl strips credentials, queries and fragments and never echoes unparseable input', () => {
  const unparseable = '<unparseable remote URL>';
  const cases: Array<[string, string]> = [
    ['https://x-access-token:secret@github.com/owner/other.git', 'https://github.com/owner/other.git'],
    ['https://secret@github.com/owner/other.git', 'https://github.com/owner/other.git'],
    ['https://user:p@ss@github.com/owner/other.git', 'https://github.com/owner/other.git'],
    ['https://user:secret@github.com:badport/owner/other.git', unparseable],
    ['https://github.com/@scope/repo.git', 'https://github.com/@scope/repo.git'],
    ['ssh://user:pass@example.com/owner/repo.git', 'ssh://example.com/owner/repo.git'],
    ['git@github.com:owner/repo.git', 'github.com:owner/repo.git'],
    ['x-access-token:secret@github.com:owner/repo.git', unparseable],
    ['git@mirror.example:archive@github.com:owner/repo.git', unparseable],
    ['git@mirror.example:user:secret@github.com:owner/repo.git', unparseable],
    ['git@mirror.example:owner/other.git', 'mirror.example:owner/other.git'],
    ['user:secret@github.com/owner/repo.git', unparseable],
    ['https://github.com/owner/repo.git?token=secret#x', 'https://github.com/owner/repo.git'],
  ];

  for (const [input, expected] of cases) {
    const redacted = redactRemoteUrl(input);
    assert.equal(redacted, expected, input);
    assert.ok(!redacted.includes('secret'), input);
    assert.ok(!redacted.includes('pass'), input);
    assert.ok(!redacted.includes('ss@'), input);
    assert.ok(!redacted.includes('archive'), input);
  }
});

test('normalizeGitHubUrl matches equivalent GitHub remotes and rejects others', () => {
  const canonical = normalizeGitHubUrl('https://github.com/owner/repo');
  assert.equal(canonical, 'github.com/owner/repo');

  const matching = [
    'https://x-access-token:secret@github.com/owner/repo.git',
    'HTTPS://GitHub.com/Owner/Repo.GIT',
    'https://github.com/owner/repo/',
    'https://github.com/owner/repo.git?tab=readme#top',
    'git@github.com:owner/repo.git',
    'git@github.com:/owner/repo.git',
    'ssh://git@github.com/owner/repo.git',
    'ssh://git@github.com:22/owner/repo.git',
  ];
  for (const url of matching) {
    assert.equal(normalizeGitHubUrl(url), canonical, url);
  }

  const different = [
    'https://evil.example/owner/repo',
    'https://github.com:8443/owner/repo',
    'http://github.com/owner/repo',
    'https://github.com/owner/other',
  ];
  for (const url of different) {
    assert.notEqual(normalizeGitHubUrl(url), canonical, url);
  }

  // Git splits SCP remotes at the first `:`, so the host here is mirror.example and the rest is the path.
  const nestedAuthority = normalizeGitHubUrl('git@mirror.example:archive@github.com:owner/repo.git');
  assert.equal(nestedAuthority, 'mirror.example/archive@github.com:owner/repo');
  assert.notEqual(nestedAuthority, canonical);

  for (const url of [
    '',
    'not a url',
    'user:secret@github.com/owner/repo.git',
    'x-access-token:tok@github.com:owner/repo.git',
    'github.com:owner/repo.git',
    'https://github.com/',
    'https://github.com/.git',
    'git@github.com:.git',
    'file:///owner/repo',
    'git@github.com:owner/repo.git#backup',
    'git@github.com:owner/repo.git?foo=1',
    'git@github.com:owner/repo.git?',
    'ssh://git@github.com/owner/repo.git#backup',
    'ssh://git@github.com/owner/repo.git?foo=1',
    'ssh://git@github.com/owner/repo.git?',
    'ssh://git@github.com/owner/repo.git#',
  ]) {
    assert.equal(normalizeGitHubUrl(url), null, url);
  }
});

function createRemoteUrlSpawn(remoteUrl: string, spawnedArguments: string[][]): AgentDependencies['spawnProcess'] {
  return ((_command: string, args: readonly string[]) => {
    spawnedArguments.push([...args]);
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    process.nextTick(() => {
      child.stdout.end(`${remoteUrl}\n`);
      child.emit('close', 0);
    });
    return child;
  }) as unknown as AgentDependencies['spawnProcess'];
}

test('Agent route redacts embedded credentials from a different-repository rejection', async () => {
  const spawnedArguments: string[][] = [];
  const { fileSystem, realpathCalls, removedPaths, getMkdirCalls } = createCleanupFileSystem();

  await withAgentServer(createDependencies({
    fileSystem,
    spawnProcess: createRemoteUrlSpawn(
      'https://x-access-token:ghp_topsecret@github.com/owner/other-repo.git',
      spawnedArguments,
    ),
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
    const body = await response.json() as { success: boolean; error: string };

    assert.equal(response.status, 500);
    assert.equal(body.success, false);
    assert.ok(body.error.includes('https://github.com/owner/other-repo.git'));
    assert.ok(!body.error.includes('ghp_topsecret'));
    assert.ok(!body.error.includes('x-access-token'));
  });

  assert.deepEqual(spawnedArguments, [['config', '--get', 'remote.origin.url']]);
  assert.equal(getMkdirCalls(), 0);
  assert.deepEqual(realpathCalls, []);
  assert.deepEqual(removedPaths, []);
});

test('Agent route rejects a nested-authority SCP remote without echoing any part of it', async () => {
  const spawnedArguments: string[][] = [];
  const { fileSystem, realpathCalls, removedPaths, getMkdirCalls } = createCleanupFileSystem();

  await withAgentServer(createDependencies({
    fileSystem,
    spawnProcess: createRemoteUrlSpawn('git@mirror.example:archive@github.com:owner/repo.git', spawnedArguments),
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
    const body = await response.json() as { success: boolean; error: string };

    assert.equal(response.status, 500);
    assert.equal(body.success, false);
    assert.ok(body.error.includes(
      'already exists with a different repository (<unparseable remote URL>). Expected: https://github.com/owner/repo.git',
    ));
    assert.ok(!body.error.includes('archive'));
    assert.ok(!body.error.includes('mirror.example'));
  });

  assert.deepEqual(spawnedArguments, [['config', '--get', 'remote.origin.url']]);
  assert.equal(getMkdirCalls(), 0);
  assert.deepEqual(realpathCalls, []);
  assert.deepEqual(removedPaths, []);
});

test('Agent route reuses a matching checkout whose remote embeds credentials', async (t) => {
  const spawnedArguments: string[][] = [];
  const { fileSystem, realpathCalls, removedPaths, getMkdirCalls } = createCleanupFileSystem();

  await withAgentServer(createDependencies({
    fileSystem,
    spawnProcess: createRemoteUrlSpawn(
      'https://x-access-token:ghp_topsecret@github.com/owner/repo.git',
      spawnedArguments,
    ),
    models: {
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'default-model' }),
    } as unknown as AgentDependencies['models'],
    queryClaude: (async () => undefined) as AgentDependencies['queryClaude'],
  }), async (baseUrl) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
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
      await response.json();

      t.mock.timers.tick(5000);
      await flushAsyncWork();
    } finally {
      t.mock.timers.reset();
    }
  });

  assert.deepEqual(spawnedArguments, [['config', '--get', 'remote.origin.url']]);
  assert.equal(getMkdirCalls(), 0);
  assert.deepEqual(realpathCalls, []);
  assert.deepEqual(removedPaths, []);
});

test('Agent route rejects an existing non-git directory without cloning or deleting it', async () => {
  const spawnedArguments: string[][] = [];
  const { fileSystem, realpathCalls, removedPaths, getMkdirCalls } = createCleanupFileSystem();
  const spawnProcess = ((_command: string, args: readonly string[]) => {
    spawnedArguments.push([...args]);
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    process.nextTick(() => {
      child.stderr.end('fatal: not a git repository\n');
      child.emit('close', 128);
    });
    return child;
  }) as unknown as AgentDependencies['spawnProcess'];

  await withAgentServer(createDependencies({
    fileSystem,
    spawnProcess,
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        githubUrl: 'https://github.com/owner/repo.git',
        projectPath: '/home/test/.claude/external-projects/empty-dir',
        message: 'Run',
        stream: false,
        cleanup: true,
      }),
    });
    const body = await response.json() as { success: boolean; error: string };

    assert.equal(response.status, 500);
    assert.equal(body.success, false);
    assert.ok(
      body.error.includes('already exists but is not a valid git repository or git command failed'),
    );
  });

  assert.deepEqual(spawnedArguments, [['config', '--get', 'remote.origin.url']]);
  assert.equal(getMkdirCalls(), 0);
  assert.deepEqual(realpathCalls, []);
  assert.deepEqual(removedPaths, []);
});

test('Agent route rejects an existing SCP checkout with a literal fragment instead of matching HTTPS', async () => {
  const spawnedArguments: string[][] = [];
  const { fileSystem, realpathCalls, removedPaths, getMkdirCalls } = createCleanupFileSystem();

  await withAgentServer(createDependencies({
    fileSystem,
    spawnProcess: createRemoteUrlSpawn('git@github.com:owner/repo.git#backup', spawnedArguments),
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
    const body = await response.json() as { success: boolean; error: string };

    assert.equal(response.status, 500);
    assert.equal(body.success, false);
    assert.ok(
      body.error.includes('already exists with a different repository (github.com:owner/repo.git). Expected: https://github.com/owner/repo.git'),
    );
  });

  assert.deepEqual(spawnedArguments, [['config', '--get', 'remote.origin.url']]);
  assert.equal(getMkdirCalls(), 0);
  assert.deepEqual(realpathCalls, []);
  assert.deepEqual(removedPaths, []);
});

test('Agent route schedules delayed cleanup after cloning a fresh repository', async (t) => {
  const spawnedArguments: string[][] = [];
  const { fileSystem, realpathCalls, removedPaths, getMkdirCalls } = createCleanupFileSystem({
    directoryExists: false,
  });
  const spawnProcess = ((_command: string, args: readonly string[]) => {
    spawnedArguments.push([...args]);
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    process.nextTick(() => {
      child.emit('close', 0);
    });
    return child;
  }) as unknown as AgentDependencies['spawnProcess'];

  await withAgentServer(createDependencies({
    fileSystem,
    spawnProcess,
    models: {
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'default-model' }),
    } as unknown as AgentDependencies['models'],
    queryClaude: (async () => undefined) as AgentDependencies['queryClaude'],
  }), async (baseUrl) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const response = await fetch(`${baseUrl}/api/agent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          githubUrl: 'https://github.com/owner/repo.git',
          projectPath: '/home/test/.claude/external-projects/fresh-clone',
          message: 'Run',
          stream: false,
          cleanup: true,
        }),
      });
      assert.equal(response.status, 200);
      await response.json();

      assert.deepEqual(realpathCalls, []);
      assert.deepEqual(removedPaths, []);

      t.mock.timers.tick(5000);
      await flushAsyncWork();

      assert.deepEqual(realpathCalls, [
        '/home/test/.claude/external-projects',
        '/home/test/.claude/external-projects/fresh-clone',
      ]);
      assert.deepEqual(removedPaths, ['/home/test/.claude/external-projects/fresh-clone']);
    } finally {
      t.mock.timers.reset();
    }
  });

  assert.equal(getMkdirCalls(), 1);
  assert.deepEqual(spawnedArguments, [[
    'clone',
    '--depth',
    '1',
    '--',
    'https://github.com/owner/repo.git',
    '/home/test/.claude/external-projects/fresh-clone',
  ]]);
});

test('Agent route surfaces non-ENOENT access errors instead of attempting to clone', async () => {
  const spawnedArguments: string[][] = [];
  let mkdirCalls = 0;
  const spawnProcess = ((_command: string, args: readonly string[]) => {
    spawnedArguments.push([...args]);
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    return child;
  }) as unknown as AgentDependencies['spawnProcess'];

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      },
      mkdir: async () => { mkdirCalls += 1; return undefined; },
    } as unknown as AgentDependencies['fileSystem'],
    spawnProcess,
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        githubUrl: 'https://github.com/owner/repo.git',
        projectPath: '/home/test/.claude/external-projects/restricted',
        message: 'Run',
        stream: false,
      }),
    });
    const body = await response.json() as { success: boolean; error: string };

    assert.equal(response.status, 500);
    assert.equal(body.success, false);
    assert.equal(body.error, 'permission denied');
  });

  assert.equal(mkdirCalls, 0);
  assert.deepEqual(spawnedArguments, []);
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
