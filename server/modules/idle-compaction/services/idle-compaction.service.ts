import fs from 'node:fs';
import path from 'node:path';

import { sessionsDb, userDb, userPreferencesDb } from '@/modules/database/index.js';
import { claudeUsageLimitService, providerTokenUsageService } from '@/modules/providers/index.js';
import { chatRunRegistry, onRunSettled, runDetachedChatTurn } from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import { resolveClaudeUserSettingsPath } from '@/shared/utils.js';

/**
 * Idle compaction for Claude chats, the web counterpart of the Claude Code
 * terminal's own (2.1.290+): shortly before the one-hour prompt cache of an
 * idle conversation expires, compact it, so coming back does not reprocess the
 * whole context uncached. The terminal can do this because its process stays
 * alive while idle; CloudCLI starts a process per turn, so the server keeps the
 * timer instead and runs `/compact` as a detached turn when it fires.
 */

// The terminal compacts after about 54 minutes idle, just ahead of the one-hour
// cache expiry (https://claude.com/changelog/claude-code-idle-compaction).
const IDLE_DELAY_MS = 54 * 60 * 1000;
const PROMPT_CACHE_TTL_MS = 60 * 60 * 1000;
// A timer that fires this close to the expiry (a sleeping laptop, a server
// that was down) finds the cache cold already; compacting then costs more
// than it saves.
const LATE_MARGIN_MS = 60 * 1000;
// The terminal's default minimum; CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS moves it.
const DEFAULT_MIN_CONTEXT_TOKENS = 200_000;

type PromptCacheTtl = '5m' | '1h';

type ClaudeSettings = {
  idleCompaction?: unknown;
  promptCacheTtl?: unknown;
  env?: Record<string, unknown>;
};

type IdleCompactionInput = {
  provider: string | null;
  enabledByUser: boolean;
  /** Past the plan's usage the account is on a five-minute cache too. */
  pastPlanLimit: boolean;
  claudeSettings: ClaudeSettings;
  env: Record<string, string | undefined>;
  contextTokens: number | null;
  /** The prompt cache the session's last request wrote, from its transcript. */
  observedCacheTtl: PromptCacheTtl | null;
  busy: boolean;
  /** Time since the session's last real request; null when unknown. */
  idleMs: number | null;
};

type IdleCompactionDecision = { compact: true } | { compact: false; reason: string };

/**
 * Whether an idle session should be compacted now. Follows the CLI's own
 * switches, so turning idle compaction off for Claude Code (`idleCompaction:
 * false` in settings.json) turns it off here too.
 *
 * Used by `createIdleCompactionService` when a timer fires, and by this
 * module's tests.
 */
export function decideIdleCompaction(input: IdleCompactionInput): IdleCompactionDecision {
  if (input.provider !== 'claude') return { compact: false, reason: 'not a Claude session' };
  if (!input.enabledByUser) return { compact: false, reason: 'turned off in Quick Settings' };
  if (input.claudeSettings.idleCompaction === false) {
    return { compact: false, reason: 'idleCompaction is false in Claude Code settings' };
  }
  // A settings `env` block overrides the inherited environment for the CLI,
  // so it does here too.
  const env = { ...input.env, ...stringEnv(input.claudeSettings.env) };
  const fiveMinuteCache = env.FORCE_PROMPT_CACHING_5M === '1'
    || env.CLAUDE_CODE_PROMPT_CACHE_TTL === '5m'
    || (input.claudeSettings.promptCacheTtl === '5m' && env.CLAUDE_CODE_PROMPT_CACHE_TTL !== '1h');
  if (fiveMinuteCache) return { compact: false, reason: 'the prompt cache lives five minutes' };
  // Whatever the reason (usage credits, a plan limit no event reported yet),
  // the last request said its cache lives five minutes.
  if (input.observedCacheTtl === '5m') {
    return { compact: false, reason: 'the last request wrote a five-minute prompt cache' };
  }
  if (input.pastPlanLimit) {
    return { compact: false, reason: 'the account is past its plan limit (five-minute cache)' };
  }
  // Without the last request's time, the cache may already be cold, and a
  // compaction then costs more than it saves.
  if (input.idleMs === null) return { compact: false, reason: 'the cache\'s age is unknown' };
  if (input.idleMs > PROMPT_CACHE_TTL_MS - LATE_MARGIN_MS) {
    return { compact: false, reason: 'the cache has already expired' };
  }
  if (input.busy) return { compact: false, reason: 'the session is busy' };
  const minTokens = Number.parseInt(env.CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS ?? '', 10) || DEFAULT_MIN_CONTEXT_TOKENS;
  if (input.contextTokens === null || input.contextTokens < minTokens) {
    return { compact: false, reason: `context below ${minTokens} tokens` };
  }
  return { compact: true };
}

function stringEnv(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object') return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
}

type IdleCompactionDependencies = {
  now: () => number;
  setTimer: (run: () => void, delayMs: number) => unknown;
  clearTimer: (timer: unknown) => void;
  /** `model` is the session's current selection (the composer writes it as soon as the user picks one). */
  getSession: (sessionId: string) => { provider: string; projectPath: string | null; model?: string | null } | null;
  getUserId: () => number | null;
  isEnabledByUser: (userId: number) => boolean;
  isPastPlanLimit: () => boolean;
  readClaudeSettings: (projectPath: string | null) => ClaudeSettings;
  env: Record<string, string | undefined>;
  getContextUsage: (sessionId: string) => Promise<{
    tokens: number | null;
    promptCacheTtl: PromptCacheTtl | null;
    /** When the session's last request was answered (epoch ms), when known. */
    lastRequestAt?: number | null;
  }>;
  isBusy: (sessionId: string) => boolean;
  runCompaction: (sessionId: string, userId: number) => Promise<void>;
  log: (message: string) => void;
};

/**
 * Builds the timer bookkeeping around `decideIdleCompaction`.
 *
 * Used by `initializeIdleCompaction` (with the real database, runtime and
 * clock) and by this module's tests (with fakes).
 */
export function createIdleCompactionService(dependencies: IdleCompactionDependencies) {
  const timers = new Map<string, unknown>();
  // One object per armed timer, replaced by every real turn and dropped by
  // `close`. A timer callback that was already waiting on the token lookup
  // checks it before compacting: clearing a timer cannot stop a callback that
  // has started. An object rather than a counter, so the entry can be removed
  // once its timer is done without a later number reviving an old callback.
  const arms = new Map<string, { settledAt: number; model: string | null }>();
  let closed = false;
  // Sessions whose `/compact` turn is running. Its own settle must not arm a
  // new timer: the transcript can still report the pre-compaction size, which
  // would compact again an hour later, and again, while the chat stays idle.
  const compacting = new Set<string>();

  const normalizeModel = (model: string | null | undefined) => model?.trim().toLowerCase() || null;

  function decideWithoutUsage(sessionId: string, userId: number | null) {
    const session = dependencies.getSession(sessionId);
    if (userId === null) return { compact: false as const, reason: 'no user' };
    // Everything that needs no transcript read, with the read's answers set
    // to values that pass: a session this would skip anyway never reads its
    // history (other providers, the switch off, a five-minute cache, busy).
    return decideIdleCompaction({
      provider: session?.provider ?? null,
      enabledByUser: dependencies.isEnabledByUser(userId),
      pastPlanLimit: dependencies.isPastPlanLimit(),
      claudeSettings: dependencies.readClaudeSettings(session?.projectPath ?? null),
      env: dependencies.env,
      contextTokens: Number.POSITIVE_INFINITY,
      observedCacheTtl: null,
      busy: dependencies.isBusy(sessionId),
      idleMs: 0,
    });
  }

  async function fire(sessionId: string, arm: { settledAt: number; model: string | null }): Promise<void> {
    timers.delete(sessionId);
    const done = () => { if (arms.get(sessionId) === arm) arms.delete(sessionId); };
    const early = decideWithoutUsage(sessionId, dependencies.getUserId());
    if (!early.compact) {
      done();
      dependencies.log(`[IdleCompaction] ${sessionId}: skipped, ${early.reason}`);
      return;
    }
    const usage = await dependencies.getContextUsage(sessionId);
    if (closed || arms.get(sessionId) !== arm) return;
    done();
    const { settledAt } = arm;
    const userId = dependencies.getUserId();
    const session = dependencies.getSession(sessionId);
    // The cache belongs to the model the last turn ran with. A model picked
    // since (without sending) is on the session row already, and the
    // compaction would run with it: it would miss the cache, so skip.
    const chosenModel = normalizeModel(session?.model);
    const modelChanged = arm.model !== null && chosenModel !== null && chosenModel !== arm.model;
    const decision = userId === null
      ? { compact: false as const, reason: 'no user' }
      : modelChanged
        ? { compact: false as const, reason: 'the model was changed after the last turn' }
        : decideIdleCompaction({
        provider: session?.provider ?? null,
        enabledByUser: dependencies.isEnabledByUser(userId),
        pastPlanLimit: dependencies.isPastPlanLimit(),
        claudeSettings: dependencies.readClaudeSettings(session?.projectPath ?? null),
        env: dependencies.env,
        contextTokens: usage.tokens,
        observedCacheTtl: usage.promptCacheTtl,
        busy: dependencies.isBusy(sessionId),
        // A settled run does not prove a request touched the cache (a turn
        // can fail before reaching Claude), so the older of the two counts,
        // and without the request's time the age is unknown.
        idleMs: typeof usage.lastRequestAt === 'number'
          ? dependencies.now() - Math.min(settledAt, usage.lastRequestAt)
          : null,
      });
    if (!decision.compact || userId === null) {
      dependencies.log(`[IdleCompaction] ${sessionId}: skipped, ${decision.compact ? 'no user' : decision.reason}`);
      return;
    }
    dependencies.log(`[IdleCompaction] ${sessionId}: compacting before the prompt cache expires`);
    compacting.add(sessionId);
    try {
      await dependencies.runCompaction(sessionId, userId);
    } catch (error) {
      compacting.delete(sessionId);
      dependencies.log(`[IdleCompaction] ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    /** A run of the session ended: (re)arm its idle timer. */
    handleRunSettled(sessionId: string): void {
      if (closed) return;
      const pending = timers.get(sessionId);
      if (pending !== undefined) {
        dependencies.clearTimer(pending);
        timers.delete(sessionId);
      }
      if (compacting.delete(sessionId)) {
        return;
      }
      const arm = { settledAt: dependencies.now(), model: normalizeModel(dependencies.getSession(sessionId)?.model) };
      arms.set(sessionId, arm);
      timers.set(sessionId, dependencies.setTimer(() => {
        // A database read in `fire` can throw; a timer has no caller to see it.
        fire(sessionId, arm).catch((error: unknown) => {
          dependencies.log(`[IdleCompaction] ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
        });
      }, IDLE_DELAY_MS));
    },

    /** Stops every pending timer (server shutdown). */
    close(): void {
      closed = true;
      for (const timer of timers.values()) dependencies.clearTimer(timer);
      timers.clear();
      arms.clear();
      compacting.clear();
    },
  };
}

function readSettingsFile(filePath: string): ClaudeSettings {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as ClaudeSettings) : {};
  } catch {
    return {};
  }
}

/**
 * The Claude settings a session runs with, as far as idle compaction cares:
 * the user file, then the project's `.claude/settings.json`, then its
 * `.claude/settings.local.json`, each overriding the one before (the runtime
 * loads the same three scopes), with their `env` blocks merged the same way.
 * Managed settings and a `--settings` flag are not read here.
 *
 * Used by `initializeIdleCompaction` and by this module's tests.
 */
export function readClaudeSettingsForSession(projectPath: string | null, userSettingsPath: string): ClaudeSettings {
  const layers = [readSettingsFile(userSettingsPath)];
  if (projectPath) {
    layers.push(readSettingsFile(path.join(projectPath, '.claude', 'settings.json')));
    layers.push(readSettingsFile(path.join(projectPath, '.claude', 'settings.local.json')));
  }
  return layers.reduce<ClaudeSettings>((merged, layer) => ({
    ...merged,
    ...layer,
    env: { ...stringEnv(merged.env), ...stringEnv(layer.env) },
  }), {});
}

function isEnabledInUiPreferences(userId: number): boolean {
  const uiPreferences = userPreferencesDb.getPreferences(userId).uiPreferences;
  if (!uiPreferences || typeof uiPreferences !== 'object') return true;
  const value = (uiPreferences as Record<string, unknown>).idleCompaction;
  return value !== false && value !== 'false';
}

let service: ReturnType<typeof createIdleCompactionService> | null = null;
let unsubscribeRunSettled: (() => void) | null = null;

/**
 * Starts idle compaction. Used by the server entrypoint at startup, next to the
 * scheduled-message dispatcher (it runs `/compact` through the same detached
 * turn path). Timers live in memory: a restart drops them, and the next turn of
 * a session arms a new one.
 */
export function initializeIdleCompaction(runtime: ProviderRuntimeGateway): void {
  if (service) return;
  service = createIdleCompactionService({
    now: () => Date.now(),
    setTimer: (run, delayMs) => {
      const timer = setTimeout(run, delayMs);
      // Never keep the process alive just for an idle timer.
      timer.unref?.();
      return timer;
    },
    clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    getSession: (sessionId) => {
      const row = sessionsDb.getSessionById(sessionId);
      return row ? { provider: row.provider, projectPath: row.project_path, model: row.model ?? null } : null;
    },
    getUserId: () => userDb.getFirstUser()?.id ?? null,
    isEnabledByUser: isEnabledInUiPreferences,
    isPastPlanLimit: () => claudeUsageLimitService.isPastPlanLimit(),
    readClaudeSettings: (projectPath) => readClaudeSettingsForSession(projectPath, resolveClaudeUserSettingsPath()),
    env: process.env,
    getContextUsage: async (sessionId) => {
      try {
        const usage = await providerTokenUsageService.getSessionTokenUsage(sessionId, { resolvePromptCache: true });
        return usage.unsupported
          ? { tokens: null, promptCacheTtl: null }
          : {
            tokens: usage.used,
            promptCacheTtl: usage.promptCacheTtl ?? null,
            lastRequestAt: usage.lastRequestAt ? Date.parse(usage.lastRequestAt) || null : null,
          };
      } catch {
        return { tokens: null, promptCacheTtl: null };
      }
    },
    isBusy: (sessionId) => chatRunRegistry.isProcessing(sessionId) || runtime.hasBackgroundWork(sessionId),
    runCompaction: async (sessionId, userId) => {
      // No model in the options: the runtime resumes with the session's own,
      // which is what keeps the compaction on the warm cache.
      const effort = sessionsDb.getSessionById(sessionId)?.effort ?? undefined;
      const outcome = await runDetachedChatTurn({
        sessionId,
        userId,
        content: '/compact',
        options: effort ? { effort } : {},
        interruptActiveRun: false,
      }, { runtime });
      if (!outcome.started || outcome.error) {
        throw new Error(outcome.error ?? 'the compaction turn did not start');
      }
    },
    log: (message) => console.log(message),
  });
  unsubscribeRunSettled = onRunSettled((sessionId) => service?.handleRunSettled(sessionId));
}

/** Stops idle compaction. Used by the server entrypoint on shutdown. */
export function closeIdleCompaction(): void {
  unsubscribeRunSettled?.();
  unsubscribeRunSettled = null;
  service?.close();
  service = null;
}
