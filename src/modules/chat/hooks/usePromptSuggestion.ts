import { useCallback, useEffect, useSyncExternalStore } from 'react';

import { api } from '@/shared/api';

type Listener = () => void;

// The newest suggestion per app session, and a per-session revision that
// lets a server read that resolves late tell it was overtaken (by a live
// event, a send or a dismissal) and must not write back a stale value.
const suggestions = new Map<string, string>();
const revisions = new Map<string, number>();
const listeners = new Set<Listener>();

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
    const startedAt = promptSuggestionStore.revision(sessionId);
    let cancelled = false;
    void (async () => {
      try {
        const response = await api.providers.sessionPromptSuggestion(sessionId);
        if (!response.ok) return;
        const body = await response.json();
        // Something newer (a live event, a send, a dismissal) wins over this read.
        if (cancelled || promptSuggestionStore.revision(sessionId) !== startedAt) return;
        const text = typeof body?.data?.suggestion === 'string' ? body.data.suggestion : null;
        promptSuggestionStore.set(sessionId, text);
      } catch {
        // A missing suggestion is not worth surfacing.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionId, enabled]);

  const dismiss = useCallback(() => {
    if (!sessionId) return;
    promptSuggestionStore.set(sessionId, null);
    void api.providers.dismissSessionPromptSuggestion(sessionId).catch(() => {});
  }, [sessionId]);

  const clear = useCallback(() => {
    if (sessionId) promptSuggestionStore.set(sessionId, null);
  }, [sessionId]);

  return { suggestion: enabled ? suggestion : null, dismiss, clear };
}
