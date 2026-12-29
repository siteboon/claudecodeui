/**
 * Side-question fork tracking for kilo, confirmed ids and the pending window
 * before an id is known.
 *
 * A side question's `session.fork` creates the forked session row with
 * `agent` left `NULL` — kilo sets it asynchronously, in practice well before
 * the fork's first event but not provably before it — and keeps reusing the
 * parent's own title with a `(fork #N)` suffix; a title passed to the fork is
 * ignored (both verified live against OpenCode 1.18.30, 2026-10-27, whose
 * fork behavior Kilo's fork inherits). So before the fork's id is read off
 * the SDK's own response, the only marker available is (directory, a start
 * time taken just before the fork is requested, that title suffix):
 * `registerPending`/`listPending` hand that marker to the synchronizer's SQL
 * exclusion, so a fork never becomes a sidebar session even in the window
 * before its id is registered.
 */
type PendingKiloSideQuestionFork = {
  directory: string;
  startedAt: number;
};

function createKiloSideQuestionForkRegistry() {
  const ids = new Set<string>();
  const pending = new Map<symbol, PendingKiloSideQuestionFork>();

  return {
    add(id: string): void {
      ids.add(id);
    },
    delete(id: string): void {
      ids.delete(id);
    },
    has(id: string): boolean {
      return ids.has(id);
    },
    /** A snapshot of the registered ids, for the synchronizer's SQL exclusion. */
    list(): string[] {
      return Array.from(ids);
    },
    /**
     * Marks a fork about to be spawned, before its id can be read off any
     * event. Returns a token `clearPending` removes once the id is known (or
     * the run ends without one ever arriving).
     */
    registerPending(directory: string, startedAt: number): symbol {
      const token = Symbol('kilo-side-question-pending-fork');
      pending.set(token, { directory, startedAt });
      return token;
    },
    clearPending(token: symbol): void {
      pending.delete(token);
    },
    /** A snapshot of the pending windows, for the synchronizer's SQL exclusion. */
    listPending(): PendingKiloSideQuestionFork[] {
      return Array.from(pending.values());
    },
  };
}

// Consumed by kilo-runtime.provider.ts, which registers a pending fork before
// forking the session over the SDK, confirms it with an id once `session.fork`
// returns one (or clears it unconfirmed on an early exit), and by the Kilo
// session synchronizer (later wave), which excludes both the pending window
// and the confirmed ids from the sidebar in its SQL.
export const kiloSideQuestionForks = createKiloSideQuestionForkRegistry();
