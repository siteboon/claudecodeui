import { sessionsDb } from '@/modules/database/index.js';
import { ChatSessionWriter } from '@/modules/websocket/services/chat-session-writer.service.js';
import { broadcastSessionUpserted } from '@/modules/websocket/services/session-upsert-broadcast.service.js';
import type {
  LLMProvider,
  NormalizedMessage,
  RealtimeClientConnection,
} from '@/shared/types.js';

type ChatRunStatus = 'running' | 'completed';

/**
 * One live (or recently finished) provider run for a single app session.
 *
 * State notes — why each mutable field is essential:
 * - `providerSessionId`: the provider-native id captured mid-run. The abort
 *   handler needs it to address the provider runtime, and the DB mapping is
 *   written from it so history/resume work after the run.
 * - `status`: drives `chat_subscribed.isProcessing`, prevents double sends
 *   into the same session, and guards the synthetic-complete fallback in the
 *   chat handler (only emitted when a runtime died without completing).
 * - `lastSeq` / `events`: the per-run event log. Every live event gets a
 *   monotonically increasing `seq` and is buffered so a reconnecting client
 *   can replay exactly the events it missed via `chat.subscribe`.
 */
type ChatRun = {
  appSessionId: string;
  provider: LLMProvider;
  providerSessionId: string | null;
  /**
   * Set when this run replaces the session's provider session instead of
   * continuing it (an edit of the very first prompt). The row moves only once
   * the new session announces itself, so a run that dies first leaves the
   * conversation where it was.
   */
  replacesProviderSession: boolean;
  status: ChatRunStatus;
  lastSeq: number;
  events: NormalizedMessage[];
  writer: ChatSessionWriter;
  startedAt: number;
  completedAt: number | null;
};

type DrainWaiter = {
  resolve: (drained: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
};

/**
 * How long a completed run stays available for replay. Covers the window
 * between a run finishing and the client refreshing history over REST (for
 * example when the browser tab was asleep while the run completed).
 */
const COMPLETED_RUN_RETENTION_MS = 5 * 60 * 1000;

/**
 * Upper bound on buffered events per run so a very long tool-heavy run cannot
 * grow memory unbounded. When exceeded, the oldest events are dropped, streamed
 * pieces before anything else. A reconnecting client whose `lastSeq` predates
 * the buffer falls back to a REST history refresh, which is always the
 * authoritative source.
 */
const MAX_BUFFERED_EVENTS_PER_RUN = 5000;
// Larger delays overflow Node's timer and become a 1ms timeout.
const MAX_DRAIN_TIMEOUT_MS = 2_147_483_647;

/**
 * Active and recently-completed runs keyed by app session id.
 *
 * This map is the single in-memory source of truth for "is something running
 * for this session" — the chat websocket handler, abort path, and subscribe
 * path all consult it instead of asking each provider runtime individually.
 */
const runs = new Map<string, ChatRun>();
// An accepted interrupt must keep shutdown waiting while its old run is
// stopping, even if that run completes before its replacement is registered.
const pendingAdmissions = new Map<symbol, string>();
// Agent requests also own setup and GitHub work outside their provider turn.
const pendingRequestWork = new Set<symbol>();
let isDraining = false;
const drainWaiters = new Set<DrainWaiter>();

function hasRunningRuns(): boolean {
  return pendingRequestWork.size > 0 || pendingAdmissions.size > 0
    || Array.from(runs.values()).some((run) => run.status === 'running');
}

function resolveDrainWaitersIfIdle(): void {
  if (hasRunningRuns()) {
    return;
  }

  for (const waiter of drainWaiters) {
    clearTimeout(waiter.timer);
    waiter.resolve(true);
  }
  drainWaiters.clear();
}

/**
 * Answers whether a completed run must stay registered a while longer. Set by
 * the composition root to the provider runtimes' background-work check: a
 * session whose turn ended but whose agents, workflows or commands are still
 * running keeps sending live events through this run's writer, and a tab that
 * subscribes meanwhile needs the run to attach to.
 */
let retainCompletedRun: (appSessionId: string) => boolean = () => false;

/**
 * Schedules one run's eviction. The timer is bound to the run it was armed
 * for: a later run can take the session's slot while this one's retention —
 * re-armed for as long as the guard holds — is still pending, and firing on
 * the slot alone would evict that newer run early.
 */
function evictRunLater(run: ChatRun): void {
  const timer = setTimeout(() => {
    if (runs.get(run.appSessionId) !== run || run.status !== 'completed') {
      return;
    }
    if (retainCompletedRun(run.appSessionId)) {
      evictRunLater(run);
      return;
    }
    runs.delete(run.appSessionId);
  }, COMPLETED_RUN_RETENTION_MS);

  // Never keep the process alive just to evict a buffered run.
  timer.unref?.();
}

/**
 * Decorates one outbound live event for a run and records it in the event log.
 *
 * Responsibilities:
 * 1. Remap `sessionId` (and `actualSessionId` on `complete`) to the stable
 *    app session id — provider-native ids never leave the backend.
 * 2. Assign the next `seq` so clients can detect/replay gaps.
 * 3. Buffer the event for `chat.subscribe` replay.
 * 4. Flip the run to `completed` when the terminal `complete` event passes by.
 * 5. Forget the streamed pieces of a message once the message itself is in the
 *    log. A replay then brings each finished message once.
 */
function decorateAndRecordEvent(run: ChatRun, message: NormalizedMessage): NormalizedMessage | null {
  // Exactly-one-complete contract: when a run is aborted the chat handler
  // emits the terminal `complete` immediately, but the killed runtime may
  // still emit its own `complete` from its exit handler moments later.
  // Whichever arrives first wins; the duplicate is dropped here.
  if (message.kind === 'complete' && run.status === 'completed') {
    return null;
  }

  run.lastSeq += 1;

  const outbound: NormalizedMessage = {
    ...message,
    sessionId: run.appSessionId,
    seq: run.lastSeq,
  };

  if (message.kind === 'complete') {
    // The provider may report its own id here; the frontend only ever knows
    // the app id, so the "actual" id is by definition the app id as well.
    outbound.actualSessionId = run.appSessionId;
    run.status = 'completed';
    run.completedAt = Date.now();
    evictRunLater(run);
    notifyRunSettled(run.appSessionId);
  }

  if (message.replacesStreamedText) {
    run.events = run.events.filter((event) => event.kind !== 'stream_delta');
  }
  run.events.push(outbound);
  if (run.events.length > MAX_BUFFERED_EVENTS_PER_RUN) {
    // Pieces of the message being written go first, and the one just added
    // last: the finished message brings their text again, and nothing brings
    // back the tool calls and replies before it.
    const oldestPiece = run.events.findIndex((event) => event.kind === 'stream_delta');
    const isReplaceable = oldestPiece >= 0 && oldestPiece < run.events.length - 1;
    run.events.splice(isReplaceable ? oldestPiece : 0, 1);
  }

  if (message.kind === 'complete') {
    resolveDrainWaitersIfIdle();
  }

  return outbound;
}

/**
 * Fired when a run reaches its terminal `complete` and the session goes idle.
 *
 * The queued-message dispatcher subscribes so a message the user queued during
 * a turn is sent as soon as that turn ends, instead of waiting for the next
 * poll. Listeners run on a microtask so a throwing subscriber cannot break the
 * event that settled the run.
 */
const settledListeners = new Set<(appSessionId: string) => void>();

export function onRunSettled(listener: (appSessionId: string) => void): () => void {
  settledListeners.add(listener);
  return () => {
    settledListeners.delete(listener);
  };
}

function notifyRunSettled(appSessionId: string): void {
  for (const listener of settledListeners) {
    queueMicrotask(() => {
      // Unsubscribed between the settle and this microtask: stay quiet.
      if (!settledListeners.has(listener)) {
        return;
      }
      try {
        listener(appSessionId);
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        console.error('[ChatRunRegistry] run-settled listener failed', { error: message });
      }
    });
  }
}

/**
 * Records the provider-native session id for a run and persists the
 * app-id-to-provider-id mapping so history fetches and future resumes can
 * address the provider transcript.
 *
 * Called from the gateway writer when the runtime either calls
 * `setSessionId(...)` or emits its `session_created` event — whichever
 * happens first wins; later calls with the same id are no-ops.
 */
function recordProviderSessionId(run: ChatRun, providerSessionId: string): void {
  if (!providerSessionId || run.providerSessionId === providerSessionId) {
    return;
  }

  run.providerSessionId = providerSessionId;

  try {
    if (run.replacesProviderSession) {
      sessionsDb.replaceProviderSession(run.appSessionId, providerSessionId);
    } else {
      sessionsDb.assignProviderSessionId(run.appSessionId, providerSessionId);
    }
    void broadcastSessionUpserted(run.appSessionId).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ChatRunRegistry] Failed to broadcast canonical session mapping', {
        appSessionId: run.appSessionId,
        providerSessionId,
        error: message,
      });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[ChatRunRegistry] Failed to persist provider session id mapping', {
      appSessionId: run.appSessionId,
      providerSessionId,
      error: message,
    });
  }
}

/**
 * Registry of live provider runs keyed by the stable app session id.
 *
 * The registry is what makes the websocket protocol provider-independent:
 * every run gets a `ChatSessionWriter` that remaps provider-native session
 * ids to the app id, assigns `seq` numbers, and buffers events for replay —
 * regardless of which provider runtime produced them.
 * Consumed by the websocket gateway, scheduled dispatcher, and agent API.
 */
export const chatRunRegistry = {
  /**
   * Keeps the agent API's admitted request in the bounded drain through setup,
   * provider completion, and branch/PR creation. The caller releases it in
   * finally; holding it does not permit a new provider run during shutdown.
   */
  reserveDrainWork(): (() => void) | null {
    if (isDraining) {
      return null;
    }
    const work = Symbol('request');
    pendingRequestWork.add(work);
    return () => {
      pendingRequestWork.delete(work);
      resolveDrainWaitersIfIdle();
    };
  },

  /** Reserves an interrupting turn for the websocket gateway before its asynchronous abort. */
  reserveRunAdmission(appSessionId: string): symbol | null {
    if (isDraining) {
      return null;
    }
    const admission = Symbol(appSessionId);
    pendingAdmissions.set(admission, appSessionId);
    return admission;
  },

  /** Releases a gateway reservation when its interrupt fails or its replacement settles. */
  releaseRunAdmission(admission: symbol): void {
    pendingAdmissions.delete(admission);
    resolveDrainWaitersIfIdle();
  },

  /** Installs the check that keeps a completed run registered while its session still has background work. */
  setRetentionGuard(guard: (appSessionId: string) => boolean): void {
    retainCompletedRun = guard;
  },

  /**
   * Starts tracking a run and returns it, or `null` when a run is already in
   * progress for the session or shutdown draining has begun (callers must
   * reject the send). A turn reserved before its interrupt may finish that
   * handoff during drain; its one-use token cannot admit another session.
   */
  startRun(input: {
    appSessionId: string;
    provider: LLMProvider;
    providerSessionId: string | null;
    /**
     * The socket that asked for this run, or `null` for one nobody is watching
     * — a scheduled message fires with no browser attached. The writer's event
     * buffer still records everything, so a client that subscribes later
     * replays the run from its start.
     */
    connection: RealtimeClientConnection | null;
    userId: string | number | null;
    /** A one-use reservation for this session, acquired before shutdown began. */
    admission?: symbol;
  }): ChatRun | null {
    const hasAdmission = input.admission !== undefined
      && pendingAdmissions.get(input.admission) === input.appSessionId;
    if (isDraining && !hasAdmission) {
      return null;
    }

    const existing = runs.get(input.appSessionId);
    if ((existing && existing.status === 'running')
      || (!hasAdmission && Array.from(pendingAdmissions.values()).includes(input.appSessionId))) {
      return null;
    }

    const run: ChatRun = {
      appSessionId: input.appSessionId,
      provider: input.provider,
      providerSessionId: input.providerSessionId,
      replacesProviderSession: false,
      status: 'running',
      lastSeq: 0,
      events: [],
      writer: null as unknown as ChatSessionWriter,
      startedAt: Date.now(),
      completedAt: null,
    };

    run.writer = new ChatSessionWriter({
      connection: input.connection,
      userId: input.userId,
      provider: input.provider,
      providerSessionId: input.providerSessionId,
      onProviderSessionId: (providerSessionId) => {
        recordProviderSessionId(run, providerSessionId);
      },
      decorateOutboundEvent: (message) => decorateAndRecordEvent(run, message),
    });

    runs.set(input.appSessionId, run);
    if (hasAdmission && input.admission !== undefined) {
      pendingAdmissions.delete(input.admission);
    }
    return run;
  },

  getRun(appSessionId: string): ChatRun | undefined {
    return runs.get(appSessionId);
  },

  isProcessing(appSessionId: string): boolean {
    return runs.get(appSessionId)?.status === 'running';
  },

  isDraining(): boolean {
    return isDraining;
  },

  /**
   * Permanently closes run admission for this process and waits until every
   * active run, previously accepted interrupt, and agent request finishes.
   * The boolean distinguishes a clean drain from the bounded timeout used by
   * server shutdown.
   */
  drain(timeoutMs: number): Promise<boolean> {
    isDraining = true;

    if (!hasRunningRuns()) {
      return Promise.resolve(true);
    }

    const boundedTimeoutMs = Math.min(MAX_DRAIN_TIMEOUT_MS, Math.max(0, timeoutMs));
    if (boundedTimeoutMs === 0) {
      return Promise.resolve(false);
    }

    return new Promise((resolve) => {
      const waiter: DrainWaiter = {
        resolve,
        timer: setTimeout(() => {
          drainWaiters.delete(waiter);
          resolve(false);
        }, boundedTimeoutMs),
      };
      drainWaiters.add(waiter);
    });
  },

  listRunningRuns(): Array<{
    sessionId: string;
    provider: LLMProvider;
    startedAt: number;
    lastSeq: number;
  }> {
    return Array.from(runs.values())
      .filter((run) => run.status === 'running')
      .map((run) => ({
        sessionId: run.appSessionId,
        provider: run.provider,
        startedAt: run.startedAt,
        lastSeq: run.lastSeq,
      }));
  },

  /**
   * Adds a websocket connection to a run's live audience.
   *
   * This is the generic replacement for the Claude-only writer reconnect:
   * after a page refresh the new socket subscribes and immediately starts
   * receiving the still-running stream, for every provider.
   *
   * Subscribing does not take the stream away from sockets that were already
   * watching — a session open in two places stays live in both, and the
   * refreshed tab's abandoned socket is dropped when the next event finds it
   * closed. Replay stays per-connection because each client sends its own
   * `lastSeq` with `chat.subscribe`.
   */
  attachConnection(appSessionId: string, connection: RealtimeClientConnection): boolean {
    const run = runs.get(appSessionId);
    if (!run) {
      return false;
    }

    run.writer.updateWebSocket(connection);
    return true;
  },

  /**
   * Returns buffered events with `seq` greater than `afterSeq` for replay.
   *
   * An empty array with `run.lastSeq > afterSeq` not covered by the buffer
   * means the buffer was truncated; the client should refresh over REST.
   */
  replayEvents(appSessionId: string, afterSeq: number): NormalizedMessage[] {
    const run = runs.get(appSessionId);
    if (!run) {
      return [];
    }

    return run.events.filter((event) => typeof event.seq === 'number' && event.seq > afterSeq);
  },

  /**
   * Emits a synthetic terminal `complete` if (and only if) the run is still
   * marked running. Used when a provider runtime throws or resolves without
   * having produced its own terminal event, and by the abort path.
   */
  completeRun(appSessionId: string, opts: { exitCode: number; aborted?: boolean }): void {
    const run = runs.get(appSessionId);
    if (!run || run.status !== 'running') {
      return;
    }

    run.writer.sendComplete(opts);
  },

  /**
   * Safety-net variant of `completeRun` scoped to one specific run: a no-op
   * unless `run` is still the session's current, running run. A runtime
   * promise can resolve after its own `complete` already streamed AND a new
   * run has replaced it in the registry (a queued message sends within
   * milliseconds of the previous turn ending) — the session-keyed
   * `completeRun` would terminate that newer run.
   */
  completeRunIfCurrent(run: ChatRun, opts: { exitCode: number; aborted?: boolean }): void {
    if (runs.get(run.appSessionId) !== run || run.status !== 'running') {
      return;
    }

    run.writer.sendComplete(opts);
  },

  /**
   * Test-only escape hatch: clears every tracked run.
   */
  clearAll(): void {
    runs.clear();
    pendingAdmissions.clear();
    pendingRequestWork.clear();
    isDraining = false;
    resolveDrainWaitersIfIdle();
  },
};
