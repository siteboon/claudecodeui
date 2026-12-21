import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createIdleCompactionService,
  decideIdleCompaction,
  readClaudeSettingsForSession,
} from '@/modules/idle-compaction/services/idle-compaction.service.js';

const MINUTE = 60 * 1000;

const base: Parameters<typeof decideIdleCompaction>[0] = {
  provider: 'claude',
  enabledByUser: true,
  pastPlanLimit: false,
  claudeSettings: {},
  env: {},
  contextTokens: 250_000,
  observedCacheTtl: null,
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
    ['an account past its plan limit', { pastPlanLimit: true }],
    ['a five-minute cache written by the last request', { observedCacheTtl: '5m' }],
    ['a forced five-minute cache in settings env over the host env', { claudeSettings: { env: { FORCE_PROMPT_CACHING_5M: '1' } }, env: { FORCE_PROMPT_CACHING_5M: '0' } }],
    ['a timer that fired late', { idleMs: 59.5 * MINUTE }],
    ['an unknown cache age', { idleMs: null }],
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

test('a settings env value wins over the host env, as it does for the CLI', () => {
  const small = { ...base, contextTokens: 150_000 };
  assert.equal(decideIdleCompaction({
    ...small, claudeSettings: { env: { CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: '100000' } }, env: { CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: '300000' },
  }).compact, true);
});

test('an explicit one-hour cache overrides a five-minute setting', () => {
  assert.equal(decideIdleCompaction({
    ...base, claudeSettings: { promptCacheTtl: '5m' }, env: { CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' },
  }).compact, true);
});

/** A service with a hand-driven clock and timers. */
function harness(overrides: Partial<Parameters<typeof createIdleCompactionService>[0]> = {}) {
  let now = 0;
  let lastRequestAt = 0;
  const timers = new Map<number, { run: () => void; at: number }>();
  let nextId = 1;
  const compactions: Array<[string, number]> = [];
  const logs: string[] = [];
  const service = createIdleCompactionService({
    now: () => now,
    setTimer: (run, delayMs) => { const id = nextId++; timers.set(id, { run, at: now + delayMs }); return id; },
    clearTimer: (timer) => { timers.delete(timer as number); },
    getSession: () => ({ provider: 'claude', projectPath: '/tmp/project' }),
    getUserId: () => 1,
    isEnabledByUser: () => true,
    isPastPlanLimit: () => false,
    readClaudeSettings: () => ({}),
    env: {},
    // By default the transcript's last request is the latest settled turn.
    getContextUsage: async () => ({ tokens: 300_000, promptCacheTtl: null, lastRequestAt }),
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
  const settle = service.handleRunSettled;
  service.handleRunSettled = (sessionId: string) => { lastRequestAt = now; settle(sessionId); };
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
  const { service, compactions, logs, advance } = harness({ getContextUsage: async () => ({ tokens: 50_000, promptCacheTtl: null, lastRequestAt: 0 }) });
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

/** A token lookup the test answers by hand, to act while a fired timer waits on it. */
const deferredTokens = () => {
  let answer: (tokens: number) => void = () => {};
  // The last request is the settle at time 0, so only the step under test
  // can stop the compaction.
  const lookup = () => new Promise<{ tokens: number | null; promptCacheTtl: null; lastRequestAt: number }>((resolve) => {
    answer = (tokens) => resolve({ tokens, promptCacheTtl: null, lastRequestAt: 0 });
  });
  return { lookup, answer: (tokens: number) => answer(tokens) };
};
const flush = () => new Promise((resolve) => { setImmediate(resolve); });

test('a fired timer whose lookup answers undisturbed compacts', async () => {
  const tokens = deferredTokens();
  const { service, compactions, advance } = harness({ getContextUsage: tokens.lookup });
  service.handleRunSettled('s1');
  await advance(54 * MINUTE);

  tokens.answer(300_000);
  await flush();
  assert.deepEqual(compactions, [['s1', 1]]);
});

test('turning the switch off while the token lookup runs stops the compaction', async () => {
  const tokens = deferredTokens();
  let enabled = true;
  const { service, compactions, advance } = harness({ getContextUsage: tokens.lookup, isEnabledByUser: () => enabled });
  service.handleRunSettled('s1');
  await advance(54 * MINUTE);

  enabled = false;
  tokens.answer(300_000);
  await flush();
  assert.deepEqual(compactions, []);
});

test('a turn that settles while a fired timer waits on the lookup wins', async () => {
  const tokens = deferredTokens();
  const { service, compactions, timers, advance } = harness({ getContextUsage: tokens.lookup });
  service.handleRunSettled('s1');
  await advance(54 * MINUTE);

  service.handleRunSettled('s1'); // the user came back
  tokens.answer(300_000);
  await flush();
  assert.deepEqual(compactions, [], 'the stale callback does not compact right after the new turn');
  assert.equal(timers.size, 1, 'the new turn has its own timer');
});

test('closing stops a fired timer that is still waiting on the lookup', async () => {
  const tokens = deferredTokens();
  const { service, compactions, advance } = harness({ getContextUsage: tokens.lookup });
  service.handleRunSettled('s1');
  await advance(54 * MINUTE);

  service.close();
  tokens.answer(300_000);
  await flush();
  assert.deepEqual(compactions, []);
});

test('the decision gets the session\'s project and the plan-limit state', async () => {
  const seen: Array<string | null> = [];
  const { service, compactions, advance } = harness({
    readClaudeSettings: (projectPath) => { seen.push(projectPath); return {}; },
    isPastPlanLimit: () => true,
  });
  service.handleRunSettled('s1');
  await advance(54 * MINUTE);
  assert.deepEqual(seen, ['/tmp/project']);
  assert.deepEqual(compactions, []);
});

test('project and local settings override the user\'s, env blocks merge', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'idle-compaction-settings-'));
  try {
    const userFile = path.join(root, 'user-settings.json');
    const project = path.join(root, 'project');
    await mkdir(path.join(project, '.claude'), { recursive: true });
    await writeFile(userFile, JSON.stringify({ idleCompaction: true, env: { CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: '100000', A: 'user' } }));
    await writeFile(path.join(project, '.claude', 'settings.json'), JSON.stringify({ promptCacheTtl: '1h', env: { A: 'project' } }));
    await writeFile(path.join(project, '.claude', 'settings.local.json'), JSON.stringify({ idleCompaction: false }));

    const merged = readClaudeSettingsForSession(project, userFile);
    assert.equal(merged.idleCompaction, false, 'the local opt-out wins');
    assert.equal(merged.promptCacheTtl, '1h');
    assert.deepEqual(merged.env, { CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: '100000', A: 'project' });
    assert.equal(decideIdleCompaction({ ...base, claudeSettings: merged }).compact, false);

    assert.equal(readClaudeSettingsForSession(null, userFile).idleCompaction, true, 'no project: the user file alone');
    assert.deepEqual(readClaudeSettingsForSession(path.join(root, 'missing'), path.join(root, 'none.json')), { env: {} });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the cache the last request wrote reaches the decision', async () => {
  const { service, compactions, logs, advance } = harness({
    getContextUsage: async () => ({ tokens: 300_000, promptCacheTtl: '5m' }),
  });
  service.handleRunSettled('s1');
  await advance(54 * MINUTE);
  assert.deepEqual(compactions, []);
  assert.match(logs.join('\n'), /five-minute/);
});

test('a failing database read in a fired timer is logged, not left unhandled', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const { service, compactions, logs, advance } = harness({
      getUserId: () => { throw new Error('database is locked'); },
    });
    service.handleRunSettled('s1');
    await advance(54 * MINUTE);
    await flush();
    assert.deepEqual(compactions, []);
    assert.deepEqual(unhandled, []);
    assert.match(logs.join('\n'), /database is locked/);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('a turn that settled without a request does not make an old cache look fresh', async () => {
  // The last real request was 30 minutes before this settle (a later turn
  // failed before reaching Claude), so 54 minutes on, the cache is 84 old.
  const { service, compactions, logs, advance } = harness({
    getContextUsage: async () => ({ tokens: 300_000, promptCacheTtl: '1h', lastRequestAt: -30 * MINUTE }),
  });
  service.handleRunSettled('s1');
  await advance(54 * MINUTE);
  assert.deepEqual(compactions, []);
  assert.match(logs.join('\n'), /already expired/);
});

test('a session whose last request time is unknown is not compacted', async () => {
  const { service, compactions, logs, advance } = harness({
    getContextUsage: async () => ({ tokens: 300_000, promptCacheTtl: '1h' }),
  });
  service.handleRunSettled('s1');
  await advance(54 * MINUTE);
  assert.deepEqual(compactions, []);
  assert.match(logs.join('\n'), /age is unknown/);
});

test('skip expensive usage reads for other providers and disabled compaction', async () => {
  const reads: string[] = [];
  for (const provider of ['codex', 'claude']) {
    const { service, advance } = harness({
      getSession: () => ({ provider, projectPath: null }),
      isEnabledByUser: () => provider === 'codex',
      getContextUsage: async (id) => {
        reads.push(id);
        return { tokens: null, promptCacheTtl: null };
      },
    });
    service.handleRunSettled(provider);
    await advance(54 * MINUTE);
    service.close();
  }
  assert.deepEqual(reads, []);
});

test('a model picked after the last turn is not used to compact that turn\'s cache', async () => {
  let model = 'claude-opus-4';
  const { service, compactions, logs, advance } = harness({
    getSession: () => ({ provider: 'claude', projectPath: null, model }),
  });
  service.handleRunSettled('s1');
  // The user picks another model in the composer but sends nothing.
  model = 'claude-sonnet-4';
  await advance(54 * MINUTE);

  assert.deepEqual(compactions, []);
  assert.match(logs.join('\n'), /model was changed/);
});

test('the same model, however it is written, still compacts', async () => {
  let model = 'Opus';
  const { service, compactions, advance } = harness({
    getSession: () => ({ provider: 'claude', projectPath: null, model }),
  });
  service.handleRunSettled('s1');
  model = ' opus ';
  await advance(54 * MINUTE);

  assert.deepEqual(compactions, [['s1', 1]]);
});

test('a busy session is skipped before its transcript is read', async () => {
  const reads: string[] = [];
  const { service, advance } = harness({
    isBusy: () => true,
    getContextUsage: async (id) => { reads.push(id); return { tokens: 300_000, promptCacheTtl: null, lastRequestAt: 0 }; },
  });
  service.handleRunSettled('s1');
  await advance(54 * MINUTE);

  assert.deepEqual(reads, []);
});
