import assert from 'node:assert/strict';
import test from 'node:test';

import { createIdleCompactionService, decideIdleCompaction } from '@/modules/idle-compaction/services/idle-compaction.service.js';

const MINUTE = 60 * 1000;

const base: Parameters<typeof decideIdleCompaction>[0] = {
  provider: 'claude',
  enabledByUser: true,
  claudeSettings: {},
  env: {},
  contextTokens: 250_000,
  busy: false,
  idleMs: 54 * MINUTE,
};

test('a large idle Claude chat is compacted', () => {
  assert.deepEqual(decideIdleCompaction(base), { compact: true });
});

test('each switch and condition can stop it', () => {
  const cases: Array<[string, Partial<typeof base>]> = [
    ['another provider', { provider: 'codex' }],
    ['turned off in Quick Settings', { enabledByUser: false }],
    ['turned off for Claude Code', { claudeSettings: { idleCompaction: false } }],
    ['a five-minute cache (setting)', { claudeSettings: { promptCacheTtl: '5m' } }],
    ['a five-minute cache (env)', { env: { CLAUDE_CODE_PROMPT_CACHE_TTL: '5m' } }],
    ['a forced five-minute cache', { env: { FORCE_PROMPT_CACHING_5M: '1' } }],
    ['a timer that fired late', { idleMs: 59.5 * MINUTE }],
    ['a busy session', { busy: true }],
    ['a small context', { contextTokens: 120_000 }],
    ['an unknown context size', { contextTokens: null }],
  ];
  for (const [label, change] of cases) {
    assert.equal(decideIdleCompaction({ ...base, ...change }).compact, false, label);
  }
});

test('the minimum context follows CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS, from the env or settings.json', () => {
  const small = { ...base, contextTokens: 150_000 };
  assert.equal(decideIdleCompaction({ ...small, env: { CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: '100000' } }).compact, true);
  assert.equal(decideIdleCompaction({ ...small, claudeSettings: { env: { CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: '100000' } } }).compact, true);
});

test('an explicit one-hour cache overrides a five-minute setting', () => {
  assert.equal(decideIdleCompaction({
    ...base, claudeSettings: { promptCacheTtl: '5m' }, env: { CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' },
  }).compact, true);
});

/** A service with a hand-driven clock and timers. */
function harness(overrides: Partial<Parameters<typeof createIdleCompactionService>[0]> = {}) {
  let now = 0;
  const timers = new Map<number, { run: () => void; at: number }>();
  let nextId = 1;
  const compactions: Array<[string, number]> = [];
  const logs: string[] = [];
  const service = createIdleCompactionService({
    now: () => now,
    setTimer: (run, delayMs) => { const id = nextId++; timers.set(id, { run, at: now + delayMs }); return id; },
    clearTimer: (timer) => { timers.delete(timer as number); },
    getSessionProvider: () => 'claude',
    getUserId: () => 1,
    isEnabledByUser: () => true,
    readClaudeSettings: () => ({}),
    env: {},
    getContextTokens: async () => 300_000,
    isBusy: () => false,
    runCompaction: async (sessionId, userId) => { compactions.push([sessionId, userId]); },
    log: (message) => { logs.push(message); },
    ...overrides,
  });
  const advance = async (ms: number) => {
    now += ms;
    for (const [id, timer] of [...timers]) {
      if (timer.at <= now) { timers.delete(id); timer.run(); }
    }
    await new Promise((resolve) => { setImmediate(resolve); });
  };
  return { service, timers, compactions, logs, advance };
}

test('a settled run arms a 54-minute timer that compacts the session', async () => {
  const { service, timers, compactions, advance } = harness();
  service.handleRunSettled('s1');
  assert.equal(timers.size, 1);

  await advance(53 * MINUTE);
  assert.deepEqual(compactions, []);
  await advance(1 * MINUTE);
  assert.deepEqual(compactions, [['s1', 1]]);
});

test('a new turn re-arms the timer instead of adding one', async () => {
  const { service, timers, compactions, advance } = harness();
  service.handleRunSettled('s1');
  await advance(30 * MINUTE);
  service.handleRunSettled('s1');
  assert.equal(timers.size, 1);

  await advance(30 * MINUTE);
  assert.deepEqual(compactions, [], 'only 30 minutes since the last turn');
  await advance(24 * MINUTE);
  assert.deepEqual(compactions, [['s1', 1]]);
});

test('the compaction turn itself does not arm another timer; the next real turn does', async () => {
  const { service, timers, compactions, advance } = harness();
  service.handleRunSettled('s1');
  await advance(54 * MINUTE);
  assert.equal(compactions.length, 1);

  service.handleRunSettled('s1'); // the /compact turn settles
  assert.equal(timers.size, 0);

  service.handleRunSettled('s1'); // the user's next turn
  assert.equal(timers.size, 1);
});

test('a skipped session is not compacted and says why', async () => {
  const { service, compactions, logs, advance } = harness({ getContextTokens: async () => 50_000 });
  service.handleRunSettled('s1');
  await advance(54 * MINUTE);
  assert.deepEqual(compactions, []);
  assert.match(logs.join('\n'), /skipped, context below 200000 tokens/);
});

test('a compaction that fails to start leaves the next turn free to arm a timer', async () => {
  const { service, timers, advance } = harness({ runCompaction: async () => { throw new Error('session gone'); } });
  service.handleRunSettled('s1');
  await advance(54 * MINUTE);
  service.handleRunSettled('s1');
  assert.equal(timers.size, 1);
});

test('close drops every pending timer', () => {
  const { service, timers } = harness();
  service.handleRunSettled('s1');
  service.handleRunSettled('s2');
  service.close();
  assert.equal(timers.size, 0);
});
