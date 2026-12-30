import assert from 'node:assert/strict';
import * as nodeCrypto from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import * as fileSystem from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import express from 'express';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry, connectedClients } from '@/modules/websocket/index.js';
import type { NormalizedMessage } from '@/shared/types.js';
import { createNormalizedMessage } from '@/shared/utils.js';

import { createAgentRouter } from '../agent.routes.js';

/**
 * `POST /api/agent` runs a provider for an API-key caller. Until now it wrote
 * the run's events straight to the HTTP response and nothing else knew: the
 * session was not on the running-sessions list, no tab could subscribe to
 * it, and a second request could start a second run on the same session. It
 * now registers the run with the chat run registry the way a `chat.send`
 * does, with the HTTP response as the run's first audience.
 */

type AgentDependencies = Parameters<typeof createAgentRouter>[0];
type RunFunction = AgentDependencies['queryClaude'];

async function withIsolatedDatabase(run: (tempDirectory: string) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await fileSystem.mkdtemp(path.join(tmpdir(), 'agent-run-registration-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  try {
    await run(tempDirectory);
  } finally {
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await fileSystem.rm(tempDirectory, { recursive: true, force: true });
  }
}

function createDependencies(queryClaude: RunFunction): AgentDependencies {
  const unexpected = async (): Promise<never> => { throw new Error('unexpected provider call'); };
  return {
    fileSystem: { access: async () => undefined } as unknown as AgentDependencies['fileSystem'],
    crypto: nodeCrypto,
    homeDirectory: () => '/home/test',
    spawnProcess: (() => { throw new Error('spawn should not run'); }) as unknown as AgentDependencies['spawnProcess'],
    platformMode: true,
    users: { getFirstUser: () => ({ id: 1, username: 'test-user' }) },
    apiKeys: { validateApiKey: () => undefined },
    githubTokens: { getActiveGithubToken: () => null },
    projects: { createProjectPath: () => ({ outcome: 'created' }) },
    models: { getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'default-model' }) } as unknown as AgentDependencies['models'],
    sessions: {
      getSessionById: (sessionId) => sessionsDb.getSessionById(sessionId),
      getSessionByProviderSessionId: (providerSessionId) => sessionsDb.getSessionByProviderSessionId(providerSessionId),
      createAppSession: (provider, projectPath, initialMessage) => {
        const sessionId = `app-${initialMessage.length}-${nodeCrypto.randomUUID()}`;
        sessionsDb.createAppSession(sessionId, provider, projectPath, initialMessage);
        return { sessionId };
      },
    },
    runs: chatRunRegistry,
    queryClaude,
    queryCursor: unexpected as RunFunction,
    queryCodex: unexpected as RunFunction,
    queryOpenCode: unexpected as RunFunction,
    queryAntigravity: unexpected as RunFunction,
    GithubClient: class {} as unknown as AgentDependencies['GithubClient'],
  };
}

async function withAgentServer(dependencies: AgentDependencies, run: (baseUrl: string) => Promise<void>): Promise<void> {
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

const post = (baseUrl: string, body: Record<string, unknown>) =>
  fetch(`${baseUrl}/api/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

const readEvents = async (response: Response): Promise<Array<Record<string, unknown>>> =>
  (await response.text())
    .split('\n\n')
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice('data: '.length)) as Record<string, unknown>);

test('Antigravity API runs use the registered app session and resume its native conversation', async () => {
  await withIsolatedDatabase(async () => {
    const dependencies = createDependencies(async () => { throw new Error('unexpected Claude run'); });
    const calls: Array<{ sessionId: unknown; nativeId: string | null; model: unknown; effort: unknown }> = [];
    const catalogs: string[] = [];
    dependencies.models = {
      getProviderModels: async (provider: string) => {
        catalogs.push(provider);
        return { OPTIONS: [], DEFAULT: 'agy-catalog-default' };
      },
    } as unknown as AgentDependencies['models'];
    dependencies.queryAntigravity = async (_prompt, options, writer) => {
      const [running] = chatRunRegistry.listRunningRuns();
      assert.equal(running.provider, 'antigravity');
      assert.equal(running.sessionId, options.sessionId);
      assert.equal(writer.isWebSocketWriter, true);
      const gatewayWriter = writer as typeof writer & { getSessionId(): string | null };
      calls.push({ sessionId: options.sessionId, nativeId: gatewayWriter.getSessionId(), model: options.model, effort: options.effort });
      writer.send(createNormalizedMessage({ kind: 'session_created', provider: 'antigravity', sessionId: 'native-agy', newSessionId: 'native-agy' }));
      writer.send(createNormalizedMessage({ kind: 'text', provider: 'antigravity', sessionId: 'native-agy', role: 'assistant', content: 'AGY reply' }));
      writer.send(createNormalizedMessage({ kind: 'complete', provider: 'antigravity', sessionId: 'native-agy', exitCode: 0 }));
    };
    await withAgentServer(dependencies, async (baseUrl) => {
      const first = await post(baseUrl, { projectPath: '/home/test/project', message: 'Run it', provider: 'antigravity', effort: 'high', stream: false });
      assert.equal(first.status, 200);
      const body = await first.json() as { sessionId: string; providerSessionId: string; messages: Array<{ content: string }> };
      assert.match(body.sessionId, /^app-/);
      assert.equal(body.providerSessionId, 'native-agy');
      assert.deepEqual(body.messages.map((message) => message.content), ['AGY reply']);
      assert.equal(sessionsDb.getSessionById(body.sessionId)?.provider, 'antigravity');
      assert.deepEqual(chatRunRegistry.listRunningRuns(), []);

      const resumed = await post(baseUrl, { projectPath: '/home/test/project', message: 'Continue', sessionId: 'native-agy', stream: false });
      assert.equal(resumed.status, 200);
      assert.equal((await resumed.json() as { sessionId: string }).sessionId, body.sessionId);
      assert.deepEqual(calls, [
        { sessionId: body.sessionId, nativeId: null, model: 'agy-catalog-default', effort: 'high' },
        { sessionId: body.sessionId, nativeId: 'native-agy', model: 'agy-catalog-default', effort: undefined },
      ]);
      assert.deepEqual(catalogs, ['antigravity', 'antigravity']);
      assert.deepEqual(chatRunRegistry.listRunningRuns(), []);
    });
  });
});

/** A runtime that announces its native session id, streams one text event, and waits to be released before completing. */
function createHeldRuntime(nativeSessionId = 'native-1') {
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const seen: Array<{ sessionId: unknown; writerIsGateway: boolean }> = [];
  const queryClaude: RunFunction = async (_command, options, writer) => {
    seen.push({ sessionId: (options as { sessionId?: unknown }).sessionId, writerIsGateway: Boolean((writer as { isWebSocketWriter?: boolean }).isWebSocketWriter) });
    // A resumed session announces the id it resumed under; a new one, a fresh id.
    const announced = (writer as { getSessionId?: () => string | null }).getSessionId?.() ?? nativeSessionId;
    writer.send(createNormalizedMessage({ kind: 'session_created', provider: 'claude', sessionId: announced, newSessionId: announced }));
    writer.send(createNormalizedMessage({ kind: 'text', provider: 'claude', sessionId: announced, role: 'assistant', content: 'hello' }));
    await released;
    writer.send(createNormalizedMessage({ kind: 'complete', provider: 'claude', sessionId: announced, exitCode: 0 }));
  };
  return { queryClaude, release, seen };
}

test('an API run is registered like a chat send: listed while running, streamed decorated, mapped to its native id', async () => {
  await withIsolatedDatabase(async () => {
    const runtime = createHeldRuntime();
    await withAgentServer(createDependencies(runtime.queryClaude), async (baseUrl) => {
      const responsePromise = post(baseUrl, { projectPath: '/home/test/project', message: 'Run it' });
      // Wait for the runtime to be entered.
      for (let i = 0; i < 50 && runtime.seen.length === 0; i += 1) {
        await new Promise((resolve) => { setTimeout(resolve, 20); });
      }

      const [running] = chatRunRegistry.listRunningRuns();
      assert.ok(running, 'the run is on the running-sessions list while the provider works');
      assert.equal(running.provider, 'claude');
      assert.match(running.sessionId, /^app-/, 'listed under the app session id the route allocated');
      assert.deepEqual(runtime.seen, [{ sessionId: running.sessionId, writerIsGateway: true }], 'the runtime gets the app id and the run\'s gateway writer');
      // A tab that opens the session mid-run replays what it missed.
      assert.deepEqual(chatRunRegistry.replayEvents(running.sessionId, 0).map((event) => event.kind), ['text']);

      runtime.release();
      const response = await responsePromise;
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/);
      const events = await readEvents(response);
      assert.deepEqual(events.map((event) => event.type ?? event.kind), ['status', 'session-id', 'text', 'complete', 'done']);
      assert.equal(events[1]?.sessionId, running.sessionId, 'session-id names the app session, not the provider\'s');
      // Provider events reach the stream as a tab would see them: app session id, sequenced, no session_created.
      const text = events[2] as NormalizedMessage;
      assert.equal(text.sessionId, running.sessionId);
      assert.equal(text.seq, 1);

      assert.equal(chatRunRegistry.isProcessing(running.sessionId), false, 'the terminal complete ends the run');
      assert.equal(sessionsDb.getSessionById(running.sessionId)?.provider_session_id, 'native-1', 'the native id the runtime announced is mapped onto the row');
    });
  });
});

test('a second API request on a session mid-run is refused with 409, as the chat socket refuses it', async () => {
  await withIsolatedDatabase(async () => {
    const runtime = createHeldRuntime();
    await withAgentServer(createDependencies(runtime.queryClaude), async (baseUrl) => {
      const first = post(baseUrl, { projectPath: '/home/test/project', message: 'Run it' });
      for (let i = 0; i < 50 && runtime.seen.length === 0; i += 1) {
        await new Promise((resolve) => { setTimeout(resolve, 20); });
      }
      const [running] = chatRunRegistry.listRunningRuns();
      assert.ok(running);

      const second = await post(baseUrl, { projectPath: '/home/test/project', message: 'Again', sessionId: running.sessionId, stream: false });
      assert.equal(second.status, 409);
      assert.equal(runtime.seen.length, 1, 'the provider is not entered twice');

      runtime.release();
      await first;
    });
  });
});

test('draining API requests return 503 before cloning or starting a provider', async () => {
  await withIsolatedDatabase(async () => {
    const runtime = createHeldRuntime();
    const dependencies = createDependencies(runtime.queryClaude);
    let clones = 0;
    dependencies.spawnProcess = (() => { clones += 1; throw new Error('no clone expected'); }) as AgentDependencies['spawnProcess'];
    await chatRunRegistry.drain(1_000);
    await withAgentServer(dependencies, async (baseUrl) => {
      const response = await post(baseUrl, {
        githubUrl: 'https://github.com/owner/repo.git',
        projectPath: '/home/test/project', message: 'Wait until restart', stream: false,
      });
      assert.equal(response.status, 503);
      assert.equal((await response.json() as { code: string }).code, 'SERVER_DRAINING');
      assert.equal(runtime.seen.length, 0);
      assert.equal(clones, 0);
    });
  });
});

test('an API request overtaken by drain reports shutdown instead of a busy session', async () => {
  await withIsolatedDatabase(async () => {
    const runtime = createHeldRuntime();
    const dependencies = createDependencies(runtime.queryClaude);
    let pathEntered = () => {};
    const entered = new Promise<void>((resolve) => { pathEntered = resolve; });
    let releasePath = () => {};
    const heldPath = new Promise<void>((resolve) => { releasePath = resolve; });
    let sessionsCreated = 0;
    const createSession = dependencies.sessions.createAppSession;
    dependencies.sessions.createAppSession = (...args) => { sessionsCreated += 1; return createSession(...args); };
    dependencies.fileSystem = {
      access: async () => { pathEntered(); await heldPath; },
    } as unknown as AgentDependencies['fileSystem'];
    await withAgentServer(dependencies, async (baseUrl) => {
      const request = post(baseUrl, {
        projectPath: '/home/test/project', message: 'Wait until restart', stream: false,
      });
      await entered;
      let drained = false;
      const drain = chatRunRegistry.drain(1_000).then((result) => { drained = true; return result; });
      try {
        await Promise.resolve();
        assert.equal(drained, false, 'pre-run setup is included in the drain');
      } finally {
        releasePath();
      }
      const response = await request;
      assert.equal(response.status, 503);
      assert.equal((await response.json() as { code: string }).code, 'SERVER_DRAINING');
      assert.equal(runtime.seen.length, 0);
      assert.equal(sessionsCreated, 0, 'a rejected request must not leave a visible empty session');
      assert.equal(await drain, true);
    });
  });
});

test('shutdown waits for an in-flight clone, removes it, and rejects it before session creation', async () => {
  await withIsolatedDatabase(async (tempDirectory) => {
    const runtime = createHeldRuntime();
    const dependencies = createDependencies(runtime.queryClaude);
    dependencies.homeDirectory = () => tempDirectory;
    dependencies.fileSystem = fileSystem;
    const target = path.join(tempDirectory, '.claude', 'external-projects', 'clone');
    const clone = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    let cloneStarted = () => {};
    const started = new Promise<void>((resolve) => { cloneStarted = resolve; });
    dependencies.spawnProcess = ((_command: string, args?: readonly string[]) => {
      assert.equal(args?.[0], 'clone');
      cloneStarted();
      return clone;
    }) as unknown as AgentDependencies['spawnProcess'];
    let sessionsCreated = 0;
    dependencies.sessions.createAppSession = () => { sessionsCreated += 1; return { sessionId: 'should-not-exist' }; };
    await withAgentServer(dependencies, async (baseUrl) => {
      const request = post(baseUrl, {
        githubUrl: 'https://github.com/owner/repo.git', projectPath: target,
        message: 'Run after cloning', stream: false,
      });
      await started;
      await fileSystem.mkdir(target);
      let drained = false;
      const drain = chatRunRegistry.drain(1_000).then((result) => { drained = true; return result; });
      try {
        await Promise.resolve();
        assert.equal(drained, false, 'shutdown cannot exit while the admitted clone is running');
      } finally {
        clone.emit('close', 0);
      }
      const response = await request;
      assert.equal(response.status, 503);
      assert.equal((await response.json() as { code: string }).code, 'SERVER_DRAINING');
      assert.equal(sessionsCreated, 0);
      assert.equal(runtime.seen.length, 0);
      await assert.rejects(fileSystem.access(target), { code: 'ENOENT' });
      assert.equal(await drain, true);
    });
  });
});

for (const cleanupFails of [false, true]) {
  test(`drain includes delayed cloned-project cleanup when cleanup ${cleanupFails ? 'fails' : 'succeeds'}`, async (t) => {
    await withIsolatedDatabase(async (tempDirectory) => {
      const runtime = createHeldRuntime('cleanup-session');
      runtime.release();
      const dependencies = createDependencies(runtime.queryClaude);
      dependencies.homeDirectory = () => tempDirectory;
      const target = path.join(tempDirectory, '.claude', 'external-projects', 'clone');
      const sessionDirectory = path.join(tempDirectory, '.claude', 'sessions', 'cleanup-session');
      await fileSystem.mkdir(sessionDirectory, { recursive: true });
      let cleanupEntered = () => {};
      const entered = new Promise<void>((resolve) => { cleanupEntered = resolve; });
      let releaseCleanup = () => {};
      const held = new Promise<void>((resolve) => { releaseCleanup = resolve; });
      dependencies.fileSystem = {
        ...fileSystem,
        rm: async (location, options) => {
          if (location === target) {
            cleanupEntered();
            await held;
            if (cleanupFails) { throw new Error('cleanup failed'); }
          }
          return fileSystem.rm(location, options);
        },
      };
      dependencies.spawnProcess = (() => {
        const clone = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
        void fileSystem.mkdir(target).then(() => { clone.emit('close', 0); });
        return clone;
      }) as unknown as AgentDependencies['spawnProcess'];
      let beginCleanup = () => {};
      const originalTimeout = globalThis.setTimeout;
      t.mock.method(globalThis, 'setTimeout', ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
        if (delay === 5_000) {
          beginCleanup = () => callback(...args);
          return originalTimeout(() => {}, 0);
        }
        return originalTimeout(callback, delay, ...args);
      }) as typeof setTimeout);
      if (cleanupFails) { t.mock.method(console, 'error', () => {}); }
      await withAgentServer(dependencies, async (baseUrl) => {
        let drain: Promise<boolean> | undefined;
        try {
          const response = await post(baseUrl, {
            githubUrl: 'https://github.com/owner/repo.git', projectPath: target,
            message: 'Run and clean up', stream: false,
          });
          assert.equal(response.status, 200);
          assert.equal(chatRunRegistry.listRunningRuns().length, 0);
          let drained = false;
          drain = chatRunRegistry.drain(30_000).then((result) => { drained = true; return result; });
          await Promise.resolve();
          assert.equal(drained, false, 'the five-second delay keeps the request in drain');
          beginCleanup();
          await entered;
          assert.equal(drained, false, 'cleanup completion remains part of drain');
          releaseCleanup();
          assert.equal(await drain, true, 'cleanup success or failure releases the reservation');
          if (!cleanupFails) {
            await assert.rejects(fileSystem.access(target), { code: 'ENOENT' });
            await assert.rejects(fileSystem.access(sessionDirectory), { code: 'ENOENT' });
          }
        } finally {
          beginCleanup();
          releaseCleanup();
          await drain;
        }
      });
    });
  });
}

test('shutdown waits for agent branch, push, and PR creation after the provider completes', async () => {
  await withIsolatedDatabase(async () => {
    const runtime = createHeldRuntime();
    runtime.release();
    const dependencies = createDependencies(runtime.queryClaude);
    dependencies.githubTokens.getActiveGithubToken = () => 'test-token';
    const gitCalls: string[] = [];
    dependencies.spawnProcess = ((_command: string, args?: readonly string[]) => {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
      gitCalls.push(String(args?.[0]));
      queueMicrotask(() => {
        if (args?.[0] === 'config') {
          child.stdout.write('https://github.com/owner/repo.git\n');
        } else if (args?.[0] === 'log') {
          child.stdout.write('Agent changes\n');
        }
        child.emit('close', 0);
      });
      return child;
    }) as unknown as AgentDependencies['spawnProcess'];
    let prStarted = () => {};
    const started = new Promise<void>((resolve) => { prStarted = resolve; });
    let finishPR = () => {};
    const pendingPR = new Promise<void>((resolve) => { finishPR = resolve; });
    dependencies.GithubClient = class {
      pulls = { create: async () => {
        prStarted();
        await pendingPR;
        return { data: { number: 1, html_url: 'https://github.com/owner/repo/pull/1' } };
      } };
    } as unknown as AgentDependencies['GithubClient'];
    await withAgentServer(dependencies, async (baseUrl) => {
      const request = post(baseUrl, {
        projectPath: '/home/test/project', message: 'Make changes', stream: false,
        branchName: 'agent-test', createPR: true,
      });
      await started;
      assert.deepEqual(chatRunRegistry.listRunningRuns(), [], 'the provider has emitted complete');
      assert.deepEqual(gitCalls, ['config', 'checkout', 'push', 'log']);
      let drained = false;
      const drain = chatRunRegistry.drain(1_000).then((result) => { drained = true; return result; });
      try {
        await Promise.resolve();
        assert.equal(drained, false, 'the pending PR still belongs to the agent request');
      } finally {
        finishPR();
      }
      const response = await request;
      assert.equal(response.status, 200);
      const body = await response.json() as { pullRequest: { number: number } };
      assert.equal(body.pullRequest.number, 1);
      assert.equal(await drain, true);
    });
  });
});

test('a non-streaming API run answers with the app session id and is off the list once done', async () => {
  await withIsolatedDatabase(async () => {
    const runtime = createHeldRuntime();
    runtime.release();
    await withAgentServer(createDependencies(runtime.queryClaude), async (baseUrl) => {
      const response = await post(baseUrl, { projectPath: '/home/test/project', message: 'Run it', stream: false });
      assert.equal(response.status, 200);
      const body = await response.json() as { success: boolean; sessionId: string };
      assert.equal(body.success, true);
      assert.match(body.sessionId, /^app-/);
      assert.deepEqual(chatRunRegistry.listRunningRuns(), []);
    });
  });
});

test('an API run continues a session the caller names by either id, and refuses one that does not exist', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-existing', 'claude', '/home/test/project', 'Existing');
    sessionsDb.assignProviderSessionId('app-existing', 'native-existing');
    const runtime = createHeldRuntime();
    runtime.release();
    await withAgentServer(createDependencies(runtime.queryClaude), async (baseUrl) => {
      const byAppId = await post(baseUrl, { projectPath: '/home/test/project', message: 'More', sessionId: 'app-existing', stream: false });
      assert.equal(byAppId.status, 200);
      assert.equal((await byAppId.json() as { sessionId: string }).sessionId, 'app-existing');

      // A caller that stored the provider-native id an earlier response gave it.
      const byNativeId = await post(baseUrl, { projectPath: '/home/test/project', message: 'More', sessionId: 'native-existing', stream: false });
      assert.equal(byNativeId.status, 200);
      assert.equal((await byNativeId.json() as { sessionId: string }).sessionId, 'app-existing');
      assert.deepEqual(runtime.seen.map((call) => call.sessionId), ['app-existing', 'app-existing']);

      const unknown = await post(baseUrl, { projectPath: '/home/test/project', message: 'More', sessionId: 'nope', stream: false });
      assert.equal(unknown.status, 404);
      assert.equal(runtime.seen.length, 2);
    });
  });
});

test('a runtime that throws leaves no run behind', async () => {
  await withIsolatedDatabase(async () => {
    const queryClaude: RunFunction = async () => { throw new Error('provider exploded'); };
    await withAgentServer(createDependencies(queryClaude), async (baseUrl) => {
      const response = await post(baseUrl, { projectPath: '/home/test/project', message: 'Run it', stream: false });
      assert.equal(response.status, 500);
      assert.deepEqual(chatRunRegistry.listRunningRuns(), [], 'the safety net completes the run');
    });
  });
});

test('a sessionId that is not a string is refused, not bound to a query', async () => {
  // The lookup runs before the handler's try: a throw there is an unhandled
  // rejection, and better-sqlite3 throws on binding an object.
  await withIsolatedDatabase(async () => {
    const runtime = createHeldRuntime();
    await withAgentServer(createDependencies(runtime.queryClaude), async (baseUrl) => {
      const response = await post(baseUrl, { projectPath: '/home/test/project', message: 'Run', sessionId: { $ne: null }, stream: false });
      assert.equal(response.status, 400);
      assert.equal(runtime.seen.length, 0);
    });
  });
});

test('a continued session runs under its own provider and project, as a chat send does', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-codex', 'codex', '/home/test/project', 'Codex one');
    const claudeCalls: unknown[] = [];
    const codexCalls: unknown[] = [];
    const dependencies = createDependencies(async (_command, options, writer) => {
      claudeCalls.push(options);
      writer.send(createNormalizedMessage({ kind: 'complete', provider: 'claude', sessionId: null, exitCode: 0 }));
    });
    dependencies.queryCodex = async (_command, options, writer) => {
      codexCalls.push(options);
      writer.send(createNormalizedMessage({ kind: 'complete', provider: 'codex', sessionId: null, exitCode: 0 }));
    };
    await withAgentServer(dependencies, async (baseUrl) => {
      // No provider named: the row's, not the default.
      const continued = await post(baseUrl, { projectPath: '/home/test/project', message: 'More', sessionId: 'app-codex', stream: false });
      assert.equal(continued.status, 200);
      assert.deepEqual([claudeCalls.length, codexCalls.length], [0, 1]);

      // Another provider named: refused, not re-homed.
      const mismatched = await post(baseUrl, { projectPath: '/home/test/project', message: 'More', sessionId: 'app-codex', provider: 'claude', stream: false });
      assert.equal(mismatched.status, 400);
      assert.equal(claudeCalls.length, 0);

      // Another directory named: not that session.
      const elsewhere = await post(baseUrl, { projectPath: '/home/test/other', message: 'More', sessionId: 'app-codex', stream: false });
      assert.equal(elsewhere.status, 500);
      assert.match((await elsewhere.json() as { error: string }).error, /belongs to project/);
      assert.equal(codexCalls.length, 1);
    });
  });
});

test('a busy session is refused before anything is cloned', async () => {
  await withIsolatedDatabase(async () => {
    const runtime = createHeldRuntime();
    const dependencies = createDependencies(runtime.queryClaude);
    let clones = 0;
    dependencies.spawnProcess = (() => { clones += 1; throw new Error('no clone expected'); }) as unknown as AgentDependencies['spawnProcess'];
    await withAgentServer(dependencies, async (baseUrl) => {
      const first = post(baseUrl, { projectPath: '/home/test/project', message: 'Run it' });
      for (let i = 0; i < 50 && runtime.seen.length === 0; i += 1) {
        await new Promise((resolve) => { setTimeout(resolve, 20); });
      }
      const [running] = chatRunRegistry.listRunningRuns();
      assert.ok(running);

      const retry = await post(baseUrl, { githubUrl: 'https://github.com/owner/repo.git', projectPath: '/home/test/project', message: 'Again', sessionId: running.sessionId, stream: false });
      assert.equal(retry.status, 409);
      assert.equal(clones, 0, 'the refusal comes before the clone step');

      runtime.release();
      await first;
    });
  });
});

test('a run a tab aborted ends without branching or opening a PR, and says so', async () => {
  await withIsolatedDatabase(async () => {
    const runtime = createHeldRuntime();
    let gitCalls = 0;
    const dependencies = createDependencies(async (command, options, writer) => {
      await runtime.queryClaude(command, options, writer);
    });
    dependencies.spawnProcess = (() => { gitCalls += 1; throw new Error('git should not run after an abort'); }) as unknown as AgentDependencies['spawnProcess'];
    await withAgentServer(dependencies, async (baseUrl) => {
      const responsePromise = post(baseUrl, { projectPath: '/home/test/project', message: 'Run it', createBranch: true, stream: false });
      for (let i = 0; i < 50 && runtime.seen.length === 0; i += 1) {
        await new Promise((resolve) => { setTimeout(resolve, 20); });
      }
      const [running] = chatRunRegistry.listRunningRuns();
      assert.ok(running);
      // What chat.abort does: the run completes as aborted; the runtime then returns.
      chatRunRegistry.completeRun(running.sessionId, { exitCode: 1, aborted: true });
      runtime.release();

      const response = await responsePromise;
      const body = await response.json() as { success: boolean; aborted?: boolean; branch?: unknown };
      assert.equal(body.success, false);
      assert.equal(body.aborted, true);
      assert.equal(body.branch, undefined);
      assert.equal(gitCalls, 0);
    });
  });
});

test('a non-streaming run answers with the assistant\'s replies, its token usage and the provider id', async () => {
  await withIsolatedDatabase(async () => {
    const dependencies = createDependencies(async (_command, _options, writer) => {
      writer.send(createNormalizedMessage({ kind: 'session_created', provider: 'claude', sessionId: 'native-7', newSessionId: 'native-7' }));
      writer.send(createNormalizedMessage({ kind: 'text', provider: 'claude', sessionId: 'native-7', role: 'assistant', content: 'pong' }));
      writer.send(createNormalizedMessage({
        kind: 'status', text: 'token_budget', provider: 'claude', sessionId: 'native-7',
        tokenBudget: { used: 130, total: 160_000, inputTokens: 100, outputTokens: 30, cacheReadTokens: 60, cacheCreationTokens: 10, cacheTokens: 70, breakdown: { input: 100, output: 30 } },
      }));
      writer.send(createNormalizedMessage({ kind: 'complete', provider: 'claude', sessionId: 'native-7', exitCode: 0 }));
    });
    await withAgentServer(dependencies, async (baseUrl) => {
      const response = await post(baseUrl, { projectPath: '/home/test/project', message: 'ping', stream: false });
      const body = await response.json() as { providerSessionId: string; messages: Array<{ content: string }>; tokens: Record<string, number> };
      assert.equal(body.providerSessionId, 'native-7');
      assert.deepEqual(body.messages.map((message) => message.content), ['pong']);
      assert.deepEqual(body.tokens, { inputTokens: 100, outputTokens: 30, cacheReadTokens: 60, cacheCreationTokens: 10, totalTokens: 130 });
    });
  });
});
