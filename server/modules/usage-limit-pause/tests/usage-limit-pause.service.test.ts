import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isFiveHourLimitRow,
  saysNothingIsLeft,
} from '@/modules/usage-limit-pause/services/usage-limit-pause.messages.js';
import { createUsageLimitPauseService } from '@/modules/usage-limit-pause/services/usage-limit-pause.service.js';
import type { NormalizedMessage } from '@/shared/types.js';

const MINUTE = 60 * 1000;
const RESET = 3 * 60 * MINUTE;

type Dependencies = Parameters<typeof createUsageLimitPauseService>[0];
type Report = Parameters<ReturnType<typeof createUsageLimitPauseService>['handleReport']>[0];

/** The service with a hand-driven clock, timers and runs. */
function harness(overrides: Partial<Dependencies> = {}) {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { run: () => void; at: number }>();
  const running = new Set<string>();
  const events = new Map<string, NormalizedMessage[]>();
  const steered: Array<[string, string]> = [];
  const stopped: string[] = [];
  const scheduled: Array<{ sessionId: string; content: string; at: number; attempt: number }> = [];
  const cancelled: string[] = [];
  const service = createUsageLimitPauseService({
    now: () => now,
    setTimer: (run, delayMs) => { const id = nextId++; timers.set(id, { run, at: now + delayMs }); return id; },
    clearTimer: (timer) => { timers.delete(timer as number); },
    isEnabled: () => true,
    getLanguage: () => 'en',
    getProvider: () => 'claude',
    isRunning: (sessionId) => running.has(sessionId),
    getEvents: (sessionId) => events.get(sessionId) ?? [],
    steer: async (sessionId, content) => { steered.push([sessionId, content]); return true; },
    stop: async (sessionId) => { stopped.push(sessionId); settle(sessionId, true); return true; },
    scheduleContinuation: (input) => { scheduled.push(input); },
    cancelContinuations: (sessionId) => { cancelled.push(sessionId); },
    log: () => {},
    ...overrides,
  });
  const emit = (sessionId: string, event: Record<string, unknown>) => {
    events.get(sessionId)!.push(event as unknown as NormalizedMessage);
  };
  const start = (sessionId: string, continuation = 0) => {
    running.add(sessionId);
    events.set(sessionId, []);
    service.handleRunStarted(sessionId, continuation);
  };
  function settle(sessionId: string, aborted = false) {
    emit(sessionId, { kind: 'complete', aborted });
    running.delete(sessionId);
    service.handleRunSettled(sessionId);
  }
  const say = (sessionId: string, content: string, model?: string) => emit(sessionId, { kind: 'text', role: 'assistant', content, model });
  /** Claude Code's own row for a request the limit refused. */
  const refuse = (sessionId: string) => emit(sessionId, {
    kind: 'text', role: 'assistant', content: "You've hit your 5-hour limit · resets 3pm (Europe/Berlin)", isUsageLimitError: true,
  });
  const useTool = (sessionId: string) => emit(sessionId, { kind: 'tool_use' });
  const report = (used: number, extra: Partial<Report> = {}) => service.handleReport({
    fiveHourUsed: used, fiveHourResetsAt: RESET, weeklyUsed: 0.5, creditsCoverOverage: false, ...extra,
  });
  const advance = async (ms: number) => {
    now += ms;
    for (const [id, timer] of [...timers]) {
      if (timer.at <= now) { timers.delete(id); timer.run(); }
    }
    await new Promise((resolve) => { setImmediate(resolve); });
  };
  return { service, timers, start, settle, say, refuse, useTool, report, advance, steered, stopped, scheduled, cancelled };
}

test('a working turn is asked once at 95%, then continued after the reset', async () => {
  const h = harness();
  h.start('s1');
  h.useTool('s1');
  h.report(0.9);
  assert.deepEqual(h.steered, []);

  h.report(0.95);
  h.report(0.96);
  await h.advance(5_000);
  assert.equal(h.steered.length, 1);
  assert.match(h.steered[0][1], /95% of the plan's 5-hour limit/);
  assert.match(h.steered[0][1], /resets in 3 h 0 min/);

  h.say('s1', 'Done with A, B is left.');
  h.settle('s1');
  assert.deepEqual(h.stopped, []);
  assert.equal(h.scheduled.length, 1);
  assert.equal(h.scheduled[0].at, RESET + MINUTE);
  assert.equal(h.scheduled[0].attempt, 1);
});

test('at 98% the turn is interrupted and still continued', async () => {
  const h = harness();
  h.start('s1');
  h.useTool('s1');
  h.report(0.95);
  h.report(0.98);
  await h.advance(0);
  assert.deepEqual(h.stopped, ['s1']);
  assert.equal(h.scheduled.length, 1);
});

test('every running Claude chat is covered, whichever one reported', async () => {
  const h = harness({ getProvider: (sessionId) => (sessionId === 'codex' ? 'codex' : 'claude') });
  for (const id of ['s1', 's2', 'codex']) { h.start(id); h.useTool(id); }
  h.report(0.9);
  h.report(0.98);
  await h.advance(0);
  assert.deepEqual(h.stopped, ['s1', 's2']);
});

test('a plain answer is not asked to stop until it starts using tools', async () => {
  const h = harness();
  h.start('s1');
  h.report(0.96);
  await h.advance(5_000);
  assert.deepEqual(h.steered, []);

  // No new report: the figures did not change, only the turn did.
  h.useTool('s1');
  await h.advance(5_000);
  assert.equal(h.steered.length, 1);
});

test('a plain answer that ends near the limit leaves nothing to continue', () => {
  const h = harness();
  h.start('s1');
  h.report(0.96);
  h.say('s1', 'Yes.');
  h.settle('s1');
  assert.deepEqual(h.scheduled, []);
});

test('a turn started past 98% is not interrupted, only continued once refused', async () => {
  const h = harness();
  h.report(0.98);
  h.start('s1');
  h.report(0.98);
  h.report(0.99);
  await h.advance(5_000);
  assert.deepEqual(h.stopped, []);

  h.report(1);
  h.refuse('s1');
  h.settle('s1');
  assert.equal(h.scheduled.length, 1);
});

test('a turn that says nothing is left is not continued', async () => {
  const h = harness();
  h.start('s1');
  h.useTool('s1');
  h.report(0.95);
  await h.advance(0);
  h.say('s1', 'A and B are done.\n\nAll work is finished.');
  h.settle('s1');
  assert.deepEqual(h.scheduled, []);
});

test('a turn the user stopped stays stopped', async () => {
  const h = harness();
  h.start('s1');
  h.useTool('s1');
  h.report(0.95);
  await h.advance(0);
  h.settle('s1', true);
  assert.deepEqual(h.scheduled, []);
});

test('the user\'s next turn cancels the continuation', () => {
  const h = harness();
  h.start('s1');
  assert.deepEqual(h.cancelled, ['s1']);
});

test('continuations in a row stop after three', () => {
  for (const [attempt, expected] of [[2, 1], [3, 0]] as const) {
    const h = harness();
    h.start('s1', attempt);
    h.useTool('s1');
    h.report(0.95);
    h.settle('s1');
    assert.equal(h.scheduled.length, expected);
  }
});

test('a task the user starts right after a continuation is a new count', async () => {
  const h = harness();
  h.start('s1', 3);
  h.settle('s1');
  await h.advance(1_000);
  h.start('s1');
  h.useTool('s1');
  h.report(0.95);
  h.settle('s1');
  assert.equal(h.scheduled[0].attempt, 1);
});

test('a turn started below 98% is interrupted there, even when the next report already says so', async () => {
  const h = harness();
  h.report(0.97);
  h.start('s1');
  h.report(0.98);
  await h.advance(0);
  assert.deepEqual(h.stopped, ['s1']);
});

test('a turn that said it was finished before the interrupt is not continued', async () => {
  const h = harness();
  h.start('s1');
  h.useTool('s1');
  h.report(0.95);
  h.say('s1', 'Both parts are in.\n\nAll work is finished.');
  h.report(0.98);
  await h.advance(0);
  assert.deepEqual([h.stopped, h.scheduled], [['s1'], []]);
});

test('a message the user sends into the asked turn leaves nothing to continue', async () => {
  const h = harness();
  h.start('s1');
  h.useTool('s1');
  h.report(0.95);
  h.service.handleUserAction('s1', 'steered');
  await h.advance(5_000);
  assert.equal(h.steered.length, 1, 'and it is not asked again');
  h.settle('s1');
  assert.deepEqual(h.scheduled, []);
});

test('a turn interrupted at 98% goes on after the reset, also when the user wrote into it', async () => {
  const h = harness();
  h.start('s1');
  h.useTool('s1');
  h.report(0.95);
  h.service.handleUserAction('s1', 'steered');
  h.report(0.98);
  await h.advance(0);
  assert.deepEqual([h.stopped, h.scheduled.length], [['s1'], 1]);
});

test('a stop by the user counts while the interrupt is under way', async () => {
  const h = harness({ stop: () => new Promise(() => {}) });
  h.start('s1');
  h.report(0.9);
  h.report(0.98);
  h.service.handleUserAction('s1', 'stopped');
  h.settle('s1', true);
  assert.deepEqual(h.scheduled, []);
});

test('a turn started past 95% is asked without waiting for another report', async () => {
  const h = harness();
  h.report(0.96);
  h.start('s1');
  h.useTool('s1');
  await h.advance(5_000);
  assert.equal(h.steered.length, 1);
});

test('an interrupt that fails only after the last check is tried again too', async () => {
  const pending: Array<(stopped: boolean) => void> = [];
  const h = harness({ stop: () => new Promise((resolve) => { pending.push(resolve); }) });
  h.start('s1');
  h.report(0.9);
  h.report(0.98);
  await h.advance(5_000);
  assert.equal(pending.length, 1);
  pending[0](false);
  await h.advance(0);
  await h.advance(5_000);
  assert.equal(pending.length, 2);
});

test('nothing happens when switched off, on usage credits, or once the window has reset', async () => {
  const off = harness({ isEnabled: () => false });
  const credits = harness();
  const reset = harness();
  for (const h of [off, credits, reset]) { h.start('s1'); h.useTool('s1'); }
  off.report(0.99);
  credits.report(0.99, { creditsCoverOverage: true });
  reset.report(0.99, { fiveHourResetsAt: 0 });
  for (const h of [off, credits, reset]) {
    await h.advance(5_000);
    assert.deepEqual([h.steered, h.stopped], [[], []]);
    h.settle('s1');
    assert.deepEqual(h.scheduled, []);
  }
});

test('with the weekly limit used up too, the pause is not continued', () => {
  const h = harness();
  h.start('s1');
  h.useTool('s1');
  h.report(0.95, { weeklyUsed: 0.99 });
  h.settle('s1');
  assert.deepEqual(h.scheduled, []);
});

test('a refused request to stop is made again', async () => {
  let accept = false;
  const asked: string[] = [];
  const h = harness({ steer: async (sessionId) => { asked.push(sessionId); return accept; } });
  h.start('s1');
  h.useTool('s1');
  h.report(0.95);
  await h.advance(0);
  accept = true;
  await h.advance(5_000);
  await h.advance(5_000);
  assert.equal(asked.length, 2);
});

test('an interrupt that fails is tried again', async () => {
  let attempts = 0;
  const h = harness({ stop: async () => { attempts += 1; return attempts > 1; } });
  h.start('s1');
  h.report(0.9);
  h.report(0.98);
  await h.advance(0);
  await h.advance(5_000);
  assert.equal(attempts, 2);
});

test('close drops every timer', () => {
  const h = harness();
  h.start('s1');
  h.useTool('s1');
  h.report(0.95);
  h.settle('s1');
  h.service.close();
  assert.equal(h.timers.size, 0);
});

test('the reply lines are recognised', () => {
  assert.equal(saysNothingIsLeft('Готово.\n\n**Вся работа закончена.**'), true);
  assert.equal(saysNothingIsLeft('Вся работа закончена.'), true);
  assert.equal(saysNothingIsLeft('All work is finished. But B is left.'), false);
  assert.equal(saysNothingIsLeft('B is left, so I leave out "All work is finished."'), false);
  assert.equal(isFiveHourLimitRow("You've hit your 5-hour limit · resets 3:20pm (Europe/Berlin)"), true);
  assert.equal(isFiveHourLimitRow("You've hit your weekly limit · resets Monday"), false);
  assert.equal(isFiveHourLimitRow("The log said: You've hit your 5-hour limit"), false);
});

test('a reply that only words a limit like Claude Code does is not a refusal', () => {
  const h = harness();
  h.start('s1');
  h.report(0.20);
  h.say('s1', "You've hit your 5-hour limit. Try again later.", 'claude-opus-5');
  h.settle('s1');
  assert.deepEqual(h.scheduled, []);
});

test('a report about the next window does not move a pause already asked for', async () => {
  const h = harness();
  h.start('s1');
  h.useTool('s1');
  h.report(0.96, { fiveHourResetsAt: MINUTE });
  assert.equal(h.steered.length, 1);
  await h.advance(MINUTE + 1000);
  h.report(0.01, { fiveHourResetsAt: 301 * MINUTE });
  h.say('s1', 'A is done, B is left.');
  h.settle('s1');
  assert.equal(h.scheduled.length, 1);
  assert.ok(h.scheduled[0].at <= 2 * MINUTE, 'unexpected delay until minute ' + h.scheduled[0].at / MINUTE);
});

test('a turn that works on into the next window is asked, and stopped, again there', async () => {
  const h = harness();
  h.start('s1');
  h.useTool('s1');
  h.report(0.99, { fiveHourResetsAt: MINUTE });
  assert.equal(h.steered.length, 1);
  assert.deepEqual(h.stopped, [], 'it started with that window all but used up');

  await h.advance(2 * MINUTE);
  h.report(0.95, { fiveHourResetsAt: 301 * MINUTE });
  assert.equal(h.steered.length, 2);
  h.report(0.98, { fiveHourResetsAt: 301 * MINUTE });
  await h.advance(0);
  assert.deepEqual(h.stopped, ['s1']);
  assert.equal(h.scheduled[0].at, 302 * MINUTE);
});
