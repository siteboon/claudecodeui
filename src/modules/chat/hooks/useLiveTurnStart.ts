import { useLayoutEffect, useMemo, useState } from 'react';

import { locateLiveTurn } from '@/modules/chat/utils/toolGrouping';
import type { LiveTurnAnchor } from '@/modules/chat/utils/toolGrouping';
import type { ChatMessage, SessionActivityMap } from '@/shared/types';

const NO_ANCHORS: ReadonlyMap<string, LiveTurnAnchor> = new Map();

/** A response in flight; a session with only background tasks left has none. */
function isRunning(sessions: SessionActivityMap, sessionId: string): boolean {
  const activity = sessions.get(sessionId);
  return activity !== undefined && !activity.background;
}

/**
 * The index in `chatMessages` from which the run in progress goes on, or
 * undefined when the viewed session has none. Used by the chat interface to
 * keep that part of the transcript unfolded.
 *
 * Where a run started is remembered per session until that run ends, not until
 * the reader looks at another session: once a message has been steered into
 * the run, the transcript alone no longer tells where it began.
 */
export function useLiveTurnStart({ chatMessages, sessionId, processingSessions }: {
  chatMessages: ChatMessage[];
  sessionId: string | null;
  processingSessions: SessionActivityMap;
}): number | undefined {
  const [anchors, setAnchors] = useState(NO_ANCHORS);

  const live = useMemo(
    () => (sessionId && isRunning(processingSessions, sessionId)
      ? locateLiveTurn(chatMessages, anchors.get(sessionId) ?? null)
      : null),
    [anchors, chatMessages, processingSessions, sessionId],
  );

  useLayoutEffect(() => {
    const next = new Map([...anchors].filter(([id]) => isRunning(processingSessions, id)));
    if (sessionId && live?.anchor) next.set(sessionId, live.anchor);
    const unchanged = next.size === anchors.size
      && [...next].every(([id, anchor]) => anchors.get(id) === anchor);
    if (!unchanged) setAnchors(next);
  }, [anchors, live, processingSessions, sessionId]);

  return live?.start;
}
