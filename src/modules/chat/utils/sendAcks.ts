/**
 * Sends waiting for the server's `chat_send_received`.
 *
 * Used by useChatComposerState (arms a wait for each send) and
 * useChatRealtimeHandlers (settles it when the confirmation arrives). A phone
 * that loses its network keeps the socket "open" for a while, and a frame sent
 * into it is gone without an error; the missing confirmation is the only sign.
 */
const pending = new Map<string, ReturnType<typeof setTimeout>>();

/** What to do about a send that was given up on, once its fate is known. */
type OverdueSend = {
  /** The confirmation came after all (a slow network, not a lost one). */
  onConfirmed: () => void;
  /** Nobody will wait for it any more: let go of what was kept to repeat it. */
  onForgotten: () => void;
};

/** Oldest first. The callbacks hold the send's text and files, so the wait is bounded in time and number. */
const overdue = new Map<string, OverdueSend & { timer: ReturnType<typeof setTimeout> }>();
const MAX_OVERDUE_SENDS = 20;
/** Long enough for a phone to get its network back. */
export const OVERDUE_SEND_TTL_MS = 10 * 60 * 1000;

/** How long a send may go unconfirmed before the composer says so. */
export const SEND_ACK_TIMEOUT_MS = 8000;

export function createClientRequestId(): string {
  return `send-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function takeOverdue(id: string): OverdueSend | undefined {
  const send = overdue.get(id);
  clearTimeout(send?.timer);
  overdue.delete(id);
  return send;
}

/**
 * Calls `onTimeout` unless `confirmSendAck(id)` comes first. What it returns
 * is told what became of the send: confirmed late, or forgotten.
 */
export function expectSendAck(id: string, onTimeout: () => OverdueSend | void, timeoutMs = SEND_ACK_TIMEOUT_MS): void {
  // The same id again is a repeat of that send: the earlier wait is over.
  clearTimeout(pending.get(id));
  takeOverdue(id);
  pending.set(id, setTimeout(() => {
    pending.delete(id);
    const send = onTimeout();
    if (!send) return;
    overdue.set(id, { ...send, timer: setTimeout(() => takeOverdue(id)?.onForgotten(), OVERDUE_SEND_TTL_MS) });
    if (overdue.size > MAX_OVERDUE_SENDS) {
      takeOverdue(overdue.keys().next().value as string)?.onForgotten();
    }
  }, timeoutMs));
}

export function confirmSendAck(id: unknown): void {
  if (typeof id !== 'string') return;
  clearTimeout(pending.get(id));
  pending.delete(id);
  takeOverdue(id)?.onConfirmed();
}
