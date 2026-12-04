import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { claudeRateLimits } from '@/modules/providers/list/claude/claude-rate-limits.js';
import { ClaudeUsageUnsupportedError, findUsageMethod, readClaudeUsageViaSdk } from '@/modules/providers/list/claude/claude-usage.provider.js';
import {
  createProviderUsageService,
  parseClaudeUsageResponse,
  parseCodexRateLimits,
} from '@/modules/providers/services/provider-usage.service.js';

const NOW = Date.parse('2026-12-03T12:00:00.000Z');

const claudeLine = (overrides: { id: string; requestId?: string; timestamp: string; model?: string; output?: number; sessionId?: string }) => JSON.stringify({
  type: 'assistant',
  timestamp: overrides.timestamp,
  sessionId: overrides.sessionId ?? 's1',
  requestId: overrides.requestId ?? `req-${overrides.id}`,
  message: {
    id: overrides.id,
    model: overrides.model ?? 'claude-opus-5-5',
    usage: {
      input_tokens: 10,
      output_tokens: overrides.output ?? 100,
      cache_read_input_tokens: 1000,
      cache_creation_input_tokens: 50,
    },
  },
});

async function withHome(run: (home: string) => Promise<void>) {
  const home = await mkdtemp(path.join(tmpdir(), 'provider-usage-'));
  try {
    await run(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test('parseClaudeUsageResponse maps the known windows, per-model buckets and extra usage, ignoring unknown fields', () => {
  const parsed = parseClaudeUsageResponse({
    five_hour: { utilization: 23, utilization_precise: 22.6, resets_at: '2026-12-03T11:09:59.640433+00:00' },
    seven_day: { utilization: 28, resets_at: '2026-12-07T19:59:59.640461+00:00' },
    seven_day_opus: null,
    some_codename: { utilization: 99 },
    model_scoped: [{ display_name: 'Fable', utilization: 40, resets_at: '2026-12-07T19:59:59Z' }, { utilization: 5 }],
    extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1234, utilization: 24.68, currency: 'USD', decimal_places: 2 },
  });

  assert.deepEqual(parsed.windows, [
    { id: 'session', percent: 22.6, resetsAt: '2026-12-03T11:09:59.640Z', windowMinutes: 300 },
    { id: 'weekly', percent: 28, resetsAt: '2026-12-07T19:59:59.640Z', windowMinutes: 10_080 },
    { id: 'model:Fable', label: 'Fable', percent: 40, resetsAt: '2026-12-07T19:59:59.000Z', windowMinutes: 10_080 },
  ]);
  assert.deepEqual(parsed.extra, { enabled: true, used: 12.34, limit: 50, currency: 'USD', percent: 24.68 });
});

test('parseCodexRateLimits reads primary/secondary windows with unix-second resets', () => {
  const parsed = parseCodexRateLimits({
    primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1796300000 },
    secondary: { usedPercent: 120, windowDurationMins: 10080, resetsAt: null },
    planType: 'plus',
  });
  assert.equal(parsed.plan, 'plus');
  assert.deepEqual(parsed.windows, [
    { id: 'primary', percent: 42, resetsAt: new Date(1796300000 * 1000).toISOString(), windowMinutes: 300 },
    { id: 'secondary', percent: 100, resetsAt: null, windowMinutes: 10080 },
  ]);
});

test('Claude usage reads limits through the SDK and counts each request once across files', async () => {
  await withHome(async (home) => {
    await mkdir(path.join(home, '.claude', 'projects', 'p1', 's2', 'subagents'), { recursive: true });
    // A streamed reply repeats its usage on every line of the same message.
    await writeFile(path.join(home, '.claude', 'projects', 'p1', 's1.jsonl'), [
      claudeLine({ id: 'm1', timestamp: '2026-12-03T08:00:00.000Z' }),
      claudeLine({ id: 'm1', timestamp: '2026-12-03T08:00:00.000Z' }),
      claudeLine({ id: 'm2', timestamp: '2026-12-02T08:00:00.000Z', model: 'claude-haiku-5-5', output: 5 }),
      claudeLine({ id: 'old', timestamp: '2026-11-01T08:00:00.000Z' }),
      JSON.stringify({ type: 'user', message: { content: 'hi' } }),
      'not json',
    ].join('\n'));
    // A resumed session copies m1 into its own transcript.
    await writeFile(path.join(home, '.claude', 'projects', 'p1', 's2', 'subagents', 'a.jsonl'), [
      claudeLine({ id: 'm1', timestamp: '2026-12-03T08:00:00.000Z' }),
      claudeLine({ id: 'm3', timestamp: '2026-12-03T09:00:00.000Z', sessionId: 's2' }),
    ].join('\n'));

    let reads = 0;
    const service = createProviderUsageService({
      getHomeDirectory: () => home,
      now: () => NOW,
      getAuthStatus: async () => ({ method: 'credentials_file', email: 'Authenticated', accountId: 'account-a' }),
      readClaudeUsage: async () => {
        reads += 1;
        return {
          subscription_type: 'max',
          rate_limits_available: true,
          rate_limits: { five_hour: { utilization: 10, resets_at: '2026-12-03T14:00:00Z' } },
        };
      },
    });

    const usage = await service.getUsage('claude', { days: 7, tzOffsetMinutes: 0 });
    assert.equal(usage.plan, 'Max');
    assert.equal(usage.limits?.status, 'ok');
    assert.deepEqual(usage.limits?.windows.map((window) => [window.id, window.percent]), [['session', 10]]);
    assert.equal(reads, 1);

    assert.equal(usage.stats?.totals.requests, 3);
    assert.equal(usage.stats?.totals.sessions, 2);
    assert.equal(usage.stats?.daily.length, 7);
    assert.deepEqual(usage.stats?.daily.slice(-2).map((day) => [day.date, day.requests]), [['2026-12-02', 1], ['2026-12-03', 2]]);
    assert.deepEqual(usage.stats?.models.map((model) => [model.model, model.requests]), [['claude-opus-5-5', 2], ['claude-haiku-5-5', 1]]);

    // Limits are cached; a second read does not call the provider again.
    await service.getUsage('claude', { days: 7 });
    assert.equal(reads, 1);
  });
});

test('cached limits are read again when another account signs in', async () => {
  await withHome(async (home) => {
    // `claude /login` sessions report the `Authenticated` placeholder as their email; the account id tells them apart.
    let accountId = 'account-a';
    let reads = 0;
    const service = createProviderUsageService({
      getHomeDirectory: () => home,
      now: () => NOW,
      getAuthStatus: async () => ({ method: 'credentials_file', email: 'Authenticated', accountId }),
      readClaudeUsage: async () => {
        reads += 1;
        return {
          subscription_type: accountId === 'account-a' ? 'pro' : 'max',
          rate_limits_available: true,
          rate_limits: { five_hour: { utilization: reads * 10, resets_at: '2026-12-03T14:00:00Z' } },
        };
      },
    });

    assert.equal((await service.getUsage('claude', { days: 1 })).plan, 'Pro');
    await service.getUsage('claude', { days: 1 });
    assert.equal(reads, 1);

    // Within the cache window, and even within the forced-refresh guard.
    accountId = 'account-b';
    const switched = await service.getUsage('claude', { days: 1 });
    assert.equal(reads, 2);
    assert.equal(switched.plan, 'Max');
    assert.deepEqual(switched.limits?.windows.map((window) => window.percent), [20]);
  });
});

test('cached limits are also scoped by email where no account id is reported', async () => {
  await withHome(async (home) => {
    let email = 'a@example.com';
    let reads = 0;
    const service = createProviderUsageService({
      getHomeDirectory: () => home,
      now: () => NOW,
      getAuthStatus: async () => ({ method: 'chatgpt', email }),
      readCodexRateLimits: async () => {
        reads += 1;
        return { account: null, rateLimits: { primary: { usedPercent: reads * 10, windowDurationMins: 300 } }, rateLimitsError: null };
      },
    });

    await service.getUsage('codex', { days: 1 });
    await service.getUsage('codex', { days: 1 });
    assert.equal(reads, 1);
    email = 'b@example.com';
    await service.getUsage('codex', { days: 1 });
    assert.equal(reads, 2);
  });
});

test('a Claude login without an account id never gets limits read for an earlier request', async () => {
  await withHome(async (home) => {
    let reads = 0;
    let release: () => void = () => {};
    const service = createProviderUsageService({
      getHomeDirectory: () => home,
      now: () => NOW,
      getAuthStatus: async () => ({ method: 'credentials_file', email: 'Authenticated' }),
      readClaudeUsage: async () => {
        reads += 1;
        const read = reads;
        if (read === 1) await new Promise<void>((resolve) => { release = resolve; });
        return {
          subscription_type: 'pro',
          rate_limits_available: true,
          rate_limits: { five_hour: { utilization: read * 10, resets_at: '2026-12-03T14:00:00Z' } },
        };
      },
    });

    // Neither the read in flight nor its result is shared: the second login may be another account.
    const first = service.getUsage('claude', { days: 1 });
    await new Promise((resolve) => setImmediate(resolve));
    const second = await service.getUsage('claude', { days: 1 });
    assert.deepEqual(second.limits?.windows.map((window) => window.percent), [20]);
    release();
    assert.deepEqual((await first).limits?.windows.map((window) => window.percent), [10]);
    await service.getUsage('claude', { days: 1 });
    assert.equal(reads, 3);
  });
});

test('a Claude OAuth token login without an account id is read again on every request', async () => {
  await withHome(async (home) => {
    // The token can be swapped for another account's in settings.json; its label stays the same.
    let reads = 0;
    const service = createProviderUsageService({
      getHomeDirectory: () => home,
      now: () => NOW,
      getAuthStatus: async () => ({ method: 'environment', email: 'OAuth Token (long-lived)' }),
      readClaudeUsage: async () => {
        reads += 1;
        return { subscription_type: 'pro', rate_limits_available: true, rate_limits: { five_hour: { utilization: reads * 10, resets_at: '2026-12-03T14:00:00Z' } } };
      },
    });

    await service.getUsage('claude', { days: 1 });
    const second = await service.getUsage('claude', { days: 1 });
    assert.equal(reads, 2);
    assert.deepEqual(second.limits?.windows.map((window) => window.percent), [20]);
  });
});

test('a failed limits read is not cached', async () => {
  await withHome(async (home) => {
    let reads = 0;
    const service = createProviderUsageService({
      getHomeDirectory: () => home,
      now: () => NOW,
      getAuthStatus: async () => ({ method: 'credentials_file', email: 'Authenticated', accountId: 'account-a' }),
      readClaudeUsage: async () => {
        reads += 1;
        if (reads === 1) throw new Error('spawn failed');
        return { subscription_type: 'pro', rate_limits_available: true, rate_limits: { five_hour: { utilization: 10, resets_at: '2026-12-03T14:00:00Z' } } };
      },
    });

    assert.equal((await service.getUsage('claude', { days: 1 })).limits?.status, 'error');
    // Not a forced refresh, and still inside the refresh guard.
    assert.equal((await service.getUsage('claude', { days: 1 })).limits?.status, 'ok');
    await service.getUsage('claude', { days: 1 });
    assert.equal(reads, 2);
  });
});

test('a failed forced refresh drops the cached limits it was meant to replace', async () => {
  await withHome(async (home) => {
    let now = NOW;
    let reads = 0;
    const service = createProviderUsageService({
      getHomeDirectory: () => home,
      now: () => now,
      getAuthStatus: async () => ({ method: 'credentials_file', email: 'Authenticated', accountId: 'account-a' }),
      readClaudeUsage: async () => {
        reads += 1;
        if (reads === 2) throw new Error('spawn failed');
        return { subscription_type: 'pro', rate_limits_available: true, rate_limits: { five_hour: { utilization: 10, resets_at: '2026-12-03T14:00:00Z' } } };
      },
    });

    assert.equal((await service.getUsage('claude', { days: 1 })).limits?.status, 'ok');
    now = NOW + 11_000;
    assert.equal((await service.getUsage('claude', { days: 1, refresh: true })).limits?.status, 'error');
    now = NOW + 12_000;
    // An ordinary load reads again instead of returning the result from before the failure.
    assert.equal((await service.getUsage('claude', { days: 1 })).limits?.status, 'ok');
    assert.equal(reads, 3);
  });
});

test('switching to a shorter range keeps the parsed files a longer range still needs', async () => {
  await withHome(async (home) => {
    const dir = path.join(home, '.claude', 'projects', 'p1');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, 's1.jsonl');
    const fiveDaysAgo = new Date(NOW - 5 * 86_400_000);
    await writeFile(file, claudeLine({ id: 'm1', timestamp: fiveDaysAgo.toISOString(), output: 100 }));
    await utimes(file, fiveDaysAgo, fiveDaysAgo);

    const service = createProviderUsageService({
      getHomeDirectory: () => home,
      now: () => NOW,
      getAuthStatus: async () => ({ method: 'api_key', email: null }),
    });
    assert.equal((await service.getUsage('claude', { days: 7 })).stats?.totals.outputTokens, 100);
    assert.equal((await service.getUsage('claude', { days: 1 })).stats?.totals.outputTokens, 0);

    // Same size and mtime: a kept entry is reused rather than parsed again.
    await writeFile(file, claudeLine({ id: 'm1', timestamp: fiveDaysAgo.toISOString(), output: 200 }));
    await utimes(file, fiveDaysAgo, fiveDaysAgo);
    assert.equal((await service.getUsage('claude', { days: 7 })).stats?.totals.outputTokens, 100);
  });
});

test('Claude limits are unavailable for an API key or a login without plan limits, and missing SDK support is reported', async () => {
  await withHome(async (home) => {
    const neverRead = async () => {
      throw new Error('should not start Claude');
    };
    const apiKey = createProviderUsageService({ getHomeDirectory: () => home, now: () => NOW, getAuthStatus: async () => ({ method: 'api_key', email: null }), readClaudeUsage: neverRead });
    assert.deepEqual([(await apiKey.getUsage('claude')).limits?.status, (await apiKey.getUsage('claude')).limits?.message], ['unavailable', 'api_key']);

    const noPlan = createProviderUsageService({
      getHomeDirectory: () => home,
      now: () => NOW,
      getAuthStatus: async () => ({ method: 'environment', email: null }),
      readClaudeUsage: async () => ({ subscription_type: null, rate_limits_available: false, rate_limits: null }),
    });
    const noPlanUsage = await noPlan.getUsage('claude');
    assert.equal(noPlanUsage.limits?.status, 'unavailable');
    assert.equal(noPlanUsage.limits?.message, 'no_subscription');

    const oldSdk = createProviderUsageService({
      getHomeDirectory: () => home,
      now: () => NOW,
      getAuthStatus: async () => ({ method: 'credentials_file', email: 'Authenticated', accountId: 'account-a' }),
      readClaudeUsage: async () => {
        throw new ClaudeUsageUnsupportedError('no method');
      },
    });
    assert.equal((await oldSdk.getUsage('claude')).limits?.message, 'sdk_unsupported');
  });
});

test('windows seen in chat rate_limit_events are laid over the cached Claude limits', async () => {
  await withHome(async (home) => {
    claudeRateLimits.clear();
    let now = NOW;
    let reads = 0;
    const service = createProviderUsageService({
      getHomeDirectory: () => home,
      now: () => now,
      getAuthStatus: async () => ({ method: 'credentials_file', email: 'Authenticated', accountId: 'account-a' }),
      readClaudeUsage: async () => {
        reads += 1;
        return {
          subscription_type: 'pro',
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: 10, resets_at: '2026-12-03T14:00:00Z' },
            seven_day: { utilization: 20, resets_at: '2026-12-07T20:00:00Z' },
          },
        };
      },
    });
    await service.getUsage('claude', { days: 1 });

    // Older CLIs send only the limiting window; newer ones every window. Utilization is a fraction.
    claudeRateLimits.recordEvent({ rateLimitType: 'five_hour', utilization: 0.42, resetsAt: 1796306400 }, NOW + 1000);
    claudeRateLimits.recordEvent({ unifiedWindows: { seven_day: { utilization: 0.25, resetsAt: 1796673600 }, overage: { utilization: 1 } } }, NOW + 2000);
    now = NOW + 60_000;

    const usage = await service.getUsage('claude', { days: 1 });
    assert.equal(reads, 1);
    assert.deepEqual(usage.limits?.windows.map((window) => [window.id, window.percent, window.resetsAt]), [
      ['session', 42, new Date(1796306400 * 1000).toISOString()],
      ['weekly', 25, new Date(1796673600 * 1000).toISOString()],
    ]);
    assert.equal(usage.limits?.fetchedAt, new Date(NOW + 2000).toISOString());
    claudeRateLimits.clear();
  });
});

test('a window seen in chat while the limits are being read is laid over the read', async () => {
  await withHome(async (home) => {
    claudeRateLimits.clear();
    let now = NOW;
    let release: () => void = () => {};
    const service = createProviderUsageService({
      getHomeDirectory: () => home,
      now: () => now,
      getAuthStatus: async () => ({ method: 'credentials_file', email: 'Authenticated', accountId: 'account-a' }),
      readClaudeUsage: async () => {
        await new Promise<void>((resolve) => { release = resolve; });
        return { subscription_type: 'pro', rate_limits_available: true, rate_limits: { five_hour: { utilization: 10, resets_at: '2026-12-03T14:00:00Z' } } };
      },
    });

    const pending = service.getUsage('claude', { days: 1 });
    await new Promise((resolve) => setImmediate(resolve));
    // The SDK answer was taken before this chat turn reported 40%.
    claudeRateLimits.recordEvent({ rateLimitType: 'five_hour', utilization: 0.4, resetsAt: 1796306400 }, NOW + 1000);
    now = NOW + 2000;
    release();

    assert.deepEqual((await pending).limits?.windows.map((window) => window.percent), [40]);
    now = NOW + 60_000;
    assert.deepEqual((await service.getUsage('claude', { days: 1 })).limits?.windows.map((window) => window.percent), [40]);
    claudeRateLimits.clear();
  });
});

test('a window seen in chat in the same millisecond a read starts is laid over the read', async () => {
  await withHome(async (home) => {
    claudeRateLimits.clear();
    let now = NOW;
    let release: () => void = () => {};
    const service = createProviderUsageService({
      getHomeDirectory: () => home,
      now: () => now,
      getAuthStatus: async () => ({ method: 'credentials_file', email: 'Authenticated', accountId: 'account-a' }),
      readClaudeUsage: async () => {
        await new Promise<void>((resolve) => { release = resolve; });
        return { subscription_type: 'pro', rate_limits_available: true, rate_limits: { five_hour: { utilization: 10, resets_at: '2026-12-03T14:00:00Z' } } };
      },
    });

    const pending = service.getUsage('claude', { days: 1 });
    await new Promise((resolve) => setImmediate(resolve));
    claudeRateLimits.recordEvent({ rateLimitType: 'five_hour', utilization: 0.4, resetsAt: 1796306400 }, NOW);
    release();

    assert.deepEqual((await pending).limits?.windows.map((window) => window.percent), [40]);
    now = NOW + 60_000;
    assert.deepEqual((await service.getUsage('claude', { days: 1 })).limits?.windows.map((window) => window.percent), [40]);
    claudeRateLimits.clear();
  });
});

test('a window first seen in chat is added to the cached Claude limits in display order', async () => {
  await withHome(async (home) => {
    claudeRateLimits.clear();
    let now = NOW;
    const service = createProviderUsageService({
      getHomeDirectory: () => home,
      now: () => now,
      getAuthStatus: async () => ({ method: 'credentials_file', email: 'Authenticated', accountId: 'account-a' }),
      readClaudeUsage: async () => ({
        subscription_type: 'max',
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 10, resets_at: '2026-12-03T14:00:00Z' },
          seven_day: { utilization: 20, resets_at: '2026-12-07T20:00:00Z' },
          seven_day_opus: null,
          model_scoped: [{ display_name: 'Fable', utilization: 5 }],
        },
      }),
    });
    await service.getUsage('claude', { days: 1 });

    claudeRateLimits.recordEvent({ unifiedWindows: { seven_day_opus: { utilization: 0.3, resetsAt: 1796673600 } } }, NOW + 1000);
    now = NOW + 60_000;

    const usage = await service.getUsage('claude', { days: 1 });
    assert.deepEqual(usage.limits?.windows.map((window) => [window.id, window.percent, window.windowMinutes]), [
      ['session', 10, 300],
      ['weekly', 20, 10_080],
      ['weekly_opus', 30, 10_080],
      ['model:Fable', 5, 10_080],
    ]);
    claudeRateLimits.clear();
  });
});

test('readClaudeUsageViaSdk passes on an OAuth token set only in settings.json', async () => {
  await withHome(async (home) => {
    const previous = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    try {
      await mkdir(path.join(home, '.claude'), { recursive: true });
      await writeFile(path.join(home, '.claude', 'settings.json'), JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'settings-token' } }));
      const seen: Array<Record<string, unknown>> = [];
      class FakeQuery {
        async getUsage() {
          return {};
        }
      }
      const createQuery = ({ options }: { options: Record<string, unknown> }) => {
        seen.push(options);
        return new FakeQuery() as unknown as Record<string, unknown>;
      };
      await readClaudeUsageViaSdk(createQuery, home);
      assert.equal((seen[0]?.env as NodeJS.ProcessEnv | undefined)?.CLAUDE_CODE_OAUTH_TOKEN, 'settings-token');
      assert.deepEqual(seen[0]?.settingSources, []);

      // The server's own env still wins, as it does for the CLI.
      process.env.CLAUDE_CODE_OAUTH_TOKEN = 'process-token';
      await readClaudeUsageViaSdk(createQuery, home);
      assert.equal((seen[1]?.env as NodeJS.ProcessEnv | undefined)?.CLAUDE_CODE_OAUTH_TOKEN, 'process-token');
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = previous;
    }
  });
});

test('readClaudeUsageViaSdk asks the query for usage without sending a prompt and closes it', async () => {
  const seen: Array<Record<string, unknown>> = [];
  let closed = false;
  let prompted = false;
  class FakeQuery {
    close() {
      closed = true;
    }
    async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(options: { skipBehaviors?: boolean }) {
      return { options };
    }
  }
  const result = await readClaudeUsageViaSdk(({ prompt, options }) => {
    seen.push(options);
    void (async () => {
      for await (const _ of prompt) prompted = true;
    })();
    return new FakeQuery() as unknown as Record<string, unknown>;
  });
  assert.deepEqual(result, { options: { skipBehaviors: true } });
  assert.equal(closed, true);
  assert.equal(prompted, false);
  assert.equal(seen[0]?.strictMcpConfig, true);
  assert.deepEqual(seen[0]?.settingSources, []);
  assert.equal(seen[0]?.persistSession, false);

  // A renamed method is still found; none at all is reported as unsupported.
  class Renamed {
    async getUsage() {
      return 1;
    }
  }
  assert.ok(findUsageMethod(new Renamed() as unknown as Record<string, unknown>));
  await assert.rejects(
    readClaudeUsageViaSdk(() => ({}) as Record<string, unknown>),
    ClaudeUsageUnsupportedError,
  );
});

test('Codex usage counts token_count events once and reports a non-ChatGPT login as unavailable', async () => {
  await withHome(async (home) => {
    const dir = path.join(home, '.codex', 'sessions', '2026', '12', '03');
    await mkdir(dir, { recursive: true });
    const tokenCount = (timestamp: string, total: number, input: number, cached: number, output: number) => JSON.stringify({
      timestamp,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { total_tokens: total },
          last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output },
        },
      },
    });
    const file = path.join(dir, 'rollout.jsonl');
    await writeFile(file, [
      JSON.stringify({ timestamp: '2026-12-03T08:00:00Z', type: 'session_meta', payload: { id: 'thread-1' } }),
      JSON.stringify({ timestamp: '2026-12-03T08:00:00Z', type: 'turn_context', payload: { model: 'gpt-5.6-sol' } }),
      tokenCount('2026-12-03T08:00:01Z', 1100, 1000, 800, 100),
      tokenCount('2026-12-03T08:00:02Z', 1100, 1000, 800, 100),
      tokenCount('2026-12-03T08:00:05Z', 2300, 1150, 1000, 50),
    ].join('\n'));
    await utimes(file, new Date(NOW), new Date(NOW));

    const service = createProviderUsageService({
      getHomeDirectory: () => home,
      now: () => NOW,
      readCodexRateLimits: async () => ({
        account: { account: null, requiresOpenaiAuth: false },
        rateLimits: null,
        rateLimitsError: 'chatgpt authentication required to read rate limits',
      }),
    });

    const usage = await service.getUsage('codex', { days: 1 });
    assert.equal(usage.limits?.status, 'unavailable');
    assert.equal(usage.limits?.message, 'no_chatgpt');
    assert.deepEqual(usage.stats?.totals, {
      inputTokens: 350,
      outputTokens: 150,
      cacheReadTokens: 1800,
      cacheCreationTokens: 0,
      requests: 2,
      sessions: 1,
    });
    assert.equal(usage.stats?.models[0]?.model, 'gpt-5.6-sol');
  });
});

test('Codex usage counts history copied into an old-style fork once, under the fork as owner', async () => {
  await withHome(async (home) => {
    const dir = path.join(home, '.codex', 'sessions', '2026', '12', '03');
    await mkdir(dir, { recursive: true });
    const line = (timestamp: string, type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp, type, payload });
    const tokenCount = (timestamp: string, total: number, input: number, output: number) => line(timestamp, 'event_msg', {
      type: 'token_count',
      info: {
        total_token_usage: { total_tokens: total },
        last_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output },
      },
    });
    const parent = path.join(dir, 'rollout-parent.jsonl');
    await writeFile(parent, [
      line('2026-12-03T08:00:00Z', 'session_meta', { id: 'thread-a' }),
      tokenCount('2026-12-03T08:00:01Z', 110, 100, 10),
    ].join('\n'));
    // The fork's own session_meta, then the parent's lines copied with new timestamps, then a new request.
    const fork = path.join(dir, 'rollout-fork.jsonl');
    await writeFile(fork, [
      line('2026-12-03T09:00:00Z', 'session_meta', { id: 'thread-b' }),
      line('2026-12-03T09:00:00Z', 'session_meta', { id: 'thread-a' }),
      tokenCount('2026-12-03T09:00:00Z', 110, 100, 10),
      tokenCount('2026-12-03T09:05:00Z', 330, 200, 20),
    ].join('\n'));
    for (const file of [parent, fork]) await utimes(file, new Date(NOW), new Date(NOW));

    const service = createProviderUsageService({
      getHomeDirectory: () => home,
      now: () => NOW,
      readCodexRateLimits: async () => ({ account: null, rateLimits: null, rateLimitsError: 'app-server exited' }),
    });
    const usage = await service.getUsage('codex', { days: 1 });
    assert.equal(usage.stats?.totals.requests, 2);
    assert.equal(usage.stats?.totals.inputTokens, 300);
    assert.equal(usage.stats?.totals.sessions, 2);
    // A failed account read is not taken for a missing ChatGPT login.
    assert.equal(usage.limits?.status, 'error');
    assert.equal(usage.limits?.message, 'app-server exited');
  });
});

test('providers without a usage source report unsupported', async () => {
  const service = createProviderUsageService();
  assert.deepEqual(await service.getUsage('cursor'), { provider: 'cursor', supported: false, plan: null, limits: null, stats: null });
});
