/**
 * The server's clock, as seen from this browser.
 *
 * The chat transcript is one list sorted by time, built from two clocks:
 * saved rows are stamped by the machine running CloudCLI, and rows the browser
 * creates itself (a message just sent, a reply while it streams) by the
 * browser. When the two clocks disagree, the browser's rows land in the wrong
 * place, and a sent message is no longer recognised as the same message once
 * its saved copy arrives, so it shows twice (#1195).
 *
 * The chat socket's subscribe acknowledgement carries the server's time at the
 * moment it was sent. The difference to the browser's time on arrival is the
 * offset (plus the trip, a fraction of a second). Rows the browser creates are
 * stamped through this module so both kinds share the server's timeline.
 */

/**
 * Offsets smaller than this are treated as "in sync". The measurement includes
 * the time the acknowledgement spent on the wire, so a small value says more
 * about the network than about either clock.
 */
const IN_SYNC_TOLERANCE_MS = 2_000;

/**
 * How far the browser's clock runs ahead of the server's, in milliseconds
 * (negative when it runs behind). Zero until measured, and while the clocks
 * agree within the tolerance.
 */
let browserAheadMs = 0;

/**
 * Records the server's time from a frame the server stamped as it sent it.
 * Used by the chat socket handler for every subscribe acknowledgement, so the
 * offset follows a clock that is corrected while the page is open.
 */
export function noteServerTime(serverTimestamp: unknown, receivedAtMs: number = Date.now()): void {
  const serverTimeMs = typeof serverTimestamp === 'number'
    ? serverTimestamp
    : typeof serverTimestamp === 'string'
      ? Date.parse(serverTimestamp)
      : Number.NaN;
  if (!Number.isFinite(serverTimeMs) || !Number.isFinite(receivedAtMs)) {
    return;
  }

  const measuredAheadMs = receivedAtMs - serverTimeMs;
  browserAheadMs = Math.abs(measuredAheadMs) <= IN_SYNC_TOLERANCE_MS ? 0 : measuredAheadMs;
}

/**
 * Converts a time read from the browser's clock to the server's timeline.
 * Used by the chat hooks for the time a composer-created row carries.
 */
export function toServerTimeMs(browserTimeMs: number): number {
  return browserTimeMs - browserAheadMs;
}

/**
 * The current time on the server's timeline, as an ISO string. Used by the
 * chat hooks and the session store for rows the browser creates itself.
 */
export function serverNowIso(): string {
  return new Date(toServerTimeMs(Date.now())).toISOString();
}

/** Forgets the measured offset. Used by tests to start from an unmeasured clock. */
export function resetServerClock(): void {
  browserAheadMs = 0;
}
