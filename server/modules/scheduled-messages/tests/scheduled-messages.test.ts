import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, scheduledMessagesDb, sessionDraftsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import {
  closeScheduledMessageDispatcher,
  dispatchDueScheduledMessages,
  dispatchQueuedMessages,
  initializeScheduledMessageDispatcher,
  runDispatchPass,
} from '@/modules/scheduled-messages/services/scheduled-message-dispatcher.service.js';
import { scheduledMessagesService } from '@/modules/scheduled-messages/services/scheduled-messages.service.js';
import { chatRunRegistry, connectedClients } from '@/modules/websocket/index.js';
import { TurnNotSentError } from '@/shared/utils.js';

const SESSION_ID = 'scheduled-session';

async function withIsolatedDatabase(runTest: (userId: number) => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'scheduled-messages-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  try {
    const user = userDb.createUser('scheduler', 'hash');
    sessionsDb.createAppSession(SESSION_ID, 'claude', tempDirectory, 'Scheduled session');
    await runTest(Number(user.id));
  } finally {
    chatRunRegistry.clearAll();
    connectedClients.clear();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

/** A runtime whose first run stays open until released, like a turn held for a Monitor. */
function holdFirstRun() {
  let released = false;
  let finish: (() => void) | undefined;
  return {
    run: () => (released ? Promise.resolve() : new Promise<void>((resolve) => { finish = resolve; })),
    release: () => {
      released = true;
      finish?.();
    },
  };
}

type RunCall = { provider: string; command: string; options: Record<string, unknown> };

function createRuntime(
  runs: RunCall[],
  behaviour: 'ok' | 'throw' = 'ok',
  aborts: string[] = [],
  hasBackgroundWork: (sessionId: string) => boolean = () => false,
) {
  return {
    hasRuntime: () => true,
    hasBackgroundWork,
    run: async (provider: string, command: string, options: Record<string, unknown>) => {
      if (behaviour === 'throw') {
        throw new Error('provider exploded');
      }
      runs.push({ provider, command, options });
    },
    abort: async (_provider: string, sessionId: string) => {
      aborts.push(sessionId);
      return true;
    },
  } as never;
}

/** A chat socket that records what it is sent, standing in for an open browser tab. */
class FakeConnection {
  readyState = 1; // WS_OPEN_STATE
  frames: Array<Record<string, unknown>> = [];

  send(data: string): void {
    this.frames.push(JSON.parse(data) as Record<string, unknown>);
  }

  /** The scheduled-message announcements among everything this socket received. */
  announcements(): Array<Record<string, unknown>> {
    return this.frames.filter((frame) => frame.kind === 'scheduled_messages_changed');
  }
}

function openTab(): FakeConnection {
  const connection = new FakeConnection();
  connectedClients.add(connection as never);
  return connection;
}

test('a message due in the past is sent on the next pass, not skipped', async () => {
  await withIsolatedDatabase(async (userId) => {
    // The server was down when this came due.
    scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'run the nightly checks',
      scheduledFor: new Date(Date.now() - 60_000).toISOString(),
    });

    const runs: RunCall[] = [];
    const sent = await dispatchDueScheduledMessages(createRuntime(runs));

    assert.equal(sent, 1);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].command, 'run the nightly checks');
    assert.equal(scheduledMessagesDb.listForSession(userId, SESSION_ID)[0].status, 'sent');
  });
});

test('a queued message is sent by the server without a browser connection', async () => {
  await withIsolatedDatabase(async (userId) => {
    sessionDraftsDb.saveDraft(userId, SESSION_ID, {
      text: '',
      queuedMessage: {
        content: 'continue on the VPS',
        options: { model: 'claude-opus-5' },
        attachments: [{ path: '/tmp/upload.png' }],
      },
    });

    const runs: RunCall[] = [];
    assert.equal(await dispatchQueuedMessages(createRuntime(runs)), 1);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].command, 'continue on the VPS');
    assert.equal(runs[0].options.model, 'claude-opus-5');
    assert.deepEqual(runs[0].options.attachments, []);
    assert.equal(sessionDraftsDb.getDrafts(userId).length, 0);
  });
});

test('a queued message stays pending while its session is busy', async () => {
  await withIsolatedDatabase(async (userId) => {
    sessionDraftsDb.saveDraft(userId, SESSION_ID, {
      text: '',
      queuedMessage: { content: 'send after this run' },
    });
    chatRunRegistry.startRun({
      appSessionId: SESSION_ID,
      provider: 'claude',
      providerSessionId: null,
      connection: null,
      userId,
    });

    const runs: RunCall[] = [];
    assert.equal(await dispatchQueuedMessages(createRuntime(runs)), 0);
    assert.equal(runs.length, 0);
    assert.deepEqual(sessionDraftsDb.getDrafts(userId)[0]?.queuedMessage, {
      content: 'send after this run',
    });
  });
});

test('a queued message waits for background work its session\'s last turn left running', async () => {
  await withIsolatedDatabase(async (userId) => {
    sessionDraftsDb.saveDraft(userId, SESSION_ID, {
      text: '',
      queuedMessage: { content: 'send after the background job' },
    });
    // Turn A ended, so its run is completed, but it backgrounded a command
    // that is still running under A's CLI process.
    const runA = chatRunRegistry.startRun({
      appSessionId: SESSION_ID,
      provider: 'claude',
      providerSessionId: null,
      connection: null,
      userId,
    });
    runA!.writer.sendComplete({ exitCode: 0 });
    assert.equal(chatRunRegistry.isProcessing(SESSION_ID), false);

    let backgroundWork = true;
    const runs: RunCall[] = [];
    const runtime = createRuntime(runs, 'ok', [], (sessionId) => sessionId === SESSION_ID && backgroundWork);

    // Starting B now would replace that process and stop the command.
    assert.equal(await dispatchQueuedMessages(runtime), 0);
    assert.equal(runs.length, 0);
    assert.deepEqual(sessionDraftsDb.getDrafts(userId)[0]?.queuedMessage, {
      content: 'send after the background job',
    });

    // Once the work has reported back, B goes on the next pass.
    backgroundWork = false;
    assert.equal(await dispatchQueuedMessages(runtime), 1);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].command, 'send after the background job');
    assert.equal(sessionDraftsDb.getDrafts(userId).length, 0);
  });
});

/** Lets the run-settled microtask and the detached turn it starts finish. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test('a queued message is sent as soon as the run it waited on settles, not on the next poll', async () => {
  await withIsolatedDatabase(async (userId) => {
    const runs: RunCall[] = [];
    initializeScheduledMessageDispatcher(createRuntime(runs));
    // The catch-up pass that init starts finds nothing; only the settle can send.
    await settle();
    try {
      const run = chatRunRegistry.startRun({
        appSessionId: SESSION_ID,
        provider: 'claude',
        providerSessionId: null,
        connection: null,
        userId,
      });
      sessionDraftsDb.saveDraft(userId, SESSION_ID, {
        text: '',
        queuedMessage: { content: 'send when this turn ends' },
      });
      await settle();
      assert.equal(runs.length, 0, 'the session is still busy');

      run!.writer.sendComplete({ exitCode: 0 });
      await settle();

      assert.equal(runs.length, 1);
      assert.equal(runs[0].command, 'send when this turn ends');
      assert.equal(sessionDraftsDb.getDrafts(userId).length, 0);
    } finally {
      closeScheduledMessageDispatcher();
    }
  });
});

test('a closed dispatcher no longer sends on run settle', async () => {
  await withIsolatedDatabase(async (userId) => {
    const runs: RunCall[] = [];
    initializeScheduledMessageDispatcher(createRuntime(runs));
    // Let the catch-up pass that init starts finish before shutting down.
    await settle();
    closeScheduledMessageDispatcher();

    const run = chatRunRegistry.startRun({
      appSessionId: SESSION_ID,
      provider: 'claude',
      providerSessionId: null,
      connection: null,
      userId,
    });
    sessionDraftsDb.saveDraft(userId, SESSION_ID, {
      text: '',
      queuedMessage: { content: 'left for the poll' },
    });
    run!.writer.sendComplete({ exitCode: 0 });
    await settle();

    assert.equal(runs.length, 0);
    assert.deepEqual(sessionDraftsDb.getDrafts(userId)[0]?.queuedMessage, { content: 'left for the poll' });
  });
});

test('a run settling just before the dispatcher closes does not send', async () => {
  await withIsolatedDatabase(async (userId) => {
    const runs: RunCall[] = [];
    initializeScheduledMessageDispatcher(createRuntime(runs));
    await settle();

    const run = chatRunRegistry.startRun({
      appSessionId: SESSION_ID,
      provider: 'claude',
      providerSessionId: null,
      connection: null,
      userId,
    });
    sessionDraftsDb.saveDraft(userId, SESSION_ID, {
      text: '',
      queuedMessage: { content: 'left for the poll' },
    });
    // Same tick: the settle notification is still pending when we close.
    run!.writer.sendComplete({ exitCode: 0 });
    closeScheduledMessageDispatcher();
    await settle();

    assert.equal(runs.length, 0);
  });
});

test('a queued turn waits for the due messages of its session instead of being interrupted by them', async () => {
  await withIsolatedDatabase(async (userId) => {
    for (const [content, ageMs] of [['due first', 120_000], ['due second', 60_000]] as const) {
      scheduledMessagesService.schedule({
        userId,
        sessionId: SESSION_ID,
        content,
        scheduledFor: new Date(Date.now() - ageMs).toISOString(),
      });
    }
    sessionDraftsDb.saveDraft(userId, SESSION_ID, { text: '', queuedMessage: { content: 'queued' } });

    // The queued turn keeps running until released, so a due message that
    // lands after it would have to interrupt it.
    const runs: string[] = [];
    const aborts: string[] = [];
    let releaseQueued: () => void = () => {};
    const queuedDone = new Promise<void>((resolve) => {
      releaseQueued = resolve;
    });
    const runtime = {
      hasRuntime: () => true,
      hasBackgroundWork: () => false,
      run: async (_provider: string, command: string) => {
        runs.push(command);
        if (command === 'queued') {
          await queuedDone;
        }
      },
      abort: async (_provider: string, sessionId: string) => {
        aborts.push(sessionId);
        return true;
      },
    } as never;

    initializeScheduledMessageDispatcher(runtime);
    try {
      for (let i = 0; i < 50 && runs.length < 3; i += 1) {
        await settle();
      }
      assert.deepEqual(runs, ['due first', 'due second', 'queued']);
      assert.deepEqual(aborts, []);
    } finally {
      releaseQueued();
      await settle();
      closeScheduledMessageDispatcher();
    }
  });
});

test('a scoped pass only looks at the given session', async () => {
  await withIsolatedDatabase(async (userId) => {
    sessionsDb.createAppSession('other-session', 'claude', '/tmp', 'Other session');
    sessionDraftsDb.saveDraft(userId, SESSION_ID, { text: '', queuedMessage: { content: 'mine' } });
    sessionDraftsDb.saveDraft(userId, 'other-session', { text: '', queuedMessage: { content: 'theirs' } });

    const runs: RunCall[] = [];
    assert.equal(await dispatchQueuedMessages(createRuntime(runs), SESSION_ID), 1);
    assert.deepEqual(runs.map((run) => run.command), ['mine']);
    assert.equal(sessionDraftsDb.listQueuedMessages().length, 1);
    assert.equal(sessionDraftsDb.listQueuedMessages()[0].sessionId, 'other-session');
  });
});

test('follow-ups queued during one turn are all sent, once, in order, as the next turn', async () => {
  await withIsolatedDatabase(async (userId) => {
    for (const content of ['follow-up A', 'follow-up B', 'follow-up C']) {
      sessionDraftsDb.appendQueuedMessage(userId, SESSION_ID, { content, options: { model: 'opus' }, attachments: [] });
    }

    const runs: RunCall[] = [];
    assert.equal(await dispatchQueuedMessages(createRuntime(runs)), 1);
    assert.equal(await dispatchQueuedMessages(createRuntime(runs)), 0, 'nothing is left to send');

    assert.equal(runs.length, 1);
    assert.equal(runs[0].command, 'follow-up A\n\nfollow-up B\n\nfollow-up C');
    assert.equal(runs[0].options.model, 'opus');
    assert.equal(sessionDraftsDb.getDrafts(userId).length, 0);
  });
});

test('a draft-text save after the queued message was sent does not send it again', async () => {
  await withIsolatedDatabase(async (userId) => {
    sessionDraftsDb.appendQueuedMessage(userId, SESSION_ID, { content: 'send me once', attachments: [] });
    const runs: RunCall[] = [];
    assert.equal(await dispatchQueuedMessages(createRuntime(runs)), 1);

    // The composer keeps saving its text while the user types the next
    // follow-up; its copy of the queue still holds the message just sent.
    sessionDraftsDb.saveDraftText(userId, SESSION_ID, 'typing the next one');

    assert.equal(await dispatchQueuedMessages(createRuntime(runs)), 0);
    assert.deepEqual(runs.map((run) => run.command), ['send me once']);
  });
});

test('a due message interrupts a run in progress instead of failing', async () => {
  await withIsolatedDatabase(async (userId) => {
    scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'the schedule wins',
      scheduledFor: new Date(Date.now() - 1_000).toISOString(),
    });
    chatRunRegistry.startRun({
      appSessionId: SESSION_ID,
      provider: 'claude',
      providerSessionId: null,
      connection: null,
      userId,
    });

    const runs: RunCall[] = [];
    const aborts: string[] = [];
    assert.equal(await dispatchDueScheduledMessages(createRuntime(runs, 'ok', aborts)), 1);

    assert.deepEqual(aborts, [SESSION_ID]);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].command, 'the schedule wins');
    assert.equal(scheduledMessagesDb.listForSession(userId, SESSION_ID)[0].status, 'sent');
  });
});

test('a message that is not due yet is left alone', async () => {
  await withIsolatedDatabase(async (userId) => {
    scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'later',
      scheduledFor: new Date(Date.now() + 3_600_000).toISOString(),
    });

    const runs: RunCall[] = [];
    assert.equal(await dispatchDueScheduledMessages(createRuntime(runs)), 0);
    assert.equal(runs.length, 0);
    assert.equal(scheduledMessagesDb.listForSession(userId, SESSION_ID)[0].status, 'pending');
  });
});

test('a due message is claimed once, so overlapping passes cannot double-send it', async () => {
  await withIsolatedDatabase(async (userId) => {
    scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'only once',
      scheduledFor: new Date(Date.now() - 1_000).toISOString(),
    });

    const runs: RunCall[] = [];
    const runtime = createRuntime(runs);
    await Promise.all([
      dispatchDueScheduledMessages(runtime),
      dispatchDueScheduledMessages(runtime),
    ]);

    assert.equal(runs.length, 1);
  });
});

test('the composer settings it was scheduled with travel with it', async () => {
  await withIsolatedDatabase(async (userId) => {
    scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'with options',
      options: { model: 'claude-opus-5', permissionMode: 'plan' },
      scheduledFor: new Date(Date.now() - 1_000).toISOString(),
    });

    const runs: RunCall[] = [];
    await dispatchDueScheduledMessages(createRuntime(runs));

    assert.equal(runs[0].options.model, 'claude-opus-5');
    assert.equal(runs[0].options.permissionMode, 'plan');
  });
});

test('a provider failure is recorded on the message instead of vanishing', async () => {
  await withIsolatedDatabase(async (userId) => {
    scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'will fail',
      scheduledFor: new Date(Date.now() - 1_000).toISOString(),
    });

    await dispatchDueScheduledMessages(createRuntime([], 'throw'));

    const row = scheduledMessagesDb.listForSession(userId, SESSION_ID)[0];
    assert.equal(row.status, 'failed');
    assert.match(row.failure_reason ?? '', /provider exploded/);
  });
});

test('a cancelled message never fires', async () => {
  await withIsolatedDatabase(async (userId) => {
    const scheduled = scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'never mind',
      scheduledFor: new Date(Date.now() - 1_000).toISOString(),
    });
    scheduledMessagesService.cancel(userId, scheduled.id);

    const runs: RunCall[] = [];
    assert.equal(await dispatchDueScheduledMessages(createRuntime(runs)), 0);
    assert.equal(runs.length, 0);
  });
});

test('a failed message can be dismissed, and stays dismissed', async () => {
  await withIsolatedDatabase(async (userId) => {
    const scheduled = scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'will fail',
      scheduledFor: new Date(Date.now() - 1_000).toISOString(),
    });
    await dispatchDueScheduledMessages(createRuntime([], 'throw'));
    assert.equal(scheduledMessagesDb.listForSession(userId, SESSION_ID)[0].status, 'failed');

    scheduledMessagesService.cancel(userId, scheduled.id);

    assert.equal(scheduledMessagesDb.listForSession(userId, SESSION_ID)[0].status, 'cancelled');
  });
});

test('cancelling something that already fired is refused', async () => {
  await withIsolatedDatabase(async (userId) => {
    const scheduled = scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'gone',
      scheduledFor: new Date(Date.now() - 1_000).toISOString(),
    });
    await dispatchDueScheduledMessages(createRuntime([]));

    assert.throws(
      () => scheduledMessagesService.cancel(userId, scheduled.id),
      (error: Error & { code?: string }) => error.code === 'SCHEDULED_MESSAGE_NOT_PENDING',
    );
  });
});

test('one user cannot cancel another user\'s scheduled message', async () => {
  await withIsolatedDatabase(async (userId) => {
    const scheduled = scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'mine',
      scheduledFor: new Date(Date.now() + 3_600_000).toISOString(),
    });

    assert.throws(
      () => scheduledMessagesService.cancel(userId + 1, scheduled.id),
      (error: Error & { code?: string }) => error.code === 'SCHEDULED_MESSAGE_NOT_PENDING',
    );
    assert.equal(scheduledMessagesDb.listForSession(userId, SESSION_ID)[0].status, 'pending');
  });
});

test('scheduling validates its input', async () => {
  await withIsolatedDatabase(async (userId) => {
    const base = { userId, sessionId: SESSION_ID, scheduledFor: new Date(Date.now() + 1000).toISOString() };

    assert.throws(
      () => scheduledMessagesService.schedule({ ...base, content: '   ' }),
      (error: Error & { code?: string }) => error.code === 'CONTENT_REQUIRED',
    );
    assert.throws(
      () => scheduledMessagesService.schedule({ ...base, content: 'hi', scheduledFor: 'not a date' }),
      (error: Error & { code?: string }) => error.code === 'INVALID_SCHEDULE_TIME',
    );
    assert.throws(
      () => scheduledMessagesService.schedule({
        ...base,
        content: 'hi',
        scheduledFor: new Date(Date.now() + 400 * 24 * 3600 * 1000).toISOString(),
      }),
      (error: Error & { code?: string }) => error.code === 'SCHEDULE_TOO_FAR_AHEAD',
    );
    assert.throws(
      () => scheduledMessagesService.schedule({ ...base, sessionId: 'nope', content: 'hi' }),
      (error: Error & { code?: string }) => error.code === 'SESSION_NOT_FOUND',
    );
  });
});

// The composer banner is read over REST, so these announcements are the only
// way an open tab learns that its list changed without it doing anything
// (#1546): the banner of a message the timer had already sent stayed up until
// a reload.

test('a due message is announced to open tabs as it is claimed, before its turn runs', async () => {
  await withIsolatedDatabase(async (userId) => {
    scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'run the nightly checks',
      scheduledFor: new Date(Date.now() - 1_000).toISOString(),
    });
    const tab = openTab();

    let announcedBeforeTheTurn: Array<Record<string, unknown>> = [];
    const runtime = {
      hasRuntime: () => true,
      hasBackgroundWork: () => false,
      run: async () => {
        announcedBeforeTheTurn = tab.announcements();
      },
      abort: async () => true,
    } as never;
    assert.equal(await dispatchDueScheduledMessages(runtime), 1);

    // The banner comes down when the turn starts, not after it finishes,
    // which for a long turn can be many minutes later.
    assert.equal(announcedBeforeTheTurn.length, 1);
    assert.equal(announcedBeforeTheTurn[0].sessionId, SESSION_ID);
    assert.equal(tab.announcements().length, 1);
  });
});

test('a pass sends a session\'s due messages in order, claiming each as it goes', async () => {
  await withIsolatedDatabase(async (userId) => {
    const otherSessionId = 'other-scheduled-session';
    sessionsDb.createAppSession(otherSessionId, 'claude', tmpdir(), 'Other scheduled session');
    for (const [sessionId, content] of [
      [SESSION_ID, 'first for this session'],
      [SESSION_ID, 'second for this session'],
      [otherSessionId, 'only one for the other session'],
    ]) {
      scheduledMessagesService.schedule({
        userId,
        sessionId,
        content,
        scheduledFor: new Date(Date.now() - 1_000).toISOString(),
      });
    }
    const tab = openTab();

    // A session's second message is claimed (and announced) only once the
    // first has gone, so it is never recorded as sent while it still waits.
    const runs: RunCall[] = [];
    const runtime = createRuntime(runs);
    assert.equal(await dispatchDueScheduledMessages(runtime), 3);
    assert.deepEqual(tab.announcements().map((frame) => frame.sessionId).sort(), [otherSessionId, SESSION_ID, SESSION_ID]);
    assert.deepEqual(runs.map((run) => run.command).filter((content) => content.endsWith('for this session')), ['first for this session', 'second for this session']);
    assert.equal(await dispatchDueScheduledMessages(runtime), 0);
  });
});

test('a message that fails to send is announced again once the reason is recorded', async () => {
  await withIsolatedDatabase(async (userId) => {
    scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'will fail',
      scheduledFor: new Date(Date.now() - 1_000).toISOString(),
    });
    const tab = openTab();

    await dispatchDueScheduledMessages(createRuntime([], 'throw'));

    // Claimed (the banner comes down), then failed (it comes back as the
    // failure notice).
    assert.deepEqual(tab.announcements().map((frame) => frame.sessionId), [SESSION_ID, SESSION_ID]);
    assert.equal(scheduledMessagesDb.listForSession(userId, SESSION_ID)[0].status, 'failed');
  });
});

test('scheduling and cancelling are announced, so other tabs and devices follow', async () => {
  await withIsolatedDatabase(async (userId) => {
    const tab = openTab();

    const scheduled = scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'from another tab',
      scheduledFor: new Date(Date.now() + 3_600_000).toISOString(),
    });
    assert.equal(tab.announcements().length, 1);

    scheduledMessagesService.cancel(userId, scheduled.id);
    assert.equal(tab.announcements().length, 2);

    // A refused cancel changed nothing, so there is nothing to announce.
    assert.throws(() => scheduledMessagesService.cancel(userId, scheduled.id));
    assert.equal(tab.announcements().length, 2);

    // The frame names the session and nothing else: each tab reads the list
    // again through its own authenticated request.
    for (const frame of tab.announcements()) {
      assert.deepEqual(Object.keys(frame).sort(), ['kind', 'sessionId', 'timestamp']);
      assert.equal(frame.sessionId, SESSION_ID);
    }
  });
});

test('a socket that cannot be written to does not stop a claimed message from being sent', async () => {
  await withIsolatedDatabase(async (userId) => {
    scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'still goes',
      scheduledFor: new Date(Date.now() - 1_000).toISOString(),
    });
    const closedTab = openTab();
    closedTab.readyState = 3; // CLOSED
    connectedClients.add({
      readyState: 1,
      send: () => {
        throw new Error('socket went away mid-send');
      },
    } as never);

    const runs: RunCall[] = [];
    assert.equal(await dispatchDueScheduledMessages(createRuntime(runs)), 1);

    assert.equal(runs.length, 1);
    assert.equal(runs[0].command, 'still goes');
    assert.equal(closedTab.frames.length, 0);
  });
});

test('a turn held open from an earlier pass does not hold back the next pass', async () => {
  // A dispatched Claude turn that leaves a Monitor running stays open until
  // the work reports back; other sessions' messages must still go.
  await withIsolatedDatabase(async (userId) => {
    sessionsDb.createAppSession('other-session', 'claude', '/tmp', 'Other session');
    sessionsDb.createAppSession('third-session', 'claude', '/tmp', 'Third session');
    scheduledMessagesDb.create({ userId, sessionId: SESSION_ID, content: 'long', options: {}, scheduledFor: new Date(Date.now() - 2_000) });

    const started: string[] = [];
    const first = holdFirstRun();
    const runtime = {
      ...(createRuntime([]) as object),
      run: (_provider: string, command: string) => {
        started.push(command);
        return started.length === 1 ? first.run() : Promise.resolve();
      },
    } as never;

    const firstPass = runDispatchPass(runtime);
    try {
      scheduledMessagesDb.create({ userId, sessionId: 'third-session', content: 'due elsewhere', options: {}, scheduledFor: new Date(Date.now() - 1_000) });
      sessionDraftsDb.appendQueuedMessage(userId, 'other-session', { content: 'queued elsewhere', attachments: [] });
      sessionDraftsDb.appendQueuedMessage(userId, SESSION_ID, { content: 'queued behind the long turn', attachments: [] });
      await runDispatchPass(runtime);

      assert.deepEqual(started.sort(), ['due elsewhere', 'long', 'queued elsewhere']);
      assert.deepEqual(sessionDraftsDb.listQueuedMessages().map((row) => row.sessionId), [SESSION_ID], 'the busy session keeps its queued turn');
    } finally {
      first.release();
      await firstPass;
    }
  });
});

test('a queued turn waits while a scheduled send for its session is still going', async () => {
  await withIsolatedDatabase(async (userId) => {
    scheduledMessagesDb.create({ userId, sessionId: SESSION_ID, content: 'scheduled', options: {}, scheduledFor: new Date(Date.now() - 1_000) });
    const first = holdFirstRun();
    let started = false;
    const runtime = {
      ...(createRuntime([]) as object),
      run: (_provider: string, command: string) => {
        if (command !== 'scheduled') return Promise.resolve();
        started = true;
        return first.run();
      },
    } as never;

    const pass = dispatchDueScheduledMessages(runtime);
    try {
      for (let attempt = 0; attempt < 50 && !started; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(started, true);
      // The turn has completed in the registry, but its send has not settled.
      chatRunRegistry.clearAll();
      sessionDraftsDb.appendQueuedMessage(userId, SESSION_ID, { content: 'queued', attachments: [] });
      assert.equal(await dispatchQueuedMessages(runtime), 0);
    } finally {
      first.release();
      await pass;
    }
    assert.equal(await dispatchQueuedMessages(runtime), 1);
  });
});

test('due messages for different sessions go side by side within one pass', async () => {
  await withIsolatedDatabase(async (userId) => {
    sessionsDb.createAppSession('other-session', 'claude', '/tmp', 'Other session');
    scheduledMessagesDb.create({ userId, sessionId: SESSION_ID, content: 'long', options: {}, scheduledFor: new Date(Date.now() - 2_000) });
    scheduledMessagesDb.create({ userId, sessionId: 'other-session', content: 'next', options: {}, scheduledFor: new Date(Date.now() - 1_000) });

    const started: string[] = [];
    const first = holdFirstRun();
    const runtime = {
      ...(createRuntime([]) as object),
      run: (_provider: string, command: string) => {
        started.push(command);
        return command === 'long' ? first.run() : Promise.resolve();
      },
    } as never;

    const pass = dispatchDueScheduledMessages(runtime);
    try {
      for (let attempt = 0; attempt < 50 && started.length < 2; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.deepEqual(started.sort(), ['long', 'next']);
    } finally {
      first.release();
      await pass;
    }
  });
});

test('a session\'s next due message stays pending while its earlier send is going', async () => {
  // A later pass must neither overtake nor interrupt the earlier pass's turn,
  // and a message that has not gone must not be recorded as sent.
  await withIsolatedDatabase(async (userId) => {
    scheduledMessagesDb.create({ userId, sessionId: SESSION_ID, content: 'first', options: {}, scheduledFor: new Date(Date.now() - 3_000) });
    scheduledMessagesDb.create({ userId, sessionId: SESSION_ID, content: 'second', options: {}, scheduledFor: new Date(Date.now() - 2_000) });

    const started: string[] = [];
    const first = holdFirstRun();
    const runtime = {
      ...(createRuntime([]) as object),
      run: (_provider: string, command: string) => {
        started.push(command);
        return command === 'first' ? first.run() : Promise.resolve();
      },
    } as never;

    const firstPass = dispatchDueScheduledMessages(runtime);
    try {
      // Due in the same pass, but claimed one at a time.
      for (let attempt = 0; attempt < 50 && started.length < 1; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.deepEqual(started, ['first']);
      assert.equal(await dispatchDueScheduledMessages(runtime), 0);
      assert.deepEqual(started, ['first']);
      const statuses = scheduledMessagesDb.listForSession(userId, SESSION_ID).map((row) => `${row.content}:${row.status}`).sort();
      assert.deepEqual(statuses, ['first:sent', 'second:pending']);
    } finally {
      first.release();
      await firstPass;
    }

    // The earlier pass sends it right after the first, not a poll later.
    assert.deepEqual(started, ['first', 'second']);
    assert.equal(await dispatchDueScheduledMessages(runtime), 0);
  });
});

test('a queued steer goes over background work only when that stops none of it', async () => {
  await withIsolatedDatabase(async (userId) => {
    // What the composer queues when a steer arrived after its turn had ended.
    sessionDraftsDb.saveDraft(userId, SESSION_ID, {
      text: '',
      queuedMessage: { content: 'steered too late', options: { model: 'model-1', joinHeldWork: true } },
    });
    let takesOver = false;
    const asked: Array<Record<string, unknown>> = [];
    const runs: RunCall[] = [];
    const runtime = Object.assign(createRuntime(runs, 'ok', [], () => true) as object, {
      canTakeOver: (_provider: string, _sessionId: string, options: Record<string, unknown>) => {
        asked.push(options);
        return takesOver;
      },
    }) as never;

    // Another model, say: starting a turn would replace the process.
    assert.equal(await dispatchQueuedMessages(runtime), 0);
    assert.equal(runs.length, 0);

    takesOver = true;
    assert.equal(await dispatchQueuedMessages(runtime), 1);
    assert.equal(runs[0].command, 'steered too late');
    assert.equal(asked.at(-1)?.model, 'model-1', 'judged with the options it would run with');
  });
});

test('a refused steer joined to a waiting message does not send it past background work', async () => {
  const marked = { model: 'model-1', joinHeldWork: true };
  const unmarked = { model: 'model-1' };
  for (const [earlier, later] of [[unmarked, marked], [marked, unmarked], [unmarked, undefined], [marked, undefined]]) {
    await withIsolatedDatabase(async (userId) => {
      sessionDraftsDb.appendQueuedMessage(userId, SESSION_ID, { content: 'first', options: earlier, attachments: [] });
      sessionDraftsDb.appendQueuedMessage(userId, SESSION_ID, { content: 'second', options: later, attachments: [] });

      const runs: RunCall[] = [];
      const runtime = Object.assign(createRuntime(runs, 'ok', [], () => true) as object, {
        canTakeOver: () => true,
      }) as never;

      assert.equal(await dispatchQueuedMessages(runtime), 0);
      assert.equal(runs.length, 0);
    });
  }
});

test('refused steers joined together still go over background work', async () => {
  await withIsolatedDatabase(async (userId) => {
    for (const content of ['first', 'second']) {
      sessionDraftsDb.appendQueuedMessage(userId, SESSION_ID, { content, options: { joinHeldWork: true }, attachments: [] });
    }

    const runs: RunCall[] = [];
    const runtime = Object.assign(createRuntime(runs, 'ok', [], () => true) as object, {
      canTakeOver: () => true,
    }) as never;

    assert.equal(await dispatchQueuedMessages(runtime), 1);
    assert.equal(runs[0].command, 'first\n\nsecond');
  });
});

test('a queued turn the provider never got stays queued and is not tried again until it can go', async () => {
  // Without the mark, too: work that reports no task does not make the session look busy.
  for (const joinHeldWork of [true, undefined]) {
    await withIsolatedDatabase(async (userId) => {
      const message = { content: 'keep me', options: { model: 'model-1', joinHeldWork }, attachments: [] };
      sessionDraftsDb.appendQueuedMessage(userId, SESSION_ID, message);

      let refuses = true;
      const attempts: string[] = [];
      const runtime = Object.assign(createRuntime([]) as object, {
        // The held process takes no turn once it has refused one.
        canTakeOver: () => attempts.length === 0 || !refuses,
        run: async (_provider: string, command: string) => {
          attempts.push(command);
          if (refuses) throw new TurnNotSentError('mode refused');
        },
      }) as never;

      initializeScheduledMessageDispatcher(runtime);
      try {
        await new Promise((resolve) => { setTimeout(resolve, 50); });
        assert.deepEqual(attempts, ['keep me'], 'the end of the failed run does not send it again');
        assert.equal(sessionDraftsDb.listQueuedMessages(SESSION_ID).length, 1);
        assert.equal(await dispatchQueuedMessages(runtime), 0, 'nor does the next poll');

        refuses = false;
        assert.equal(await dispatchQueuedMessages(runtime), 1);
        assert.deepEqual(attempts, ['keep me', 'keep me']);
        assert.equal(sessionDraftsDb.listQueuedMessages(SESSION_ID).length, 0);
      } finally {
        closeScheduledMessageDispatcher();
      }
    });
  }
});

test('a turn the provider never got stays ahead of one queued while it was tried', async () => {
  await withIsolatedDatabase(async (userId) => {
    const queue = (content: string) => sessionDraftsDb.appendQueuedMessage(userId, SESSION_ID, { content, attachments: [] });
    queue('first');

    let refuses = true;
    const attempts: string[] = [];
    const runtime = Object.assign(createRuntime([]) as object, {
      canTakeOver: () => !refuses,
      run: async (_provider: string, command: string) => {
        attempts.push(command);
        if (attempts.length === 1) queue('second');
        if (refuses) throw new TurnNotSentError('mode refused');
      },
    }) as never;

    initializeScheduledMessageDispatcher(runtime);
    try {
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      assert.deepEqual(attempts, ['first'], 'the end of the failed run does not send the second one');

      refuses = false;
      await dispatchQueuedMessages(runtime);
      assert.deepEqual(attempts, ['first', 'first\n\nsecond']);
    } finally {
      closeScheduledMessageDispatcher();
    }
  });
});

test('a queued turn that failed after the provider had it is not sent a second time', async () => {
  await withIsolatedDatabase(async (userId) => {
    sessionDraftsDb.appendQueuedMessage(userId, SESSION_ID, { content: 'once', attachments: [] });

    assert.equal(await dispatchQueuedMessages(createRuntime([], 'throw')), 1);
    assert.equal(sessionDraftsDb.listQueuedMessages(SESSION_ID).length, 0);
  });
});
