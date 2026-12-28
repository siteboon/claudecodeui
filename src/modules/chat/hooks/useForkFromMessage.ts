import { useCallback, useEffect, useRef, useState } from 'react';

import { api } from '@/shared/api';
import type { ChatMessage } from '@/shared/types';

/**
 * Used by ChatInterface for "Fork from here": branches the conversation into a
 * new session that ends at the message, then opens it.
 *
 * Creating a fork takes a while and nothing changed on screen, so taps were
 * repeated and each made a fork. While one is being created its button spins
 * (`forkingAnchorId`) and further taps are ignored; the ref also stops a
 * double tap that lands before the state update.
 *
 * The fork opens only if its source is still on screen: a reader who moved to
 * another session meanwhile stays there and finds the fork in the sidebar.
 */
export function useForkFromMessage(
  sourceSessionId: string | null | undefined,
  onForked: (sessionId: string) => void,
  onFailed: (message: string) => void,
) {
  const [forkingAnchorId, setForkingAnchorId] = useState<string | null>(null);
  const inFlightRef = useRef(false);
  const shownSessionIdRef = useRef(sourceSessionId);
  useEffect(() => { shownSessionIdRef.current = sourceSessionId; }, [sourceSessionId]);

  const forkFromMessage = useCallback(async (message: ChatMessage) => {
    const anchorId = message.transcriptAnchorId;
    if (!anchorId || !sourceSessionId || inFlightRef.current) return;
    inFlightRef.current = true;
    setForkingAnchorId(anchorId);
    try {
      const response = await api.forkSession(sourceSessionId, { upToAnchorId: anchorId });
      const payload = await response.json().catch(() => null);
      const forkedSessionId = payload?.data?.sessionId;
      if (!response.ok || typeof forkedSessionId !== 'string') {
        throw new Error(payload?.error?.message || payload?.message || `HTTP ${response.status}`);
      }
      if (shownSessionIdRef.current === sourceSessionId) onForked(forkedSessionId);
    } catch (error) {
      // A provider can refuse a fork, as Codex does for a turn it never
      // finished; the reason is said in the transcript.
      console.error('Error forking session:', error);
      onFailed(error instanceof Error ? error.message : String(error));
    } finally {
      inFlightRef.current = false;
      setForkingAnchorId(null);
    }
  }, [onFailed, onForked, sourceSessionId]);

  return { forkingAnchorId, forkFromMessage };
}
