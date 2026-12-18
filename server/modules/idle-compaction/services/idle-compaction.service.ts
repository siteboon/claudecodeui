import fs from 'node:fs';

import { sessionsDb, userDb, userPreferencesDb } from '@/modules/database/index.js';
import { providerTokenUsageService } from '@/modules/providers/index.js';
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

type ClaudeSettings = {
  idleCompaction?: unknown;
  promptCacheTtl?: unknown;
  env?: Record<string, unknown>;
};

type IdleCompactionInput = {
  provider: string | null;
  enabledByUser: boolean;
  claudeSettings: ClaudeSettings;
  env: Record<string, string | undefined>;
  contextTokens: number | null;
  busy: boolean;
  idleMs: number;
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
  const env = { ...stringEnv(input.claudeSettings.env), ...input.env };
  const fiveMinuteCache = env.FORCE_PROMPT_CACHING_5M === '1'
    || env.CLAUDE_CODE_PROMPT_CACHE_TTL === '5m'
    || (input.claudeSettings.promptCacheTtl === '5m' && env.CLAUDE_CODE_PROMPT_CACHE_TTL !== '1h');
  if (fiveMinuteCache) return { compact: false, reason: 'the prompt cache lives five minutes' };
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
  getSessionProvider: (sessionId: string) => string | null;
  getUserId: () => number | null;
  isEnabledByUser: (userId: number) => boolean;
  readClaudeSettings: () => ClaudeSettings;
  env: Record<string, string | undefined>;
  getContextTokens: (sessionId: string) => Promise<number | null>;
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
  // Sessions whose `/compact` turn is running. Its own settle must not arm a
  // new timer: the transcript can still report the pre-compaction size, which
  // would compact again an hour later, and again, while the chat stays idle.
  const compacting = new Set<string>();

  async function fire(sessionId: string, settledAt: number): Promise<void> {
    timers.delete(sessionId);
    const userId = dependencies.getUserId();
    const decision = userId === null
      ? { compact: false as const, reason: 'no user' }
      : decideIdleCompaction({
        provider: dependencies.getSessionProvider(sessionId),
        enabledByUser: dependencies.isEnabledByUser(userId),
        claudeSettings: dependencies.readClaudeSettings(),
        env: dependencies.env,
        contextTokens: await dependencies.getContextTokens(sessionId),
        busy: dependencies.isBusy(sessionId),
        idleMs: dependencies.now() - settledAt,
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
      const pending = timers.get(sessionId);
      if (pending !== undefined) {
        dependencies.clearTimer(pending);
        timers.delete(sessionId);
      }
      if (compacting.delete(sessionId)) {
        return;
      }
      const settledAt = dependencies.now();
      timers.set(sessionId, dependencies.setTimer(() => { void fire(sessionId, settledAt); }, IDLE_DELAY_MS));
    },

    /** Stops every pending timer (server shutdown). */
    close(): void {
      for (const timer of timers.values()) dependencies.clearTimer(timer);
      timers.clear();
      compacting.clear();
    },
  };
}

function readClaudeSettingsFile(): ClaudeSettings {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(resolveClaudeUserSettingsPath(), 'utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as ClaudeSettings) : {};
  } catch {
    return {};
  }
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
    getSessionProvider: (sessionId) => sessionsDb.getSessionById(sessionId)?.provider ?? null,
    getUserId: () => userDb.getFirstUser()?.id ?? null,
    isEnabledByUser: isEnabledInUiPreferences,
    readClaudeSettings: readClaudeSettingsFile,
    env: process.env,
    getContextTokens: async (sessionId) => {
      try {
        const usage = await providerTokenUsageService.getSessionTokenUsage(sessionId);
        return usage.unsupported ? null : usage.used;
      } catch {
        return null;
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
