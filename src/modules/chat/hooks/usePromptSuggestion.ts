import { useCallback, useEffect, useSyncExternalStore } from 'react';

import { api } from '@/shared/api';

type Listener = () => void;

// The newest suggestion per app session, and a per-session revision that
// lets a server read that resolves late tell it was overtaken (by a live
// event, a send or a dismissal) and must not write back a stale value.
const suggestions = new Map<string, string>();
const revisions = new Map<string, number>();
const listeners = new Set<Listener>();
// Sessions whose dismissal has not reached the server yet. A read that
// overtakes the DELETE would otherwise bring the dismissed suggestion back.
const pendingDismissals = new Set<string>();

// While the server says the suggestion may still come (the turn just ended),
// ask again at this pace, a few times, covering the runtime's grace period.
const PENDING_RETRY_MS = 1500;
const PENDING_RETRY_LIMIT = 8;

const bumpRevision = (sessionId: string) => {
  const next = (revisions.get(sessionId) ?? 0) + 1;
  revisions.set(sessionId, next);
  return next;
};

/**
 * Used by useChatRealtimeHandlers (a live `prompt_suggestion` event) and by
 * usePromptSuggestion (the server's copy on open, a send, a dismissal) to hold
 * the newest prompt suggestion of each session in one place.
 */
export const promptSuggestionStore = {
  set(sessionId: string, text: string | null): void {
    bumpRevision(sessionId);
    const trimmed = text?.trim() ?? '';
    if (trimmed) {
      suggestions.set(sessionId, trimmed);
    } else {
      suggestions.delete(sessionId);
    }
    listeners.forEach((listener) => listener());
  },

  get(sessionId: string): string | null {
    return suggestions.get(sessionId) ?? null;
  },

  revision(sessionId: string): number {
    return revisions.get(sessionId) ?? 0;
  },

  subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

/**
 * Used by useChatComposerState for the composer's suggestion chip: the viewed
 * session's suggestion, read from the server when the session opens (it may
 * have arrived while the page was closed, or on another device), plus
 * `dismiss` (here and on the server) and `clear` (local only, for a send,
 * which the server clears itself when the new turn starts).
 */
export function usePromptSuggestion(sessionId: string | null, enabled: boolean) {
  const suggestion = useSyncExternalStore(
    promptSuggestionStore.subscribe,
    () => (sessionId ? promptSuggestionStore.get(sessionId) : null),
  );

  useEffect(() => {
    if (!sessionId || !enabled) return undefined;
    // The revision this read chain last saw; it moves on only with the
    // chain's own writes, so anything else that changes it wins.
    let baseline = promptSuggestionStore.revision(sessionId);
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const read = async (attempt: number) => {
      try {
        const response = await api.providers.sessionPromptSuggestion(sessionId);
        if (!response.ok) return;
        const body = await response.json();
        // Something newer (a live event, a send, a dismissal) wins over this read.
        // A dismissal that settled after this read began bumped the revision,
        // so a read that saw the server's old value is dropped here too.
        if (cancelled || promptSuggestionStore.revision(sessionId) !== baseline) return;
        if (pendingDismissals.has(sessionId)) return;
        const text = typeof body?.data?.suggestion === 'string' ? body.data.suggestion : null;
        if (text) {
          promptSuggestionStore.set(sessionId, text);
          return;
        }
        // The server has none (dismissed on another device while this page
        // was offline, say): drop the local copy, and keep the chain's
        // baseline in step with its own write.
        if (promptSuggestionStore.get(sessionId) !== null) {
          promptSuggestionStore.set(sessionId, null);
          baseline = promptSuggestionStore.revision(sessionId);
        }
        // Opened between the turn's end and its suggestion: the live event
        // will not reach this page, so ask again until the wait is over.
        if (body?.data?.pending === true && attempt < PENDING_RETRY_LIMIT) {
          retryTimer = setTimeout(() => { void read(attempt + 1); }, PENDING_RETRY_MS);
        }
      } catch {
        // A missing suggestion is not worth surfacing.
      }
    };
    void read(0);
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [sessionId, enabled]);

  const dismiss = useCallback(() => {
    if (!sessionId) return;
    const dismissed = promptSuggestionStore.get(sessionId) ?? undefined;
    promptSuggestionStore.set(sessionId, null);
    pendingDismissals.add(sessionId);
    void api.providers.dismissSessionPromptSuggestion(sessionId, dismissed)
      .catch(() => {})
      .finally(() => {
        pendingDismissals.delete(sessionId);
        // Reads that started while the DELETE was in flight may hold the
        // server's old value; moving the revision on makes them stale.
        bumpRevision(sessionId);
      });
  }, [sessionId]);

  const clear = useCallback(() => {
    if (sessionId) promptSuggestionStore.set(sessionId, null);
  }, [sessionId]);

  return { suggestion: enabled ? suggestion : null, dismiss, clear };
}
