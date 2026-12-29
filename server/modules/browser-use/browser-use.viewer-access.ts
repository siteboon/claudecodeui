import { createHash, randomUUID } from 'node:crypto';

type ViewerAccessOptions = {
  ticketTtlMs: number;
  grantTtlMs: number;
  now?: () => number;
};

type ViewerAccessEntry = {
  tickets: Map<string, number>;
  grants: Map<string, number>;
};

// Secrets are stored and looked up by digest, so a lookup reveals nothing about a stored value.
function digest(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

function pruneExpired(expiries: Map<string, number>, now: number): void {
  for (const [key, expiresAt] of expiries) {
    if (expiresAt <= now) {
      expiries.delete(key);
    }
  }
}

/**
 * Keeps the credentials of the live viewer, used by browser-use.service.ts.
 *
 * A ticket travels in a URL, so it is short-lived and works once. Opening the viewer swaps it
 * for a grant, which only ever travels in an HttpOnly cookie. A session can hold several
 * grants, so opening the viewer on a phone does not end the one on a laptop.
 */
export function createViewerAccess({ ticketTtlMs, grantTtlMs, now = Date.now }: ViewerAccessOptions) {
  const entries = new Map<string, ViewerAccessEntry>();

  function issue(sessionId: string, kind: keyof ViewerAccessEntry, ttlMs: number): string {
    const entry = entries.get(sessionId) ?? { tickets: new Map(), grants: new Map() };
    entries.set(sessionId, entry);
    pruneExpired(entry[kind], now());
    const secret = randomUUID();
    entry[kind].set(digest(secret), now() + ttlMs);
    return secret;
  }

  return {
    issueTicket(sessionId: string): string {
      return issue(sessionId, 'tickets', ticketTtlMs);
    },

    /** Returns the grant for the viewer cookie, or null when the ticket is unknown, used or expired. */
    redeemTicket(sessionId: string, ticket: string): string | null {
      const tickets = entries.get(sessionId)?.tickets;
      const key = digest(ticket);
      const expiresAt = tickets?.get(key);
      tickets?.delete(key);
      if (expiresAt === undefined || expiresAt <= now()) {
        return null;
      }
      return issue(sessionId, 'grants', grantTtlMs);
    },

    hasGrant(sessionId: string, grant: string): boolean {
      const expiresAt = entries.get(sessionId)?.grants.get(digest(grant));
      return expiresAt !== undefined && expiresAt > now();
    },

    revokeSession(sessionId: string): void {
      entries.delete(sessionId);
    },
  };
}
