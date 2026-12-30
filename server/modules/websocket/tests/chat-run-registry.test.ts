import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { closeConnection, initializeDatabase, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { broadcastSessionUpsertedBatch } from '@/modules/websocket/services/session-upsert-broadcast.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';
import type { SessionUpsertedEvent } from '@/shared/index.js';

/**
 * Minimal stand-in for a websocket connection: collects every JSON frame the
 * gateway writer forwards so assertions can inspect the outbound protocol.
 */
class FakeConnection {
  readyState = 1; // WS_OPEN_STATE
  frames: Array<Record<string, unknown>> = [];

  send(data: string): void {
    this.frames.push(JSON.parse(data) as Record<string, unknown>);
  }
}

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'chat-run-registry-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('live events are remapped to the app session id and sequenced', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-1', 'claude', '/workspace/demo');
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-1',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: 'user-1',
    });
    assert.ok(run);

    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'provider-id-9', content: 'hello' });
    run.writer.send({ kind: 'text', provider: 'claude', sessionId: 'provider-id-9', content: 'hello world' });

    assert.equal(connection.frames.length, 2);
    assert.equal(connection.frames[0]?.sessionId, 'app-run-1');
    assert.equal(connection.frames[0]?.seq, 1);
    assert.equal(connection.frames[1]?.sessionId, 'app-run-1');
    assert.equal(connection.frames[1]?.seq, 2);
  });
});

test('session_created is swallowed and persisted as the provider-id mapping', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-run-2', 'cursor', '/workspace/demo');
    const connection = new FakeConnection();
    connectedClients.add(connection as never);
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-2',
      provider: 'cursor',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({
      kind: 'session_created',
      provider: 'cursor',
      sessionId: 'cursor-native-7',
      newSessionId: 'cursor-native-7',
    });

    // The upsert is broadcast without blocking the run: resolving the owning
    // project's display name is async, so let that settle before asserting.
    await new Promise((resolve) => { setTimeout(resolve, 0); });

    // The provider-native event itself is never forwarded...
    const sessionUpserts = connection.frames.filter((frame) => frame.kind === 'session_upserted');
    assert.equal(sessionUpserts.length, 1);
    assert.equal(sessionUpserts[0]?.sessionId, 'app-run-2');
    assert.equal(sessionUpserts[0]?.providerSessionId, 'cursor-native-7');
    // ...but the canonical mapping is recorded and persisted in the database.
    assert.equal(run.providerSessionId, 'cursor-native-7');
    assert.equal(sessionsDb.getSessionById('app-run-2')?.provider_session_id, 'cursor-native-7');
  });
});

async function assertConnectedForkLineage(replacesProviderSession: boolean): Promise<void> {
  await withIsolatedDatabase(async () => {
    const projectPath = '/workspace/demo';
    const provider = replacesProviderSession ? 'claude' : 'codex';
    projectsDb.createProjectPath(projectPath, 'Demo');
    sessionsDb.createAppSession('canonical-parent', provider, projectPath, 'Canonical parent');
    if (replacesProviderSession) {
      sessionsDb.assignProviderSessionId('canonical-parent', 'previous-native-parent');
    }
    sessionsDb.createSession('native-parent', provider, projectPath, 'Native parent');
    sessionsDb.createSession('first-fork', provider, projectPath, 'First fork', undefined, undefined, null, 'native-parent');
    sessionsDb.createSession('second-fork', provider, projectPath, 'Second fork', undefined, undefined, null, 'native-parent');
    sessionsDb.createSession('nested-fork', provider, projectPath, 'Nested fork', undefined, undefined, null, 'first-fork');
    sessionsDb.createSession('unrelated', provider, projectPath, 'Unrelated');
    const linkedIds = sessionsDb.reconcileNativeForks();
    const connection = new FakeConnection();
    connectedClients.add(connection);

    const summaries = new Map<string, SessionUpsertedEvent['session']>();
    const applyUpserts = () => {
      for (const frame of connection.frames.splice(0)) {
        if (frame.kind !== 'session_upserted') continue;
        const event = frame as unknown as SessionUpsertedEvent;
        summaries.set(event.sessionId, event.session);
      }
    };
    const lineage = (id: string) => {
      const session = summaries.get(id);
      assert.ok(session);
      return [session.forkedFromSessionId, session.forkAncestors?.map((ancestor) => ancestor.id)];
    };

    await broadcastSessionUpsertedBatch(['native-parent', ...linkedIds, 'unrelated']);
    applyUpserts();
    assert.deepEqual(lineage('first-fork'), ['native-parent', ['native-parent']]);
    assert.deepEqual(lineage('second-fork'), ['native-parent', ['native-parent']]);
    assert.deepEqual(lineage('nested-fork'), ['first-fork', ['first-fork', 'native-parent']]);

    const run = chatRunRegistry.startRun({
      appSessionId: 'canonical-parent',
      provider,
      providerSessionId: replacesProviderSession ? 'previous-native-parent' : null,
      connection: null,
      userId: null,
    });
    assert.ok(run);
    run.replacesProviderSession = replacesProviderSession;
    run.writer.setSessionId('native-parent');
    run.writer.setSessionId('native-parent');
    // With a named project, summary building needs only microtasks.
    await setImmediate();

    assert.equal(sessionsDb.getSessionById('canonical-parent')?.provider_session_id, 'native-parent');
    const updatedIds = connection.frames.map((frame) => frame.sessionId);
    assert.equal(updatedIds[0], 'canonical-parent', 'announce the canonical parent before its forks');
    assert.deepEqual(updatedIds.slice(1).sort(), ['first-fork', 'nested-fork', 'second-fork']);
    applyUpserts();
    assert.deepEqual(lineage('first-fork'), ['canonical-parent', ['canonical-parent']]);
    assert.deepEqual(lineage('second-fork'), ['canonical-parent', ['canonical-parent']]);
    assert.deepEqual(lineage('nested-fork'), ['first-fork', ['first-fork', 'canonical-parent']]);
  });
}

test('canonical mapping updates fork lineage for an already connected client', async () => {
  await assertConnectedForkLineage(false);
});

test('canonical mapping updates fork lineage after replacing the Claude transcript', async () => {
  await assertConnectedForkLineage(true);
});

test('complete marks the run finished and duplicate completes are dropped', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-3', 'codex', '/workspace/demo');
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-3',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native-3', exitCode: 0 });
    // Late duplicate from a killed runtime's exit handler.
    run.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native-3', exitCode: 1 });

    const completes = connection.frames.filter((frame) => frame.kind === 'complete');
    assert.equal(completes.length, 1);
    assert.equal(completes[0]?.actualSessionId, 'app-run-3');
    assert.equal(chatRunRegistry.isProcessing('app-run-3'), false);

    // completeRun is also a no-op once the run already completed.
    chatRunRegistry.completeRun('app-run-3', { exitCode: 1 });
    assert.equal(connection.frames.filter((frame) => frame.kind === 'complete').length, 1);
  });
});

test('a finished run\'s safety net cannot complete the session\'s next run', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-9', 'codex', '/workspace/demo');
    const connection = new FakeConnection();

    const firstRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-9',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(firstRun);
    firstRun.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native-9', exitCode: 0 });

    // A queued message starts the next run before the first run's runtime
    // promise settles (the chat handler's `finally` hasn't executed yet).
    const secondRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-9',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(secondRun);

    // First run's safety net fires late: it must not touch the new run.
    chatRunRegistry.completeRunIfCurrent(firstRun, { exitCode: 1 });
    assert.equal(chatRunRegistry.isProcessing('app-run-9'), true);
    assert.equal(connection.frames.filter((frame) => frame.kind === 'complete').length, 1);

    // The second run's own safety net still works while it is current.
    chatRunRegistry.completeRunIfCurrent(secondRun, { exitCode: 1 });
    assert.equal(chatRunRegistry.isProcessing('app-run-9'), false);
    assert.equal(connection.frames.filter((frame) => frame.kind === 'complete').length, 2);
  });
});

test('listRunningRuns returns only currently running app sessions', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-7', 'claude', '/workspace/demo');
    sessionsDb.createAppSession('app-run-8', 'codex', '/workspace/demo');
    const connection = new FakeConnection();

    const completedRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-7',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(completedRun);

    const runningRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-8',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(runningRun);

    chatRunRegistry.completeRun('app-run-7', { exitCode: 0 });

    const runningSessions = chatRunRegistry.listRunningRuns();
    assert.deepEqual(runningSessions.map((session) => session.sessionId), ['app-run-8']);
    assert.equal(runningSessions[0]?.provider, 'codex');
  });
});

test('replayEvents returns only events after the requested seq', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-4', 'claude', '/workspace/demo');
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-4',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'x', content: 'a' });
    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'x', content: 'b' });
    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'x', content: 'c' });

    const replayed = chatRunRegistry.replayEvents('app-run-4', 1);
    assert.deepEqual(replayed.map((event) => event.content), ['b', 'c']);
    assert.deepEqual(replayed.map((event) => event.seq), [2, 3]);
  });
});

test('attachConnection adds a socket without cutting off the ones already watching', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-5', 'opencode', '/workspace/demo');
    const firstConnection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-5',
      provider: 'opencode',
      providerSessionId: null,
      connection: firstConnection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({ kind: 'stream_delta', provider: 'opencode', sessionId: 'o', content: 'before' });

    // A second tab on the same session subscribes mid-run.
    const secondConnection = new FakeConnection();
    assert.equal(chatRunRegistry.attachConnection('app-run-5', secondConnection), true);
    run.writer.send({ kind: 'stream_delta', provider: 'opencode', sessionId: 'o', content: 'after' });

    assert.deepEqual(firstConnection.frames.map((frame) => frame.content), ['before', 'after']);
    assert.deepEqual(secondConnection.frames.map((frame) => frame.content), ['after']);
  });
});

test('a refreshed tab stops receiving once its old socket is closed', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-5b', 'opencode', '/workspace/demo');
    const staleConnection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-5b',
      provider: 'opencode',
      providerSessionId: null,
      connection: staleConnection,
      userId: null,
    });
    assert.ok(run);

    // The page reloads: the original socket closes and the fresh one subscribes.
    staleConnection.readyState = 3;
    const reloadedConnection = new FakeConnection();
    assert.equal(chatRunRegistry.attachConnection('app-run-5b', reloadedConnection), true);

    run.writer.send({ kind: 'stream_delta', provider: 'opencode', sessionId: 'o', content: 'after' });
    run.writer.send({ kind: 'stream_delta', provider: 'opencode', sessionId: 'o', content: 'later' });

    assert.deepEqual(staleConnection.frames, []);
    assert.deepEqual(reloadedConnection.frames.map((frame) => frame.content), ['after', 'later']);
  });
});

test('startRun rejects a second concurrent run for the same session', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-6', 'opencode', '/workspace/demo');
    const connection = new FakeConnection();
    const first = chatRunRegistry.startRun({
      appSessionId: 'app-run-6',
      provider: 'opencode',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(first);

    const second = chatRunRegistry.startRun({
      appSessionId: 'app-run-6',
      provider: 'opencode',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.equal(second, null);

    // After the run finishes a new one is allowed again.
    chatRunRegistry.completeRun('app-run-6', { exitCode: 0 });
    const third = chatRunRegistry.startRun({
      appSessionId: 'app-run-6',
      provider: 'opencode',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(third);
  });
});

test('a replay brings a finished message once, without the pieces it was streamed in', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-stream', 'claude', '/workspace/demo');
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-stream', provider: 'claude', providerSessionId: null, connection: new FakeConnection(), userId: 'user-1',
    });
    assert.ok(run);
    const send = (fields: Record<string, unknown>) => run.writer.send({ provider: 'claude', sessionId: 'native', ...fields } as never);

    send({ kind: 'stream_delta', content: 'Let me ' });
    send({ kind: 'stream_delta', content: 'check.' });
    send({ kind: 'text', role: 'assistant', content: 'Let me check.', replacesStreamedText: true });
    send({ kind: 'stream_delta', content: 'Still being ' });

    const replayed = (afterSeq: number) => chatRunRegistry.replayEvents('app-run-stream', afterSeq).map((event) => `${event.seq} ${event.kind} ${event.content}`);
    // The message being written has only its pieces so far, so those stay.
    assert.deepEqual(replayed(0), ['3 text Let me check.', '4 stream_delta Still being ']);
    // A client that left in the middle of the first message gets it whole.
    assert.deepEqual(replayed(1), ['3 text Let me check.', '4 stream_delta Still being ']);
  });
});

test('a reply streamed for very long does not push earlier events out of the replay', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-long', 'claude', '/workspace/demo');
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-long', provider: 'claude', providerSessionId: null, connection: new FakeConnection(), userId: 'user-1',
    });
    assert.ok(run);
    const send = (fields: Record<string, unknown>) => run.writer.send({ provider: 'claude', sessionId: 'native', ...fields } as never);
    const replayed = () => chatRunRegistry.replayEvents('app-run-long', 0);

    send({ kind: 'tool_use', toolName: 'Read', toolId: 'call-1' });
    for (let piece = 0; piece < 5_100; piece += 1) send({ kind: 'stream_delta', content: `${piece} ` });
    assert.equal(replayed().length, 5_000, 'still bounded');
    assert.equal(replayed()[0].kind, 'tool_use');
    assert.equal(replayed().at(-1)?.content, '5099 ', 'the newest text is kept');

    send({ kind: 'text', role: 'assistant', content: 'whole', replacesStreamedText: true });
    assert.deepEqual(replayed().map((event) => event.kind), ['tool_use', 'text']);

    // Full of finished events, it drops the oldest and still takes new text.
    for (let call = 0; call < 5_000; call += 1) send({ kind: 'tool_use', toolName: 'Read', toolId: `later-${call}` });
    send({ kind: 'stream_delta', content: 'new' });
    assert.equal(replayed().length, 5_000);
    assert.equal(replayed().at(-1)?.content, 'new');
  });
});
