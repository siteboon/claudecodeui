import { useLayoutEffect, useMemo, useState } from 'react';

import { findLiveTurnStart } from '@/modules/chat/utils/toolGrouping';
import type { ChatMessage, SessionActivity } from '@/shared/types';

const timeOf = (message: ChatMessage): number => new Date(message.timestamp).getTime();

/** A place in one session's transcript: everything later than `after`. Rows are replaced by their saved copies when a run ends, so it is kept as a time. */
type HeldPlace = { sessionId: string | null; after: number };

/**
 * The index in `chatMessages` from which activity stays unfolded, or undefined
 * when all of it folds. Used by the chat interface to keep the steps of the
 * run in progress in view.
 *
 * A run folds when it ends, unless the reader has scrolled up: folding would
 * then take away the very rows being read. It waits until they are back at the
 * bottom.
 */
export function useUnfoldedStart({ chatMessages, sessionId, activity, isUserScrolledUp }: {
  chatMessages: ChatMessage[];
  sessionId: string | null;
  activity: SessionActivity | null;
  isUserScrolledUp: boolean;
}): number | undefined {
  const [held, setHeld] = useState<HeldPlace | null>(null);
  const isHeld = isUserScrolledUp && held !== null && held.sessionId === sessionId;

  // A session with only background tasks left has no response in flight.
  const running = activity && !activity.background ? activity : null;
  // The browser's estimate can be later than the run's first steps, so only the
  // server's time is used to tell them from an earlier turn.
  const startedAt = running?.isStartEstimated ? -Infinity : running?.startedAt;
  const liveStart = useMemo(
    () => (startedAt === undefined ? undefined : findLiveTurnStart(chatMessages, startedAt)),
    [chatMessages, startedAt],
  );

  useLayoutEffect(() => {
    if (isHeld) return;
    if (!isUserScrolledUp || liveStart === undefined || !chatMessages.length) {
      setHeld(null);
      return;
    }
    // A run that began above the oldest loaded row is held from that row on:
    // history loaded later goes above it.
    const after = liveStart > 0 ? timeOf(chatMessages[liveStart - 1]) : timeOf(chatMessages[0]) - 1;
    setHeld({ sessionId, after });
  }, [chatMessages, isHeld, isUserScrolledUp, liveStart, sessionId]);

  return useMemo(() => {
    if (!isHeld) return liveStart;
    let start = chatMessages.length;
    while (start > 0 && !(timeOf(chatMessages[start - 1]) <= held.after)) start -= 1;
    return Math.min(start, liveStart ?? start);
  }, [chatMessages, held, isHeld, liveStart]);
}
