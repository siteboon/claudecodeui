import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

import {
  closeConnection,
  initializeDatabase,
  scheduledMessagesDb,
  sessionDraftsDb,
  sessionsDb,
  userDb,
  userPreferencesDb,
} from '@/modules/database/index.js';
import { claudeUsageLimitService, sessionsService } from '@/modules/providers/index.js';
import {
  closeScheduledMessageDispatcher,
  initializeScheduledMessageDispatcher,
  scheduledMessagesService,
} from '@/modules/scheduled-messages/index.js';
import { closeUsageLimitPause, initializeUsageLimitPause } from '@/modules/usage-limit-pause/index.js';
import { chatRunRegistry, runDetachedChatTurn } from '@/modules/websocket/index.js';
import { createNormalizedMessage } from '@/shared/utils.js';

/** The pause over the real run registry, dispatcher and database; only the provider is a stand-in. */

const SESSION_ID = 'paused-session';
const HOUR = 60 * 60 * 1000;
/** Restarting the dispatcher makes it poll at once, for due and for queued messages. */
const pollNow = (runtime: never) => {
  closeScheduledMessageDispatcher();
  initializeScheduledMessageDispatcher(runtime);
};
const tick = () => new Promise((resolve) => { setTimeout(resolve, 20); });

function reportUsage(used: number, resetsAtMs: number): void {
  claudeUsageLimitService.record({
    status: 'allowed',
    rateLimitType: 'five_hour',
    overageStatus: 'rejected',
    isUsingOverage: false,
    unifiedWindows: {
      five_hour: { utilization: used, resetsAt: Math.floor(resetsAtMs / 1000) },
      seven_day: { utilization: 0.5, resetsAt: Math.floor(resetsAtMs / 1000) },
    },
  });
}

async function withPausedServer(
  runTest: (context: {
    userId: number;
    runs: Array<{ command: string; options: Record<string, unknown> }>;
    steered: string[];
    aborted: string[];
    runtime: never;
    finishTurn: () => void;
  }) => Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(tmpdir(), 'usage-limit-pause-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await initializeDatabase();

  const runs: Array<{ command: string; options: Record<string, unknown> }> = [];
  const steered: string[] = [];
  const aborted: string[] = [];
  let finishTurn: () => void = () => {};
  const runtime = {
    hasRuntime: () => true,
    hasBackgroundWork: () => false,
    run: async (_provider: string, command: string, options: Record<string, unknown>, writer: { send: (message: unknown) => void }) => {
      runs.push({ command, options });
      writer.send(createNormalizedMessage({ kind: 'tool_use', toolName: 'Bash', toolId: 't1', sessionId: SESSION_ID, provider: 'claude' }));
      await new Promise<void>((resolve) => { finishTurn = resolve; });
      writer.send(createNormalizedMessage({ kind: 'text', role: 'assistant', content: 'A is done, B is left.', sessionId: SESSION_ID, provider: 'claude' }));
      writer.send(createNormalizedMessage({ kind: 'complete', exitCode: 0, sessionId: SESSION_ID, provider: 'claude' }));
    },
    steer: async (_provider: string, _sessionId: string, command: string) => { steered.push(command); return true; },
    abort: async (_provider: string, sessionId: string) => { aborted.push(sessionId); return true; },
  } as never;

  try {
    const userId = Number(userDb.createUser('pauser', 'hash').id);
    sessionsDb.createAppSession(SESSION_ID, 'claude', directory, 'Paused session');
    userPreferencesDb.savePreferences(userId, {
      userLanguage: 'ru',
      uiPreferences: { usageLimitPause: true },
      claudePermissions: { allowedTools: ['Read'], disallowedTools: ['WebFetch'], skipPermissions: false },
    });
    initializeUsageLimitPause(runtime);
    initializeScheduledMessageDispatcher(runtime);
    await runTest({ userId, runs, steered, aborted, runtime, finishTurn: () => finishTurn() });
  } finally {
    mock.timers.reset();
    closeScheduledMessageDispatcher();
    closeUsageLimitPause();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(directory, { recursive: true, force: true });
  }
}

test('a paused turn is continued after the reset, ahead of the message queued behind it', async () => {
  await withPausedServer(async ({ userId, runs, steered, runtime, finishTurn }) => {
    const resetsAt = Date.now() + HOUR / 2;
    void runDetachedChatTurn(
      { sessionId: SESSION_ID, userId, content: 'long task', options: { model: 'opus', permissionMode: 'acceptEdits' } },
      { runtime },
    );
    await tick();
    reportUsage(0.95, resetsAt);
    await tick();
    assert.equal(steered.length, 1);
    assert.match(steered[0], /Использовано 95% 5-часового лимита/);

    sessionDraftsDb.appendQueuedMessage(userId, SESSION_ID, { content: 'queued by the user', attachments: [] });
    finishTurn();
    await tick();

    const [pause] = scheduledMessagesDb.listPendingForSession(SESSION_ID);
    assert.ok(pause, 'the continuation is scheduled');
    assert.ok(Date.parse(pause.scheduled_for) >= Math.floor(resetsAt / 1000) * 1000 + 60_000);
    const options = JSON.parse(pause.options) as Record<string, unknown>;
    assert.deepEqual(options.usageLimitPause, { attempt: 1 });
    assert.equal(options.permissionMode, 'acceptEdits');
    assert.deepEqual((options.toolsSettings as { disallowedTools: string[] }).disallowedTools, ['WebFetch']);
    pollNow(runtime);
    await tick();
    assert.deepEqual(runs.map((run) => run.command), ['long task'], 'the queued message waits for the paused work');

    // The reset passes.
    mock.timers.enable({ apis: ['Date'], now: resetsAt + 2 * 60_000 });
    pollNow(runtime);
    await tick();
    assert.match(runs[1].command, /5-часовой лимит сбросился/);
    reportUsage(0.01, resetsAt + 5 * HOUR);
    finishTurn();
    await tick();
    assert.equal(runs[2]?.command, 'queued by the user');
    finishTurn();
    await tick();
    assert.deepEqual(scheduledMessagesDb.listPendingForSession(SESSION_ID), []);
  });
});

test('a continuation that runs into the next limit is counted as the second one', async () => {
  await withPausedServer(async ({ userId, runs, runtime, finishTurn }) => {
    const resetsAt = Date.now() + HOUR / 2;
    void runDetachedChatTurn({ sessionId: SESSION_ID, userId, content: 'long task', options: {} }, { runtime });
    await tick();
    reportUsage(0.95, resetsAt);
    await tick();
    finishTurn();
    await tick();

    mock.timers.enable({ apis: ['Date'], now: resetsAt + 2 * 60_000 });
    pollNow(runtime);
    await tick();
    assert.equal(runs.length, 2);
    reportUsage(0.95, resetsAt + 5 * HOUR);
    await tick();
    finishTurn();
    await tick();
    const [pause] = scheduledMessagesDb.listPendingForSession(SESSION_ID);
    assert.deepEqual((JSON.parse(pause.options) as Record<string, unknown>).usageLimitPause, { attempt: 2 });
  });
});

test('an interrupted turn ends as stopped, and the user\'s own next message replaces the continuation', async () => {
  await withPausedServer(async ({ userId, aborted, runtime, finishTurn }) => {
    const resetsAt = Date.now() + HOUR / 2;
    void runDetachedChatTurn({ sessionId: SESSION_ID, userId, content: 'long task' }, { runtime });
    await tick();
    reportUsage(0.9, resetsAt);
    reportUsage(0.98, resetsAt);
    await tick();
    assert.deepEqual(aborted, [SESSION_ID]);
    assert.equal(chatRunRegistry.isProcessing(SESSION_ID), false);
    assert.equal(scheduledMessagesDb.listPendingForSession(SESSION_ID).length, 1);
    finishTurn();

    void runDetachedChatTurn({ sessionId: SESSION_ID, userId, content: 'something else' }, { runtime });
    await tick();
    assert.deepEqual(scheduledMessagesDb.listPendingForSession(SESSION_ID), []);
    finishTurn();
    await tick();
  });
});

test('without the Quick Settings switch nothing is paused', async () => {
  await withPausedServer(async ({ userId, steered, aborted, runtime, finishTurn }) => {
    userPreferencesDb.savePreferences(userId, { uiPreferences: {} });
    void runDetachedChatTurn({ sessionId: SESSION_ID, userId, content: 'long task' }, { runtime });
    await tick();
    reportUsage(0.9, Date.now() + HOUR);
    reportUsage(0.99, Date.now() + HOUR);
    await tick();
    assert.deepEqual([steered, aborted], [[], []]);
    finishTurn();
    await tick();
    assert.deepEqual(scheduledMessagesDb.listPendingForSession(SESSION_ID), []);
  });
});

test('clearing the context calls off the continuation, not the user\'s own scheduled message', async () => {
  await withPausedServer(async ({ userId }) => {
    const schedule = (options: Record<string, unknown>) => scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'Continue',
      options,
      scheduledFor: new Date(Date.now() + HOUR).toISOString(),
    });
    schedule({ usageLimitPause: { attempt: 1 } });
    const manual = schedule({});
    sessionsDb.assignProviderSessionId(SESSION_ID, 'native-session');
    assert.equal((await sessionsService.clearSessionContext(SESSION_ID)).cleared, true);
    assert.deepEqual(scheduledMessagesDb.listPendingForSession(SESSION_ID).map((row) => row.id), [manual.id]);
  });
});
