import { randomUUID } from 'node:crypto';

import { sessionsDb, userDb, userPreferencesDb } from '@/modules/database/index.js';
import { claudeUsageLimitService } from '@/modules/providers/index.js';
import {
  USAGE_LIMIT_PAUSE_OPTION,
  cancelPendingPauses,
  scheduledMessagesService,
} from '@/modules/scheduled-messages/index.js';
import {
  isFiveHourLimitRow,
  pauseTexts,
  saysNothingIsLeft,
} from '@/modules/usage-limit-pause/services/usage-limit-pause.messages.js';
import { chatRunRegistry, onRunSettled, onRunStarted, onRunUserAction } from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import type { ClaudeUsageReport, LLMProvider, NormalizedMessage } from '@/shared/types.js';

/**
 * Pauses Claude work shortly before the plan's five-hour limit and continues
 * it once the limit resets. Without it a long turn runs into the limit and is
 * cut off mid-step.
 *
 * At ASK_AT the running turn is asked (through steering) to reach a stopping
 * point; at STOP_AT it is interrupted. Either way the continuation is an
 * ordinary scheduled message, so it survives a restart and shows in the chat
 * with a cancel button.
 */
const ASK_AT = 0.95;
const STOP_AT = 0.98;
/** Continuations in a row, with no message from the user in between. */
const MAX_CONTINUATIONS = 3;
/** The reset time is stated to the minute at best; not a second too early. */
const RESUME_MARGIN_MS = 60 * 1000;
/**
 * Reports only arrive when the figures change, so a turn that had not used a
 * tool yet at the last report is looked at again on this interval.
 */
const RECHECK_MS = 5_000;

type Watch = {
  startedAt: number;
  /**
   * How much was used when the run started is known. When no current figures
   * were there yet (the server has just started), the first report after the
   * start stands for it.
   */
  isStartKnown: boolean;
  /** Reset of the window that was all but used up when the run started; it is not interrupted in that one. */
  exemptUntil: number | null;
  /**
   * Reset of the window the turn was asked to stop in, null when it was not.
   * Kept per run: a report about the next window can arrive before it stops.
   */
  askedUntil: number | null;
  /** The user wrote into the turn after it was asked: what goes on from there is theirs to say. */
  wasSteeredSince: boolean;
  /** The user stopped the turn, be it while an interruption was under way. */
  wasStoppedByUser: boolean;
  /** The same for an interruption. */
  stoppedUntil: number | null;
  /** How many continuations in a row led to this run. */
  attempt: number;
};

type UsageLimitPauseDependencies = {
  now: () => number;
  setTimer: (run: () => void, delayMs: number) => unknown;
  clearTimer: (timer: unknown) => void;
  isEnabled: () => boolean;
  getLanguage: () => unknown;
  getProvider: (sessionId: string) => string | null;
  isRunning: (sessionId: string) => boolean;
  /** The current (or just settled) run's events. */
  getEvents: (sessionId: string) => NormalizedMessage[];
  steer: (sessionId: string, content: string) => Promise<boolean>;
  /** Interrupts the running turn; false when it could not be stopped. */
  stop: (sessionId: string) => Promise<boolean>;
  scheduleContinuation: (input: { sessionId: string; content: string; at: number; attempt: number }) => void;
  cancelContinuations: (sessionId: string) => void;
  log: (message: string) => void;
};

/** Whether two reset times are of the same five-hour window, however they were rounded. */
function isSameWindow(resetsAt: number | null, other: number): boolean {
  return resetsAt !== null && Math.abs(resetsAt - other) < 60 * 60 * 1000;
}

/** A run's last assistant reply on the main thread. */
function lastReply(events: NormalizedMessage[]): NormalizedMessage | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.kind === 'text' && event.role === 'assistant' && !event.parentToolUseId && typeof event.content === 'string') {
      return event;
    }
  }
  return null;
}

/**
 * Builds the pause logic over its dependencies. Used by
 * `initializeUsageLimitPause` (real registry, runtime and database) and by
 * this module's tests (fakes).
 */
export function createUsageLimitPauseService(dependencies: UsageLimitPauseDependencies) {
  const watches = new Map<string, Watch>();
  let report: (ClaudeUsageReport & { at: number }) | null = null;
  let recheckTimer: unknown = null;
  let closed = false;

  const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

  /** The five-hour window while its figures still hold; null once it has reset, or with nothing to guard. */
  function currentWindow(): { used: number; resetsAt: number } | null {
    if (!report || report.creditsCoverOverage) return null;
    const { fiveHourUsed: used, fiveHourResetsAt: resetsAt } = report;
    if (used === null || resetsAt === null || resetsAt <= dependencies.now()) return null;
    return { used, resetsAt };
  }

  function recheckLater(): void {
    if (closed || recheckTimer !== null) return;
    recheckTimer = dependencies.setTimer(() => { recheckTimer = null; evaluate(); }, RECHECK_MS);
  }

  function ask(sessionId: string, watch: Watch, window: { used: number; resetsAt: number }): void {
    const texts = pauseTexts(dependencies.getLanguage());
    const minutesLeft = Math.max(1, Math.ceil((window.resetsAt - dependencies.now()) / 60_000));
    const previous = watch.askedUntil;
    watch.askedUntil = window.resetsAt;
    watch.wasSteeredSince = false;
    dependencies.log(`[UsageLimitPause] ${sessionId}: asking the turn to stop at ${Math.round(window.used * 100)}%`);
    dependencies.steer(sessionId, texts.ask({
      percent: Math.round(window.used * 100),
      resetsIn: texts.duration(Math.floor(minutesLeft / 60), minutesLeft % 60),
    })).then((accepted) => {
      if (!accepted) watch.askedUntil = previous;
    }).catch((error: unknown) => {
      watch.askedUntil = previous;
      dependencies.log(`[UsageLimitPause] ${sessionId}: ${describe(error)}`);
    });
  }

  function stop(sessionId: string, watch: Watch, window: { used: number; resetsAt: number }): void {
    // Set first: the run settles before the stop's promise does.
    watch.stoppedUntil = window.resetsAt;
    dependencies.log(`[UsageLimitPause] ${sessionId}: interrupting the turn at ${Math.round(window.used * 100)}%`);
    // The checks passed this run over while the interrupt was pending, and the
    // last of them may have left no timer behind.
    const failed = () => {
      watch.stoppedUntil = null;
      recheckLater();
    };
    dependencies.stop(sessionId).then((stopped) => {
      if (!stopped) failed();
    }).catch((error: unknown) => {
      failed();
      dependencies.log(`[UsageLimitPause] ${sessionId}: ${describe(error)}`);
    });
  }

  /** Acts on every watched run the current figures call for. */
  function evaluate(): void {
    if (recheckTimer !== null) {
      dependencies.clearTimer(recheckTimer);
      recheckTimer = null;
    }
    const window = currentWindow();
    if (closed || !window || !report || watches.size === 0) return;
    for (const watch of watches.values()) {
      if (watch.isStartKnown || report.at < watch.startedAt) continue;
      watch.isStartKnown = true;
      if (window.used >= STOP_AT) watch.exemptUntil = window.resetsAt;
    }
    if (window.used < ASK_AT || !dependencies.isEnabled()) return;

    let recheck = false;
    for (const [sessionId, watch] of watches) {
      if (watch.stoppedUntil !== null || !watch.isStartKnown || !dependencies.isRunning(sessionId)) continue;
      recheck = true;
      // A turn the user started with the limit all but gone was their choice:
      // cutting it at once would leave the chat unusable until the reset.
      if (window.used >= STOP_AT && !isSameWindow(watch.exemptUntil, window.resetsAt)) {
        stop(sessionId, watch, window);
      } else if (!isSameWindow(watch.askedUntil, window.resetsAt) && dependencies.getEvents(sessionId).some((event) => event.kind === 'tool_use')) {
        // A plain answer ends by itself soon; only work in steps is asked.
        ask(sessionId, watch, window);
      }
    }
    if (recheck) recheckLater();
  }

  return {
    handleReport(next: ClaudeUsageReport): void {
      if (closed) return;
      report = { ...next, at: dependencies.now() };
      evaluate();
    },

    /** `attempt` is the number of the continuation this run is, 0 for any other run. */
    handleRunStarted(sessionId: string, attempt = 0): void {
      if (closed) return;
      if (dependencies.getProvider(sessionId) !== 'claude') return;
      const window = currentWindow();
      watches.set(sessionId, {
        startedAt: dependencies.now(),
        isStartKnown: window !== null,
        exemptUntil: window && window.used >= STOP_AT ? window.resetsAt : null,
        askedUntil: null,
        wasSteeredSince: false,
        wasStoppedByUser: false,
        stoppedUntil: null,
        attempt,
      });
      // The user went on themselves, so there is nothing left to continue for them.
      dependencies.cancelContinuations(sessionId);
      // The next report may be long in coming: it is sent when the figures change.
      evaluate();
    },

    /** The user wrote into the running turn, or is stopping it. */
    handleUserAction(sessionId: string, action: 'steered' | 'stopped'): void {
      const watch = watches.get(sessionId);
      if (!watch) return;
      if (action === 'stopped') watch.wasStoppedByUser = true;
      else watch.wasSteeredSince = true;
    },

    handleRunSettled(sessionId: string): void {
      const watch = watches.get(sessionId);
      // A run that replaced the settled one is watched under the same key.
      if (!watch || dependencies.isRunning(sessionId)) return;
      watches.delete(sessionId);
      if (closed || !dependencies.isEnabled()) return;

      const events = dependencies.getEvents(sessionId);
      const reply = lastReply(events);
      const wasAborted = events.some((event) => event.kind === 'complete' && event.aborted === true);
      // The refusal itself, not a reply that words it the same way.
      const hitLimit = reply?.isUsageLimitError === true && isFiveHourLimitRow(reply.content ?? '');
      const stopped = watch.stoppedUntil !== null;
      // Stopped by the user (or by a newer turn), even after being asked: leave it stopped.
      if (watch.wasStoppedByUser || (!stopped && wasAborted)) return;
      // Said to be finished just before the interrupt is finished all the same.
      if (!hitLimit && saysNothingIsLeft(reply?.content ?? '')) return;
      // An interrupted turn was cut short by us, whatever the user wrote into it, so it goes on.
      if (!stopped && !hitLimit && (watch.askedUntil === null || watch.wasSteeredSince)) return;

      // The window the work was paused in: the newest report may already be
      // about the next one. Only a refusal is about the newest.
      const resetsAt = hitLimit
        ? report?.fiveHourResetsAt ?? null
        : watch.stoppedUntil ?? watch.askedUntil;
      const now = dependencies.now();
      // A refusal under a window that has already reset means the figures are old.
      if (!report || report.creditsCoverOverage || resetsAt === null || (hitLimit && resetsAt <= now)) {
        dependencies.log(`[UsageLimitPause] ${sessionId}: paused, but the reset time is unknown`);
        return;
      }
      if (report.weeklyUsed !== null && report.weeklyUsed >= STOP_AT) {
        dependencies.log(`[UsageLimitPause] ${sessionId}: not continuing, the weekly limit is used up`);
        return;
      }
      if (watch.attempt >= MAX_CONTINUATIONS) {
        dependencies.log(`[UsageLimitPause] ${sessionId}: not continuing after ${MAX_CONTINUATIONS} continuations in a row`);
        return;
      }

      dependencies.scheduleContinuation({
        sessionId,
        content: pauseTexts(dependencies.getLanguage()).resume,
        at: Math.max(now, resetsAt + RESUME_MARGIN_MS),
        attempt: watch.attempt + 1,
      });
      dependencies.log(`[UsageLimitPause] ${sessionId}: paused until ${new Date(resetsAt).toISOString()}`);
    },

    /** Stops acting (server shutdown). Scheduled continuations stay. */
    close(): void {
      closed = true;
      if (recheckTimer !== null) dependencies.clearTimer(recheckTimer);
      recheckTimer = null;
      watches.clear();
    },
  };
}

function readPreferences(): Record<string, unknown> {
  const userId = userDb.getFirstUser()?.id;
  return userId === undefined ? {} : userPreferencesDb.getPreferences(userId);
}

function isEnabledInUiPreferences(): boolean {
  const uiPreferences = readPreferences().uiPreferences;
  if (!uiPreferences || typeof uiPreferences !== 'object') return false;
  const value = (uiPreferences as Record<string, unknown>).usageLimitPause;
  return value === true || value === 'true';
}

let service: ReturnType<typeof createUsageLimitPauseService> | null = null;
let unsubscribers: Array<() => void> = [];

/**
 * Starts pausing Claude work at the five-hour limit. Called by the server
 * entrypoint before the scheduled-message dispatcher starts: on a settled run
 * the continuation has to exist before the dispatcher decides whether the
 * session's queued message may go.
 */
export function initializeUsageLimitPause(runtime: ProviderRuntimeGateway): void {
  if (service) return;
  service = createUsageLimitPauseService({
    now: () => Date.now(),
    setTimer: (run, delayMs) => {
      const timer = setTimeout(run, delayMs);
      timer.unref?.();
      return timer;
    },
    clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    isEnabled: isEnabledInUiPreferences,
    getLanguage: () => readPreferences().userLanguage,
    getProvider: (sessionId) => sessionsDb.getSessionById(sessionId)?.provider ?? null,
    isRunning: (sessionId) => chatRunRegistry.isProcessing(sessionId),
    getEvents: (sessionId) => chatRunRegistry.getRun(sessionId)?.events ?? [],
    steer: async (sessionId, content) => {
      const run = chatRunRegistry.getRun(sessionId);
      return run?.status === 'running'
        ? runtime.steer(run.provider as LLMProvider, sessionId, content, { images: [], files: [], messageId: randomUUID() })
        : false;
    },
    stop: async (sessionId) => {
      const run = chatRunRegistry.getRun(sessionId);
      if (!run || run.status !== 'running') return false;
      // As `chat.abort` does, except that a run that could not be stopped is
      // left running for the next check.
      if (!await runtime.abort(run.provider, sessionId)) return false;
      chatRunRegistry.completeRunIfCurrent(run, { exitCode: 0, aborted: true });
      return true;
    },
    scheduleContinuation: ({ sessionId, content, at, attempt }) => {
      const userId = userDb.getFirstUser()?.id;
      const session = sessionsDb.getSessionById(sessionId);
      if (userId === undefined || !session) return;
      // What the composer sends with every turn, tool permissions included:
      // nobody may be there to answer a prompt they would have avoided.
      const toolsSettings = readPreferences().claudePermissions;
      scheduledMessagesService.schedule({
        userId,
        sessionId,
        content,
        scheduledFor: new Date(at).toISOString(),
        options: {
          ...(session.model ? { model: session.model } : {}),
          ...(session.effort ? { effort: session.effort } : {}),
          ...(session.permission_mode ? { permissionMode: session.permission_mode } : {}),
          ...(toolsSettings && typeof toolsSettings === 'object' ? { toolsSettings } : {}),
          [USAGE_LIMIT_PAUSE_OPTION]: { attempt },
        },
      });
    },
    cancelContinuations: cancelPendingPauses,
    log: (message) => console.log(message),
  });
  unsubscribers = [
    claudeUsageLimitService.onReport((next) => service?.handleReport(next)),
    onRunStarted((sessionId, attempt) => service?.handleRunStarted(sessionId, attempt)),
    onRunUserAction((sessionId, action) => service?.handleUserAction(sessionId, action)),
    onRunSettled((sessionId) => service?.handleRunSettled(sessionId)),
  ];
}

/** Stops pausing. Used by the server entrypoint on shutdown. */
export function closeUsageLimitPause(): void {
  for (const unsubscribe of unsubscribers) unsubscribe();
  unsubscribers = [];
  service?.close();
  service = null;
}
