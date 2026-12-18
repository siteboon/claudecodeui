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

// Bounds the map for a long-running server; the oldest suggestions go first.
const MAX_STORED_SUGGESTIONS = 500;

const suggestions = new Map<string, StoredPromptSuggestion>();

/**
 * Used by the Claude runtime (stores a suggestion when it arrives and clears
 * the session's last one when a new turn starts) and by `provider.routes.ts`
 * (reads it when a session opens and clears it when the reader dismisses it).
 */
export const promptSuggestionsService = {
  /** Remembers `text` as the session's suggestion; blank text is ignored. */
  set(sessionId: string, text: string): void {
    const trimmed = text.trim();
    if (!sessionId || !trimmed) {
      return;
    }
    // Re-inserting moves the session to the end, so the eviction below drops
    // the sessions that went longest without a suggestion.
    suggestions.delete(sessionId);
    suggestions.set(sessionId, { text: trimmed, createdAt: new Date().toISOString() });
    while (suggestions.size > MAX_STORED_SUGGESTIONS) {
      const oldest = suggestions.keys().next().value;
      if (oldest === undefined) break;
      suggestions.delete(oldest);
    }
  },

  /** The session's current suggestion, or null when there is none. */
  get(sessionId: string): string | null {
    return suggestions.get(sessionId)?.text ?? null;
  },

  /** Forgets the session's suggestion; returns whether there was one. */
  clear(sessionId: string): boolean {
    return suggestions.delete(sessionId);
  },
};
