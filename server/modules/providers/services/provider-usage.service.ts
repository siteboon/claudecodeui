import { createReadStream, type Dirent } from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

import { claudeRateLimits } from '@/modules/providers/list/claude/claude-rate-limits.js';
import { ClaudeUsageUnsupportedError, readClaudeUsageViaSdk } from '@/modules/providers/list/claude/claude-usage.provider.js';
import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import { providerAuthService } from '@/modules/providers/services/provider-auth.service.js';
import type {
  LLMProvider,
  ProviderUsage,
  ProviderUsageExtra,
  ProviderUsageLimits,
  ProviderUsageStats,
  ProviderUsageTokens,
  ProviderUsageWindow,
} from '@/shared/types.js';
import { readObjectRecord, readOptionalString } from '@/shared/utils.js';

/**
 * Subscription usage for the settings account view: the plan, the provider's
 * own rate-limit windows (what `/usage` in Claude Code and `/status` in Codex
 * show) and token statistics counted from this host's transcripts.
 *
 * Limits are read through each provider's own CLI, never with credentials
 * this server reads itself: Claude through the Agent SDK's `/usage` control
 * request, Codex through `codex app-server`. Each read starts a CLI process,
 * so results are cached. Claude's cache is longer because the windows seen
 * in chat `rate_limit_event`s are laid over it as they arrive.
 * Statistics are read from the transcripts and cached per file by mtime and
 * size, so only files written since the last request are parsed again.
 */

const LIMITS_CACHE_MS: Record<'claude' | 'codex', number> = { claude: 5 * 60_000, codex: 60_000 };
/** A forced refresh still waits this long after the last read, so a button mashed in a loop cannot hammer the provider. */
const LIMITS_MIN_REFRESH_MS = 10_000;
export const USAGE_STATS_MAX_DAYS = 31;

/** Claude windows read from `/usage`, in display order. Unknown and code-named fields are ignored. */
const CLAUDE_WINDOWS: Array<{ field: string; id: string; windowMinutes: number }> = [
  { field: 'five_hour', id: 'session', windowMinutes: 300 },
  { field: 'seven_day', id: 'weekly', windowMinutes: 10_080 },
  { field: 'seven_day_opus', id: 'weekly_opus', windowMinutes: 10_080 },
  { field: 'seven_day_sonnet', id: 'weekly_sonnet', windowMinutes: 10_080 },
];

/** One model request found in a transcript, before it is bucketed by day. */
type UsageRecord = ProviderUsageTokens & {
  /** Identifies the request across files: resumed and forked transcripts copy earlier lines. */
  key: string;
  timestamp: number;
  model: string;
  sessionId: string;
};

type CachedFile = { mtimeMs: number; size: number; records: UsageRecord[] };

type ProviderUsageServiceDependencies = {
  getHomeDirectory: () => string;
  now: () => number;
  readClaudeUsage: () => Promise<unknown>;
  /**
   * The provider's login, as the auth status reports it. Its method and
   * account id (else email) also scope the limits cache to one account.
   */
  getAuthStatus: (provider: LLMProvider) => Promise<{ method: string | null; email: string | null; accountId?: string }>;
  readCodexRateLimits: () => Promise<{ account: unknown; rateLimits: unknown; rateLimitsError: string | null }>;
};

type GetUsageOptions = {
  days?: number;
  /** Minutes east of UTC that "a day" is counted in (the browser's zone). */
  tzOffsetMinutes?: number;
  refresh?: boolean;
};

const readNumber = (value: unknown): number | null => (
  typeof value === 'number' && Number.isFinite(value) ? value : null
);

const clampPercent = (value: number): number => Math.max(0, Math.min(100, value));

const emptyTokens = (): ProviderUsageTokens => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  requests: 0,
});

const addTokens = (target: ProviderUsageTokens, source: ProviderUsageTokens) => {
  target.inputTokens += source.inputTokens;
  target.outputTokens += source.outputTokens;
  target.cacheReadTokens += source.cacheReadTokens;
  target.cacheCreationTokens += source.cacheCreationTokens;
  target.requests += source.requests;
};

const toIso = (value: unknown): string | null => {
  if (typeof value === 'string' && value) {
    const time = Date.parse(value);
    return Number.isNaN(time) ? null : new Date(time).toISOString();
  }
  const seconds = readNumber(value);
  // Codex reports unix seconds.
  return seconds !== null ? new Date(seconds * 1000).toISOString() : null;
};

/** `YYYY-MM-DD` of `time` in a zone `offsetMinutes` east of UTC. */
const dayKey = (time: number, offsetMinutes: number): string => (
  new Date(time + offsetMinutes * 60_000).toISOString().slice(0, 10)
);

const humanizePlan = (plan: string | null): string | null => {
  if (!plan) return null;
  return plan
    .replace(/^claude_/, '')
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
};

// ---------------------------------------------------------------------------
// Parsing — exported for tests
// ---------------------------------------------------------------------------

/** Maps the `rate_limits` of Claude's `/usage` data to windows (including per-model weekly buckets) and extra usage. */
export function parseClaudeUsageResponse(body: unknown): Pick<ProviderUsageLimits, 'windows' | 'extra'> {
  const record = readObjectRecord(body) ?? {};
  const windows: ProviderUsageWindow[] = [];
  for (const { field, id, windowMinutes } of CLAUDE_WINDOWS) {
    const window = readObjectRecord(record[field]);
    const percent = readNumber(window?.utilization_precise) ?? readNumber(window?.utilization);
    if (!window || percent === null) continue;
    windows.push({ id, percent: clampPercent(percent), resetsAt: toIso(window.resets_at), windowMinutes });
  }
  if (Array.isArray(record.model_scoped)) {
    for (const entry of record.model_scoped) {
      const window = readObjectRecord(entry);
      const label = readOptionalString(window?.display_name);
      const percent = readNumber(window?.utilization);
      if (!label || percent === null) continue;
      windows.push({ id: `model:${label}`, label, percent: clampPercent(percent), resetsAt: toIso(window?.resets_at), windowMinutes: 10_080 });
    }
  }

  let extra: ProviderUsageExtra | null = null;
  const extraRecord = readObjectRecord(record.extra_usage);
  if (extraRecord) {
    const decimals = readNumber(extraRecord.decimal_places) ?? 2;
    const scale = 10 ** decimals;
    const used = readNumber(extraRecord.used_credits);
    const limit = readNumber(extraRecord.monthly_limit);
    const percent = readNumber(extraRecord.utilization);
    extra = {
      enabled: extraRecord.is_enabled === true,
      used: used === null ? null : used / scale,
      limit: limit === null ? null : limit / scale,
      currency: readOptionalString(extraRecord.currency) ?? null,
      percent: percent === null ? null : clampPercent(percent),
    };
  }
  return { windows, extra };
}

/** Maps Codex's `account/rateLimits/read` snapshot to windows. */
export function parseCodexRateLimits(snapshot: unknown): { windows: ProviderUsageWindow[]; plan: string | null } {
  const record = readObjectRecord(snapshot) ?? {};
  const windows: ProviderUsageWindow[] = [];
  for (const id of ['primary', 'secondary'] as const) {
    const window = readObjectRecord(record[id]);
    const percent = readNumber(window?.usedPercent) ?? readNumber(window?.used_percent);
    if (!window || percent === null) continue;
    windows.push({
      id,
      percent: clampPercent(percent),
      resetsAt: toIso(window.resetsAt ?? window.resets_at),
      windowMinutes: readNumber(window.windowDurationMins) ?? readNumber(window.window_minutes),
    });
  }
  return { windows, plan: readOptionalString(record.planType) ?? readOptionalString(record.plan_type) ?? null };
}

/**
 * Reads Claude Code transcript lines and returns one record per model
 * request. A streamed reply is written as several lines sharing a message id,
 * each carrying the same usage, so they are counted once.
 */
export async function readClaudeTranscriptUsage(filePath: string): Promise<UsageRecord[]> {
  const records = new Map<string, UsageRecord>();
  await forEachLine(filePath, (line) => {
    if (!line.includes('"usage"') || !line.includes('"assistant"')) return;
    let entry: Record<string, unknown> | null;
    try {
      entry = readObjectRecord(JSON.parse(line));
    } catch {
      return;
    }
    if (entry?.type !== 'assistant') return;
    const message = readObjectRecord(entry.message);
    const usage = readObjectRecord(message?.usage);
    const model = readOptionalString(message?.model);
    const timestamp = Date.parse(String(entry.timestamp ?? ''));
    if (!usage || !model || model === '<synthetic>' || Number.isNaN(timestamp)) return;
    const key = `${readOptionalString(message?.id) ?? ''}|${readOptionalString(entry.requestId) ?? timestamp}`;
    records.set(key, {
      key,
      timestamp,
      model,
      sessionId: readOptionalString(entry.sessionId) ?? filePath,
      inputTokens: readNumber(usage.input_tokens) ?? 0,
      outputTokens: readNumber(usage.output_tokens) ?? 0,
      cacheReadTokens: readNumber(usage.cache_read_input_tokens) ?? 0,
      cacheCreationTokens: readNumber(usage.cache_creation_input_tokens) ?? 0,
      requests: 1,
    });
  });
  return [...records.values()];
}

/**
 * Reads a Codex rollout and returns one record per `token_count` event, using
 * its `last_token_usage`. Codex repeats an event without a new request in
 * between (same running total); those repeats are skipped. Its input count
 * includes cached input, which is split out here.
 *
 * The first `session_meta` names the session the file belongs to. Current
 * Codex writes a fork as that line plus `forked_from_id`, but older rollouts
 * copied the parent's lines (its `session_meta` included) into the fork with
 * new timestamps. So a request is keyed by the session whose `session_meta`
 * it follows and its running total, not by timestamp: a copied line then
 * matches the parent's original and is counted once. That needs the parent's
 * file to be read too; an old-style fork of a parent last written before the
 * statistics window counts the copied lines on the fork's day.
 */
export async function readCodexTranscriptUsage(filePath: string): Promise<UsageRecord[]> {
  const records: UsageRecord[] = [];
  let ownerSessionId: string | null = null;
  let historySessionId = filePath;
  let model = 'unknown';
  let previousTotal: number | null = null;
  await forEachLine(filePath, (line) => {
    const isTokenCount = line.includes('"token_count"');
    if (!isTokenCount && !line.includes('"turn_context"') && !line.includes('"session_meta"')) return;
    let entry: Record<string, unknown> | null;
    try {
      entry = readObjectRecord(JSON.parse(line));
    } catch {
      return;
    }
    const payload = readObjectRecord(entry?.payload);
    if (!entry || !payload) return;
    if (entry.type === 'session_meta') {
      const id = readOptionalString(payload.id);
      if (id) {
        ownerSessionId ??= id;
        historySessionId = id;
      }
      return;
    }
    if (entry.type === 'turn_context') {
      model = readOptionalString(payload.model) ?? model;
      return;
    }
    if (payload.type !== 'token_count') return;
    const info = readObjectRecord(payload.info);
    const last = readObjectRecord(info?.last_token_usage);
    const total = readNumber(readObjectRecord(info?.total_token_usage)?.total_tokens);
    const timestamp = Date.parse(String(entry.timestamp ?? ''));
    if (!last || Number.isNaN(timestamp) || (total !== null && total === previousTotal)) return;
    previousTotal = total;
    const input = readNumber(last.input_tokens) ?? 0;
    const cached = readNumber(last.cached_input_tokens) ?? 0;
    const output = readNumber(last.output_tokens) ?? 0;
    const sessionId = ownerSessionId ?? filePath;
    records.push({
      key: total === null ? `${sessionId}|${timestamp}` : `${historySessionId}|${total}|${input}|${output}`,
      timestamp,
      model,
      sessionId,
      inputTokens: Math.max(0, input - cached),
      outputTokens: output,
      cacheReadTokens: cached,
      cacheCreationTokens: readNumber(last.cache_write_input_tokens) ?? 0,
      requests: 1,
    });
  });
  return records;
}

/** Buckets records into per-day and per-model totals over the last `days` days ending today. */
export function summarizeUsageRecords(
  records: Iterable<UsageRecord>,
  options: { days: number; now: number; tzOffsetMinutes: number },
): ProviderUsageStats {
  const { days, now, tzOffsetMinutes } = options;
  const dayKeys: string[] = [];
  for (let index = days - 1; index >= 0; index -= 1) {
    dayKeys.push(dayKey(now - index * 86_400_000, tzOffsetMinutes));
  }
  const daily = new Map(dayKeys.map((date) => [date, { date, ...emptyTokens() }]));
  const models = new Map<string, ProviderUsageTokens & { model: string }>();
  const totals = emptyTokens();
  const sessions = new Set<string>();

  // A request copied into another transcript (resume, old-style fork) keeps its
  // key but gets a later timestamp, so the earliest one is the original.
  const originals = new Map<string, UsageRecord>();
  for (const record of records) {
    const kept = originals.get(record.key);
    if (!kept || record.timestamp < kept.timestamp) originals.set(record.key, record);
  }

  for (const record of originals.values()) {
    const bucket = daily.get(dayKey(record.timestamp, tzOffsetMinutes));
    if (!bucket || record.timestamp > now + 60_000) continue;
    addTokens(bucket, record);
    addTokens(totals, record);
    sessions.add(record.sessionId);
    let model = models.get(record.model);
    if (!model) {
      model = { model: record.model, ...emptyTokens() };
      models.set(record.model, model);
    }
    addTokens(model, record);
  }

  const weight = (entry: ProviderUsageTokens) => entry.inputTokens + entry.outputTokens + entry.cacheCreationTokens;
  return {
    days,
    totals: { ...totals, sessions: sessions.size },
    daily: [...daily.values()],
    models: [...models.values()].sort((a, b) => weight(b) - weight(a)),
  };
}

async function forEachLine(filePath: string, onLine: (line: string) => void): Promise<void> {
  const stream = createReadStream(filePath, { encoding: 'utf8' });
  const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of reader) onLine(line);
  } finally {
    reader.close();
    stream.destroy();
  }
}

/** `.jsonl` files under `root` (up to `depth` levels) modified at or after `since`. */
async function findRecentJsonl(root: string, since: number, depth: number): Promise<Array<{ path: string; mtimeMs: number; size: number }>> {
  const found: Array<{ path: string; mtimeMs: number; size: number }> = [];
  const walk = async (directory: string, level: number) => {
    let entries: Dirent[];
    try {
      entries = await fsp.readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    await Promise.all(entries.map(async (entry) => {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (level < depth) await walk(fullPath, level + 1);
        return;
      }
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) return;
      try {
        const info = await fsp.stat(fullPath);
        if (info.mtimeMs >= since) found.push({ path: fullPath, mtimeMs: info.mtimeMs, size: info.size });
      } catch {
        // Removed between readdir and stat.
      }
    }));
  };
  await walk(root, 0);
  return found;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export function createProviderUsageService(overrides: Partial<ProviderUsageServiceDependencies> = {}) {
  const deps: ProviderUsageServiceDependencies = {
    getHomeDirectory: () => os.homedir(),
    now: () => Date.now(),
    readClaudeUsage: () => readClaudeUsageViaSdk(),
    getAuthStatus: (provider) => providerAuthService.getProviderAuthStatus(provider),
    readCodexRateLimits: () => codexAppServer.readRateLimits(),
    ...overrides,
  };

  type LimitsValue = { plan: string | null; limits: ProviderUsageLimits };
  // One entry per provider, tagged with the account it was read for: after a
  // login change the entry belongs to someone else and is read again. `at` is
  // when the read started, so chat windows seen while it ran are laid over it.
  const limitsCache = new Map<LLMProvider, { account: string; at: number; value: LimitsValue }>();
  const inflightLimits = new Map<LLMProvider, { account: string; startedAt: number; promise: Promise<LimitsValue> }>();
  const fileCache = new Map<string, CachedFile>();

  const limitsResult = (
    status: ProviderUsageLimits['status'],
    message: string | null,
    windows: ProviderUsageWindow[] = [],
    extra: ProviderUsageExtra | null = null,
  ): ProviderUsageLimits => ({
    status,
    windows,
    extra,
    message,
    fetchedAt: status === 'ok' ? new Date(deps.now()).toISOString() : null,
  });

  const readClaudeLimits = async (method: string | null): Promise<LimitsValue> => {
    // An API key always wins over a login in Claude Code; no need to start it to learn that.
    if (method === 'api_key') {
      return { plan: null, limits: limitsResult('unavailable', 'api_key') };
    }
    try {
      const usage = readObjectRecord(await deps.readClaudeUsage()) ?? {};
      const plan = humanizePlan(readOptionalString(usage.subscription_type) ?? null);
      if (usage.rate_limits_available !== true || !readObjectRecord(usage.rate_limits)) {
        return { plan, limits: limitsResult('unavailable', 'no_subscription') };
      }
      const { windows, extra } = parseClaudeUsageResponse(usage.rate_limits);
      return { plan, limits: limitsResult('ok', null, windows, extra) };
    } catch (error) {
      if (error instanceof ClaudeUsageUnsupportedError) {
        return { plan: null, limits: limitsResult('unavailable', 'sdk_unsupported') };
      }
      return { plan: null, limits: limitsResult('error', error instanceof Error ? error.message : String(error)) };
    }
  };

  /**
   * Lays windows seen in chat since the cached read over it, so it stays
   * current without another read. A window the read did not have (e.g. a
   * per-model weekly window that was null then) is added in display order.
   */
  const withObservedWindows = (cached: { at: number; value: LimitsValue }) => {
    const { limits } = cached.value;
    const observed = limits.status === 'ok' ? claudeRateLimits.observedSince(cached.at) : [];
    if (observed.length === 0) return cached.value;
    const updated = limits.windows.map((window) => {
      const seen = observed.find((entry) => entry.id === window.id);
      return seen ? { ...window, percent: seen.percent, resetsAt: seen.resetsAt ?? window.resetsAt } : window;
    });
    const added = CLAUDE_WINDOWS.flatMap(({ id, windowMinutes }) => {
      const seen = observed.find((entry) => entry.id === id);
      return seen && !limits.windows.some((window) => window.id === id)
        ? [{ id, percent: seen.percent, resetsAt: seen.resetsAt, windowMinutes }]
        : [];
    });
    // Plan windows in CLAUDE_WINDOWS order; model-scoped ones (not listed there) stay last, in their order.
    const displayOrder = (id: string) => {
      const index = CLAUDE_WINDOWS.findIndex((window) => window.id === id);
      return index === -1 ? CLAUDE_WINDOWS.length : index;
    };
    const windows = [...updated, ...added].sort((a, b) => displayOrder(a.id) - displayOrder(b.id));
    const latest = Math.max(...observed.map((entry) => entry.observedAt));
    return { ...cached.value, limits: { ...limits, windows, fetchedAt: new Date(latest).toISOString() } };
  };

  const readCodexLimits = async (): Promise<LimitsValue> => {
    try {
      const { account, rateLimits, rateLimitsError } = await deps.readCodexRateLimits();
      const accountResponse = readObjectRecord(account);
      const accountRecord = readObjectRecord(accountResponse?.account);
      const accountPlan = readOptionalString(accountRecord?.planType) ?? null;
      if (rateLimitsError || !rateLimits) {
        // `account/read` answers `account: null` when nothing is signed in. A
        // failed read gives no response at all and says nothing about the
        // login, so the rate-limit error is reported as it is.
        const noChatgptLogin = (accountResponse !== null && accountResponse.account == null)
          || accountRecord?.type === 'apiKey'
          || /chatgpt authentication required/i.test(rateLimitsError ?? '');
        return {
          plan: humanizePlan(accountPlan),
          limits: noChatgptLogin
            ? limitsResult('unavailable', 'no_chatgpt')
            : limitsResult('error', rateLimitsError ?? 'No rate limits reported'),
        };
      }
      const { windows, plan } = parseCodexRateLimits(rateLimits);
      return { plan: humanizePlan(plan ?? accountPlan), limits: limitsResult('ok', null, windows) };
    } catch (error) {
      return { plan: null, limits: limitsResult('error', error instanceof Error ? error.message : String(error)) };
    }
  };

  const getLimits = async (provider: 'claude' | 'codex', refresh: boolean) => {
    const auth = await deps.getAuthStatus(provider).catch(() => null);
    const account = `${auth?.method ?? ''}|${auth?.accountId ?? auth?.email ?? ''}`;
    // A Claude subscription login is told apart by its account id: a `claude
    // /login` email is usually the `Authenticated` placeholder, and an OAuth
    // token reports a fixed label. Without the id, two logins look the same, so
    // nothing read for one is handed to the next request. An API key has no
    // limits to read.
    const identified = !(provider === 'claude' && auth?.method !== 'api_key' && !auth?.accountId);
    const cached = identified ? limitsCache.get(provider) : undefined;
    const age = cached?.account === account ? deps.now() - cached.at : Infinity;
    if (cached && (age < LIMITS_MIN_REFRESH_MS || (!refresh && age < LIMITS_CACHE_MS[provider]))) {
      return provider === 'claude' ? withObservedWindows(cached) : cached.value;
    }
    let pending = identified ? inflightLimits.get(provider) : undefined;
    if (pending?.account !== account) {
      const entry = {
        account,
        startedAt: deps.now(),
        promise: (provider === 'claude' ? readClaudeLimits(auth?.method ?? null) : readCodexLimits()).finally(() => {
          if (inflightLimits.get(provider) === entry) inflightLimits.delete(provider);
        }),
      };
      if (identified) inflightLimits.set(provider, entry);
      pending = entry;
    }
    const { startedAt } = pending;
    const completed = { account, at: startedAt, value: await pending.promise };
    // A failed read is not kept, so the next load tries again instead of
    // showing the same error until the cache runs out. It also drops the result
    // it was meant to replace, but not one from a read that started later.
    if (identified) {
      if (completed.value.limits.status !== 'error') {
        limitsCache.set(provider, completed);
      } else {
        const previous = limitsCache.get(provider);
        if (previous && previous.at <= startedAt) limitsCache.delete(provider);
      }
    }
    return provider === 'claude' ? withObservedWindows(completed) : completed.value;
  };

  const getStats = async (provider: 'claude' | 'codex', days: number, tzOffsetMinutes: number): Promise<ProviderUsageStats> => {
    const now = deps.now();
    // One extra day so a zone ahead of the server still gets its whole first day.
    const since = now - (days + 1) * 86_400_000;
    const home = deps.getHomeDirectory();
    const files = provider === 'claude'
      ? await findRecentJsonl(path.join(home, '.claude', 'projects'), since, 3)
      : await findRecentJsonl(path.join(home, '.codex', 'sessions'), since, 3);
    const reader = provider === 'claude' ? readClaudeTranscriptUsage : readCodexTranscriptUsage;

    const records: UsageRecord[] = [];
    for (const file of files) {
      let cached = fileCache.get(file.path);
      if (!cached || cached.mtimeMs !== file.mtimeMs || cached.size !== file.size) {
        try {
          cached = { mtimeMs: file.mtimeMs, size: file.size, records: await reader(file.path) };
        } catch {
          continue;
        }
        fileCache.set(file.path, cached);
      }
      records.push(...cached.records);
    }
    // Files older than the longest range are dropped so the cache does not grow
    // forever. Files outside only this range stay, so switching back to a
    // longer range does not parse them again.
    const retainSince = now - (USAGE_STATS_MAX_DAYS + 1) * 86_400_000;
    const prefix = provider === 'claude' ? path.join(home, '.claude') : path.join(home, '.codex');
    for (const [key, entry] of fileCache) {
      if (entry.mtimeMs < retainSince && key.startsWith(prefix)) {
        fileCache.delete(key);
      }
    }
    return summarizeUsageRecords(records, { days, now, tzOffsetMinutes });
  };

  return {
    async getUsage(provider: LLMProvider, options: GetUsageOptions = {}): Promise<ProviderUsage> {
      if (provider !== 'claude' && provider !== 'codex') {
        return { provider, supported: false, plan: null, limits: null, stats: null };
      }
      const days = Math.max(1, Math.min(USAGE_STATS_MAX_DAYS, Math.floor(options.days ?? 7)));
      const tzOffsetMinutes = Math.max(-14 * 60, Math.min(14 * 60, Math.round(options.tzOffsetMinutes ?? 0)));
      const [limitsResultValue, stats] = await Promise.all([
        getLimits(provider, options.refresh === true),
        getStats(provider, days, tzOffsetMinutes).catch(() => null),
      ]);
      return { provider, supported: true, plan: limitsResultValue.plan, limits: limitsResultValue.limits, stats };
    },
  };
}

export const providerUsageService = createProviderUsageService();
