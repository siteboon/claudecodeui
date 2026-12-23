import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { handleChatConnection } from '@/modules/websocket/services/chat-websocket.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

/**
 * A session's turn ends while its agents, workflow or backgrounded command are
 * still going. The run registry marks the run completed at the turn's
 * `complete`, but the runtime keeps producing events through that run's
 * writer — task progress, and the turn the CLI pushes when the task reports.
 * A tab opened during that work has to attach to the run to see them, and the
 * run has to still be there to attach to.
 */

const SESSION_ID = 'held-session';
const FIVE_MINUTES = 5 * 60 * 1000;

function createFakeSocket() {
  const socket = new EventEmitter() as EventEmitter & {
    readyState: number;
    frames: Array<Record<string, unknown>>;
    send: (data: string) => void;
  };
  socket.readyState = 1;
  socket.frames = [];
  socket.send = (data: string) => socket.frames.push(JSON.parse(data) as Record<string, unknown>);
  return socket;
}

async function withIsolatedDatabase(runTest: () => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'chat-background-subscribe-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  try {
    sessionsDb.createAppSession(SESSION_ID, 'claude', tempDirectory);
    await runTest();
  } finally {
    connectedClients.clear();
    chatRunRegistry.clearAll();
    chatRunRegistry.setRetentionGuard(() => false);
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

/** Starts a run for the session and ends its turn, leaving the run completed but registered. */
function startAndCompleteRun(connection: ReturnType<typeof createFakeSocket>) {
  const run = chatRunRegistry.startRun({
    appSessionId: SESSION_ID,
    provider: 'claude',
    providerSessionId: 'native-1',
    connection: connection as never,
    userId: 1,
  });
  assert.ok(run);
  run.writer.send({ kind: 'complete', provider: 'claude', sessionId: 'native-1', exitCode: 0 });
  assert.equal(chatRunRegistry.isProcessing(SESSION_ID), false);
  return run;
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 30); });

test('a tab that subscribes during background work receives the run\'s later events', async () => {
  await withIsolatedDatabase(async () => {
    const run = startAndCompleteRun(createFakeSocket());

    const newTab = createFakeSocket();
    handleChatConnection(
      newTab as never,
      { user: { id: 1 } } as never,
      { runtime: { hasBackgroundWork: (sessionId: string) => sessionId === SESSION_ID, getPendingApprovalsForSession: () => [] } as never },
    );
    newTab.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID, lastSeq: 0 }] }));
    await settle();

    // Not processing — the composer stays usable — but attached.
    assert.equal(newTab.frames[0]?.kind, 'chat_subscribed');
    assert.equal(newTab.frames[0]?.isProcessing, false);

    run.writer.send({ kind: 'task_status', provider: 'claude', sessionId: 'native-1', event: 'notification', taskId: 't1', status: 'completed' } as never);
    assert.ok(
      newTab.frames.some((frame) => frame.kind === 'task_status'),
      'the task event must reach the tab that subscribed after the turn ended',
    );
  });
});

test('a tab that subscribes after background work clears still attaches for a follow-up turn without replaying when lastSeq is 0', async () => {
  await withIsolatedDatabase(async () => {
    const run = startAndCompleteRun(createFakeSocket());
    run.writer.send({ kind: 'task_status', provider: 'claude', sessionId: 'native-1', event: 'notification', taskId: 't1', status: 'completed' } as never);

    const newTab = createFakeSocket();
    handleChatConnection(
      newTab as never,
      { user: { id: 1 } } as never,
      { runtime: { hasBackgroundWork: () => false, getPendingApprovalsForSession: () => [] } as never },
    );
    newTab.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID, lastSeq: 0 }] }));
    await settle();

    // Fresh page load (lastSeq: 0) relies on REST history: ack only, no replay of past events.
    assert.equal(newTab.frames.length, 1);
    assert.equal(newTab.frames[0]?.kind, 'chat_subscribed');
    assert.equal(newTab.frames[0]?.isProcessing, false);

    // A follow-up turn pushed through the same writer after hasBackgroundWork turned false still reaches the tab.
    run.writer.send({ kind: 'text', provider: 'claude', sessionId: 'native-1', role: 'assistant', content: 'AGENT FINISHED' } as never);
    assert.ok(
      newTab.frames.some((frame) => frame.kind === 'text' && frame.content === 'AGENT FINISHED'),
      'follow-up turn frames must reach the attached tab even after hasBackgroundWork turns false',
    );
  });
});

test('a reconnecting tab with lastSeq > 0 replays missed post-complete events and receives follow-up turns', async () => {
  await withIsolatedDatabase(async () => {
    const firstTab = createFakeSocket();
    const run = startAndCompleteRun(firstTab);
    // Client saw complete (seq 1) before disconnecting.
    const seenSeq = Number(firstTab.frames.at(-1)?.seq);
    assert.equal(seenSeq, 1);

    // While disconnected, the background agent notifies (seq 2) and starts a follow-up turn (seq 3).
    firstTab.readyState = 3;
    run.writer.send({ kind: 'task_status', provider: 'claude', sessionId: 'native-1', event: 'notification', taskId: 't1', status: 'completed' } as never);
    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'native-1', content: 'AGENT ' } as never);

    const reconnectedTab = createFakeSocket();
    handleChatConnection(
      reconnectedTab as never,
      { user: { id: 1 } } as never,
      { runtime: { hasBackgroundWork: () => false, getPendingApprovalsForSession: () => [] } as never },
    );
    reconnectedTab.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID, lastSeq: seenSeq }] }));
    await settle();

    // Ack first, then strictly seq > seenSeq replayed in order.
    assert.equal(reconnectedTab.frames[0]?.kind, 'chat_subscribed');
    assert.equal(reconnectedTab.frames[0]?.isProcessing, false);
    assert.equal(reconnectedTab.frames[0]?.lastSeq, 3);
    assert.deepEqual(
      reconnectedTab.frames.slice(1).map((frame) => [frame.seq, frame.kind]),
      [
        [2, 'task_status'],
        [3, 'stream_delta'],
      ],
    );

    // Live follow-up events arriving after reconnect (including permission prompts) are delivered too.
    run.writer.send({ kind: 'permission_request', provider: 'claude', sessionId: 'native-1', requestId: 'req-1', toolName: 'AskUserQuestion' } as never);
    assert.ok(
      reconnectedTab.frames.some((frame) => frame.kind === 'permission_request' && frame.requestId === 'req-1'),
      'live follow-up permission_request must reach the reconnected socket',
    );
  });
});

test('a reconnecting tab with lastSeq > 0 replays missed events while background work is still running', async () => {
  await withIsolatedDatabase(async () => {
    const firstTab = createFakeSocket();
    const run = startAndCompleteRun(firstTab);
    const seenSeq = Number(firstTab.frames.at(-1)?.seq);

    firstTab.readyState = 3;
    run.writer.send({ kind: 'task_status', provider: 'claude', sessionId: 'native-1', event: 'notification', taskId: 't-sub', status: 'completed' } as never);

    const reconnectedTab = createFakeSocket();
    handleChatConnection(
      reconnectedTab as never,
      { user: { id: 1 } } as never,
      { runtime: { hasBackgroundWork: (sessionId: string) => sessionId === SESSION_ID, getPendingApprovalsForSession: () => [] } as never },
    );
    reconnectedTab.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID, lastSeq: seenSeq }] }));
    await settle();

    assert.equal(reconnectedTab.frames[0]?.kind, 'chat_subscribed');
    assert.deepEqual(
      reconnectedTab.frames.slice(1).map((frame) => [frame.seq, frame.kind]),
      [[2, 'task_status']],
    );
  });
});

test('replaying a completed run omits already-settled permission_request events while keeping unresolved ones deliverable', async () => {
  await withIsolatedDatabase(async () => {
    const firstTab = createFakeSocket();
    const run = startAndCompleteRun(firstTab);
    const seenSeq = Number(firstTab.frames.at(-1)?.seq);

    // While disconnected, follow-up turn asks for permission req-settled and resolves it,
    // cancels req-cancelled, and opens req-open which is still awaiting an answer.
    firstTab.readyState = 3;
    run.writer.send({ kind: 'permission_request', provider: 'claude', sessionId: 'native-1', requestId: 'req-settled', toolName: 'Bash' } as never);
    run.writer.send({ kind: 'permission_resolved', provider: 'claude', sessionId: 'native-1', requestId: 'req-settled' } as never);
    run.writer.send({ kind: 'permission_request', provider: 'claude', sessionId: 'native-1', requestId: 'req-cancelled', toolName: 'Bash' } as never);
    run.writer.send({ kind: 'permission_cancelled', provider: 'claude', sessionId: 'native-1', requestId: 'req-cancelled', reason: 'timeout' } as never);
    run.writer.send({ kind: 'permission_request', provider: 'claude', sessionId: 'native-1', requestId: 'req-open', toolName: 'AskUserQuestion' } as never);

    const reconnectedTab = createFakeSocket();
    handleChatConnection(
      reconnectedTab as never,
      { user: { id: 1 } } as never,
      { runtime: { hasBackgroundWork: () => false, getPendingApprovalsForSession: () => [] } as never },
    );
    reconnectedTab.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID, lastSeq: seenSeq }] }));
    await settle();

    const replayed = reconnectedTab.frames.slice(1);
    assert.equal(
      replayed.some((frame) => frame.kind === 'permission_request' && frame.requestId === 'req-settled'),
      false,
      'already-resolved permission_request must not be replayed on a completed run',
    );
    assert.equal(
      replayed.some((frame) => frame.kind === 'permission_request' && frame.requestId === 'req-cancelled'),
      false,
      'already-cancelled permission_request must not be replayed on a completed run',
    );
    assert.equal(
      replayed.some((frame) => frame.kind === 'permission_request' && frame.requestId === 'req-open'),
      true,
      'unresolved permission_request must remain deliverable on replay',
    );
  });
});

test('a completed run stays registered while its session still has background work', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await withIsolatedDatabase(async () => {
      let working = true;
      chatRunRegistry.setRetentionGuard((sessionId) => sessionId === SESSION_ID && working);
      startAndCompleteRun(createFakeSocket());

      mock.timers.tick(FIVE_MINUTES);
      assert.ok(chatRunRegistry.getRun(SESSION_ID), 'the run must outlive the retention window while work is outstanding');

      working = false;
      mock.timers.tick(FIVE_MINUTES);
      assert.equal(chatRunRegistry.getRun(SESSION_ID), undefined, 'once the work is gone the run is evicted as before');
    });
  } finally {
    mock.timers.reset();
  }
});

test('a retained run\'s eviction timer cannot evict the session\'s next run early', async () => {
  // Run one completes with work outstanding and is re-armed at five minutes;
  // run two takes the slot and completes with two minutes of retention to
  // go. Run one's timer firing on the slot alone would evict run two.
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await withIsolatedDatabase(async () => {
      let working = true;
      chatRunRegistry.setRetentionGuard((sessionId) => sessionId === SESSION_ID && working);
      const first = startAndCompleteRun(createFakeSocket());
      mock.timers.tick(FIVE_MINUTES);
      assert.equal(chatRunRegistry.getRun(SESSION_ID), first);

      working = false;
      mock.timers.tick(FIVE_MINUTES - 2 * 60 * 1000);
      const second = startAndCompleteRun(createFakeSocket());
      assert.equal(chatRunRegistry.getRun(SESSION_ID), second);

      // Run one's re-armed timer fires now; run two's has two minutes left.
      mock.timers.tick(2 * 60 * 1000);
      assert.equal(chatRunRegistry.getRun(SESSION_ID), second, 'run two keeps its own retention window');
      mock.timers.tick(FIVE_MINUTES);
      assert.equal(chatRunRegistry.getRun(SESSION_ID), undefined);
    });
  } finally {
    mock.timers.reset();
  }
});
