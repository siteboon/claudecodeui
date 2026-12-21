/**
 * The newest prompt suggestion Claude made for each app session.
 *
 * Claude Code predicts the user's next prompt after a turn (the terminal shows
 * it greyed out in the input). The suggestion reaches open clients live, but a
 * reader who closed the page before it arrived, or who opens the session on
 * another device, still needs it, so the last one is kept here until the next
 * turn of that session starts or the reader dismisses it. It lives in memory:
 * a suggestion is only useful right after its turn, and a restart losing it
 * costs nothing.
 */
type StoredPromptSuggestion = { text: string; createdAt: string };

/** What open clients are told when a session's suggestion stops being valid. */
type PromptSuggestionInvalidation = {
  kind: 'prompt_suggestion';
  sessionId: string;
  content: null;
  provider: 'claude';
};

// Bounds the map for a long-running server; the oldest suggestions go first.

// Loaded on first use, not at import: the Claude runtime imports this file,
// and the websocket module's barrel loads the provider registry, so a static
// import would close a cycle while the registry is still initializing.
function broadcastInvalidation(event: PromptSuggestionInvalidation): void {
  void import('@/modules/websocket/index.js')
    .then(({ broadcastToConnectedClients }) => broadcastToConnectedClients(JSON.stringify(event)))
    .catch((error: unknown) => {
      console.warn('[PromptSuggestions] Could not notify clients:', error instanceof Error ? error.message : String(error));
    });
}
const MAX_STORED_SUGGESTIONS = 500;

/**
 * Builds the store. Used for the process-wide `promptSuggestionsService`
 * below, and by the providers module's tests with their own `notify`.
 */
export function createPromptSuggestionsService(
  // Every connected client, not only the ones watching a run: a tab that
  // holds a suggestion may not be subscribed to the turn that makes it stale.
  notify: (event: PromptSuggestionInvalidation) => void = broadcastInvalidation,
) {
  const suggestions = new Map<string, StoredPromptSuggestion>();
  // Sessions whose finished turn is still waiting for its suggestion, so a
  // reader who opens one in that window knows to ask again. The value names
  // the run that waits: an older run ending late must not end a newer wait.
  const pending = new Map<string, symbol>();
  // The newest turn of each session. A suggestion belongs to the turn that
  // asked for it: an older run whose suggestion arrives after a newer turn
  // started must not replace (or announce) anything.
  const turns = new Map<string, symbol>();

  const service = {
    /**
     * A new turn of the session starts: its last suggestion is stale and is
     * cleared. Returns the turn, which its run passes to `set` and
     * `isCurrentTurn`.
     */
    startTurn(sessionId: string): symbol {
      const turn = Symbol(sessionId);
      if (!sessionId) return turn;
      service.clear(sessionId);
      turns.delete(sessionId);
      turns.set(sessionId, turn);
      while (turns.size > MAX_STORED_SUGGESTIONS) {
        const oldest = turns.keys().next().value;
        if (oldest === undefined) break;
        turns.delete(oldest);
      }
      return turn;
    },

    /** Whether `turn` is still the session's newest turn. */
    isCurrentTurn(sessionId: string, turn: symbol): boolean {
      return turns.get(sessionId) === turn;
    },

    /**
     * Remembers `text` as the session's suggestion; blank text is ignored, and
     * so is a suggestion from a turn that is no longer the newest. Returns
     * whether it was kept. The run that waited for it ends its wait itself
     * (`clearPending`).
     */
    set(sessionId: string, text: string, turn?: symbol): boolean {
      const trimmed = text.trim();
      if (!sessionId || !trimmed) {
        return false;
      }
      if (turn && turns.get(sessionId) !== turn) {
        return false;
      }
      // Re-inserting moves the session to the end, so the eviction below drops
      // the sessions that went longest without a suggestion.
      suggestions.delete(sessionId);
      suggestions.set(sessionId, { text: trimmed, createdAt: new Date().toISOString() });
      while (suggestions.size > MAX_STORED_SUGGESTIONS) {
        const oldest = suggestions.keys().next().value;
        if (oldest === undefined) break;
        suggestions.delete(oldest);
        // A tab still offering it would otherwise keep it past the next turn,
        // whose `clear` finds nothing to announce.
        notify({ kind: 'prompt_suggestion', sessionId: oldest, content: null, provider: 'claude' });
      }
      return true;
    },

    /** The session's current suggestion, or null when there is none. */
    get(sessionId: string): string | null {
      return suggestions.get(sessionId)?.text ?? null;
    },

    /**
     * Marks the session as waiting for a suggestion (its turn just ended);
     * returns the wait, which only its own run passes to `clearPending`.
     */
    markPending(sessionId: string): symbol {
      const wait = Symbol(sessionId);
      if (sessionId) pending.set(sessionId, wait);
      return wait;
    },

    /** The run's wait is over; a newer run's wait for the session stays. */
    clearPending(sessionId: string, wait: symbol): void {
      if (pending.get(sessionId) === wait) pending.delete(sessionId);
    },

    /** Whether a suggestion for the session may still arrive. */
    isPending(sessionId: string): boolean {
      return pending.has(sessionId);
    },

    /**
     * Forgets the session's suggestion (a new turn started, or the reader
     * dismissed it) and tells every open client so; returns whether there
     * was one. With `expected`, only that suggestion is dismissed: a dismissal
     * that reaches the server after a newer suggestion arrived leaves the
     * newer one.
     */
    clear(sessionId: string, expected?: string): boolean {
      if (expected !== undefined && suggestions.get(sessionId)?.text !== expected.trim()) {
        return false;
      }
      pending.delete(sessionId);
      const existed = suggestions.delete(sessionId);
      if (existed) {
        notify({ kind: 'prompt_suggestion', sessionId, content: null, provider: 'claude' });
      }
      return existed;
    },
  };
  return service;
}

/**
 * Used by the Claude runtime (stores a suggestion when it arrives, marks the
 * wait for one, and clears the session's last one when a new turn starts) and
 * by `provider.routes.ts` (reads it when a session opens and clears it when the
 * reader dismisses it).
 */
export const promptSuggestionsService = createPromptSuggestionsService();
