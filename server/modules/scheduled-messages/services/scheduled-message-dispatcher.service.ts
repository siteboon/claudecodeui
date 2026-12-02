import { randomUUID } from 'node:crypto';

import { scheduledMessagesDb, sessionDraftsDb, sessionsDb } from '@/modules/database/index.js';
import type { QueuedSessionMessageRecord, ScheduledMessageRow } from '@/modules/database/index.js';
import { announceScheduledMessagesChanged } from '@/modules/scheduled-messages/services/scheduled-messages.service.js';
import { chatRunRegistry, onRunSettled, runDetachedChatTurn } from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import type { LLMProvider } from '@/shared/types.js';
import { readQueuedChatMessage } from '@/shared/utils.js';

/**
 * How often due messages are looked for.
 *
 * A minute is the granularity the composer offers, and a claim is indexed on
 * `(status, scheduled_for)`, so the poll is one cheap query. Anything finer
 * would buy precision nobody asked for.
 *
 * Queued messages do not wait for this: they are also dispatched the moment
 * the run that blocked them settles (see `unsubscribeRunSettled` below). The
 * poll remains their safety net for the cases no run-settled event covers —
 * a message queued while nothing was running, or one left behind by a server
 * restart.
 */
const POLL_INTERVAL_MS = 30_000;

let pollTimer: ReturnType<typeof setInterval> | null = null;
let unsubscribeRunSettled: (() => void) | null = null;
/**
 * Sessions whose scheduled sends are still going, from this pass or an
 * earlier one. Their next due rows stay pending (and keep their banner) until
 * those sends finish, so they neither overtake nor interrupt them.
 */
const sessionsSending = new Set<string>();

/**
 * Minutes between progress check-ins, from SESSION_CHECK_IN_MINUTES (default 30).
 * Capped at 35791 minutes, because setInterval turns a longer delay into 1 ms.
 */
const CHECK_IN_MINUTES = Math.min(35_791, Math.max(1, Number(process.env.SESSION_CHECK_IN_MINUTES) || 30));
const CHECK_IN_PROMPT = `Progress check-in (sent every ${CHECK_IN_MINUTES} min): in a few lines, report what you did since the last check-in, what is running now and what comes next. Then carry on with your task.`;
let checkInTimer: ReturnType<typeof setInterval> | null = null;

function readOptions(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

async function sendClaimedQueuedMessage(
  candidate: QueuedSessionMessageRecord,
  runtime: ProviderRuntimeGateway,
): Promise<void> {
  const message = readQueuedChatMessage(candidate.queuedMessage);
  if (!message) {
    sessionDraftsDb.deleteEmptyDraft(candidate.userId, candidate.sessionId);
    return;
  }

  const result = await runDetachedChatTurn(
    {
      sessionId: candidate.sessionId,
      userId: candidate.userId,
      content: message.content,
      options: { ...message.options, attachments: message.attachments },
    },
    { runtime },
  );

  // The registry check and run reservation are separate operations. If a run
  // wins that tiny race, put the turn back so the next poll tries again.
  if (!result.started && result.error === 'A run was already in progress for this session.') {
    sessionDraftsDb.restoreQueuedMessage(candidate);
    return;
  }
  sessionDraftsDb.deleteEmptyDraft(candidate.userId, candidate.sessionId);
}

/**
 * Whether a queued turn has to keep waiting for the session.
 *
 * A turn that ends with background work still going (a backgrounded command,
 * agent or workflow) is marked completed, but its CLI process stays open so
 * that work can report back. A new turn replaces that process and stops the
 * work, which is why the composer asks before an interactive send. A queued
 * turn was promised to go "when this finishes", so it waits for that work too.
 */
function isSessionBusy(sessionId: string, runtime: ProviderRuntimeGateway): boolean {
  // sessionsSending too: a scheduled turn can complete before its send settles,
  // and the session's next due row would then interrupt this queued turn.
  return chatRunRegistry.isProcessing(sessionId) || runtime.hasBackgroundWork(sessionId) || sessionsSending.has(sessionId);
}

/**
 * Sends every persisted queued turn whose session is currently idle.
 *
 * With a `sessionId`, only that session's queued turn is looked at: a run that
 * settles can only have unblocked its own session.
 */
export async function dispatchQueuedMessages(
  runtime: ProviderRuntimeGateway,
  sessionId?: string,
): Promise<number> {
  const candidates = sessionDraftsDb.listQueuedMessages(sessionId);
  let claimed = 0;

  await Promise.all(candidates.map(async (candidate) => {
    if (isSessionBusy(candidate.sessionId, runtime)) {
      return;
    }
    if (!sessionDraftsDb.claimQueuedMessage(candidate)) {
      return;
    }
    claimed += 1;
    await sendClaimedQueuedMessage(candidate, runtime);
  }));

  return claimed;
}

/** Records why a claimed message did not go, and shows it on its session's banner. */
function recordFailure(row: ScheduledMessageRow, reason: string): void {
  scheduledMessagesDb.markFailed(row.id, reason);
  announceScheduledMessagesChanged(row.session_id);
}

async function sendClaimedMessage(
  row: ScheduledMessageRow,
  runtime: ProviderRuntimeGateway,
): Promise<void> {
  try {
    const result = await runDetachedChatTurn(
      {
        sessionId: row.session_id,
        userId: row.user_id,
        content: row.content,
        options: readOptions(row.options),
        // The user picked this time on purpose; a run that happens to be going
        // is aborted so the scheduled message lands when it was due, instead
        // of being recorded as "not sent — session was busy".
        interruptActiveRun: true,
      },
      { runtime },
    );

    // Recorded rather than retried, and recorded whether the run never started
    // (deleted session, unavailable provider) or started and then failed.
    // Silently dropping a message the user scheduled is worse than telling
    // them it did not go.
    if (!result.started || result.error) {
      recordFailure(row, result.error ?? 'The session was unavailable when this was due.');
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordFailure(row, message);
  }
}

/**
 * Sends every message whose time has come and returns how many it handled.
 *
 * Exported so a test can drive one pass without waiting on the timer.
 */
export async function dispatchDueScheduledMessages(
  runtime: ProviderRuntimeGateway,
  now: Date = new Date(),
): Promise<number> {
  // Claimed before any of them runs, so a long turn cannot let the next poll
  // pick the same message up again.
  const due = scheduledMessagesDb.claimDue(now, sessionsSending);
  if (due.length === 0) {
    return 0;
  }

  // The claim already recorded them as sent, so their banners come down now,
  // as the turns start, rather than once the last turn has finished.
  for (const sessionId of new Set(due.map((row) => row.session_id))) {
    announceScheduledMessagesChanged(sessionId);
  }

  // Sessions side by side, since a turn can stay open a long time (see
  // runDispatchPass). A session's rows that were due at `now` go one after
  // another in this pass, each claimed only when the earlier send ends, so
  // none is recorded as sent while it still waits and no poll gap opens
  // between them. A turn the user starts meanwhile is still interrupted, as
  // any scheduled send interrupts the active run.
  // shortcut: a session's next row waits for the whole earlier send, background work included (the runtime ends that hold after 30 idle minutes); interrupt instead if timeliness matters more.
  let sent = 0;
  await Promise.all(due.map(async (first) => {
    const sessionId = first.session_id;
    sessionsSending.add(sessionId);
    try {
      let row: ScheduledMessageRow | null = first;
      while (row) {
        await sendClaimedMessage(row, runtime);
        sent += 1;
        row = scheduledMessagesDb.claimNextDue(sessionId, now);
        if (row) announceScheduledMessagesChanged(sessionId);
      }
    } catch (error) {
      logPassFailure(error);
    } finally {
      sessionsSending.delete(sessionId);
      // A run that settled while this session's sends were going was skipped
      // by the run-settled listener (isSessionBusy), so the queued turn it
      // unblocked goes now instead of waiting for the next poll.
      if (unsubscribeRunSettled) {
        void dispatchQueuedMessages(runtime, sessionId).catch(logPassFailure);
      }
    }
  }));

  return sent;
}

/**
 * Sends the progress check-in to every session marked for it, and returns how
 * many it reached. Exported so a test can drive one round without the timer.
 */
export async function dispatchSessionCheckIns(runtime: ProviderRuntimeGateway): Promise<number> {
  let reached = 0;
  await Promise.all(sessionsDb.listCheckInSessions().map(async (session) => {
    const sessionId = session.session_id;
    if (chatRunRegistry.getRun(sessionId)?.status === 'running' || runtime.hasBackgroundWork(sessionId)) {
      // A turn is going, or background work holds the process open: the
      // check-in goes into that process (between two tool calls, or as a
      // follow-up turn), because a new turn would replace it and stop the work.
      const steered = await runtime.steer(session.provider as LLMProvider, sessionId, CHECK_IN_PROMPT, {
        images: [],
        files: [],
        messageId: randomUUID(),
      });
      if (steered) reached += 1;
    } else if (!isSessionBusy(sessionId, runtime)) {
      // Idle, or its process has exited: a new turn wakes it, with the model,
      // effort and permission mode it last ran with.
      const result = await runDetachedChatTurn({
        sessionId,
        userId: session.check_in_user_id,
        content: CHECK_IN_PROMPT,
        options: {
          model: session.model ?? undefined,
          effort: session.effort ?? undefined,
          permissionMode: session.permission_mode ?? undefined,
        },
      }, { runtime });
      if (result.started) reached += 1;
    }
    // Otherwise a scheduled send for the session is still going: next round.
  }));
  return reached;
}

function logPassFailure(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error('[ScheduledMessages] Dispatch pass failed', { error: message });
}

/**
 * One poll's work. A send waits for its whole turn, and a Claude turn that
 * leaves background work running (a Monitor, say) stays open until that work
 * reports back, so passes must not wait on each other: claims are
 * transactional, and a queued turn skips a session that is still busy.
 *
 * Exported so a test can drive overlapping passes.
 */
export function runDispatchPass(runtime: ProviderRuntimeGateway): Promise<void> {
  return Promise.all([
    // First, so a due send that starts a run at once has registered it before
    // the queued pass checks whether that session is busy.
    dispatchDueScheduledMessages(runtime).catch(logPassFailure),
    dispatchQueuedMessages(runtime).catch(logPassFailure),
  ]).then(() => undefined);
}

/**
 * Starts the poll that sends scheduled messages.
 *
 * The schedule lives in the database, so a message stays scheduled across a
 * restart and one that came due while the server was down is sent on the first
 * poll after it comes back, rather than being skipped.
 */
export function initializeScheduledMessageDispatcher(runtime: ProviderRuntimeGateway): void {
  if (pollTimer) {
    return;
  }

  const poll = () => {
    void runDispatchPass(runtime);
  };

  pollTimer = setInterval(poll, POLL_INTERVAL_MS);
  // Never keep the process alive just to poll for scheduled messages.
  pollTimer.unref?.();

  checkInTimer = setInterval(() => {
    void dispatchSessionCheckIns(runtime).catch(logPassFailure);
  }, CHECK_IN_MINUTES * 60_000);
  checkInTimer.unref?.();

  // A message queued during a turn is sent as soon as that turn ends. Without
  // this the only sender is the poll above, so the user watches an idle
  // session for up to POLL_INTERVAL_MS before their queued turn starts — the
  // frontend deliberately does not send it ("the VPS dispatcher owns sending",
  // useChatComposerState.ts). `dispatchQueuedMessages` re-checks `isSessionBusy`
  // (which also covers a session whose scheduled sends are still going) and
  // claims transactionally, so racing with the poll is harmless. Scoped to
  // the settled session, so several runs ending together do not each rescan
  // every queued turn.
  unsubscribeRunSettled = onRunSettled((appSessionId) => {
    void dispatchQueuedMessages(runtime, appSessionId).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ScheduledMessages] Run-settled dispatch failed', { error: message });
    });
  });

  // Catch up on anything that came due while the server was not running.
  poll();
}

export function closeScheduledMessageDispatcher(): void {
  if (unsubscribeRunSettled) {
    unsubscribeRunSettled();
    unsubscribeRunSettled = null;
  }
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (checkInTimer) {
    clearInterval(checkInTimer);
    checkInTimer = null;
  }
}
