import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';

import type { ChatMessage, SessionReadPosition } from '@/shared/types';
import {
  findFirstUnreadResponse, getSessionReadPosition, markResponsesRead, readPositionNeedsOlderMessages,
} from '@/shared/utils';

type NavigationOptions = {
  sessionId: string | null;
  messages: ChatMessage[];
  containerRef: RefObject<HTMLDivElement>;
  ready: boolean;
  hasMore: boolean;
  canLoadOlder: boolean;
  searchNavigation: boolean;
  scrolledUp: boolean;
  loadOlder: (container: HTMLDivElement, restoreScroll: boolean) => Promise<boolean>;
  widenWindow: (count: number) => void;
  onLanding: () => void;
};

/** Keeps the transcript's entry boundary fixed independently of subsequent viewport read receipts. */
export function useUnreadResponseNavigation({
  sessionId, messages, containerRef, ready, hasMore, canLoadOlder, searchNavigation,
  scrolledUp, loadOlder, widenWindow, onLanding,
}: NavigationOptions) {
  // Each visit starts with a snapshot; scrolling or another tab may advance storage while this divider stays put.
  const visit = useMemo(() => ({
    entry: sessionId ? getSessionReadPosition(sessionId) : null,
  }), [sessionId]);
  // Only the first settled load takes ownership of the scroll position on a visit.
  const settledVisit = useRef<typeof visit | null>(null);
  // Avoid reissuing a failed or in-flight page request until this session or its transcript changes.
  const attemptedPage = useRef<{ visit: typeof visit; messages: ChatMessage[] } | null>(null);
  const settled = settledVisit.current === visit;
  // A divider can also start during the visit if a response arrives while the reader is away from the tail.
  const [pinned, setPinned] = useState<{ visit: typeof visit; position: SessionReadPosition } | null>(null);
  const boundary = pinned?.visit === visit ? pinned.position : !settled ? visit.entry : null;
  const needsHistory = Boolean(boundary && hasMore && readPositionNeedsOlderMessages(messages, boundary));
  const unreadIndex = ready && !searchNavigation && boundary && !needsHistory ? findFirstUnreadResponse(messages, boundary) : -1;
  // Timers belonging to the existing bottom-follow behavior recheck this after a session change or landing.
  const blockBottomFollow = useRef(false);
  blockBottomFollow.current = Boolean(sessionId && !searchNavigation && visit.entry && !settled);

  useLayoutEffect(() => {
    if (!ready || !sessionId || searchNavigation || !containerRef.current) return;
    const container = containerRef.current;
    if (needsHistory && !settled) {
      if (canLoadOlder && (attemptedPage.current?.visit !== visit || attemptedPage.current.messages !== messages)) {
        attemptedPage.current = { visit, messages };
        void loadOlder(container, false);
      }
      return;
    }

    if (!settled) {
      if (unreadIndex >= 0) {
        widenWindow(messages.length - unreadIndex + 1);
        const divider = container.querySelector<HTMLElement>('[data-unread-divider]');
        if (!divider) return;
        // Move only the transcript scroller, including inside the mobile shell.
        container.scrollTop += divider.getBoundingClientRect().top - container.getBoundingClientRect().top - 12;
        onLanding();
        setPinned({ visit, position: visit.entry! });
      } else if (!visit.entry) {
        // With no previous read history the normal initial tail is the baseline.
        markResponsesRead(sessionId, messages, messages.length - 1);
      }
      settledVisit.current = visit;
      blockBottomFollow.current = false;
    } else if (pinned?.visit !== visit && (scrolledUp || document.hidden || !document.hasFocus())) {
      const position = getSessionReadPosition(sessionId);
      if (position && findFirstUnreadResponse(messages, position) >= 0) setPinned({ visit, position });
    }
  }, [canLoadOlder, containerRef, loadOlder, messages, needsHistory, onLanding, pinned, ready, scrolledUp,
    searchNavigation, sessionId, settled, unreadIndex, visit, widenWindow]);

  useEffect(() => {
    const container = containerRef.current;
    if (!sessionId || !container || !ready || settledVisit.current !== visit || searchNavigation) return;
    if (!messages.some((message) => message.responseKind)) return;
    let frame = 0;
    const checkViewport = () => {
      frame = 0;
      if (document.hidden || !document.hasFocus()) return;
      const viewport = container.getBoundingClientRect();
      if (viewport.height <= 0 || viewport.width <= 0) return;
      let throughIndex = -1;
      // These endpoints exist only in mounted rows. The end of a long answer
      // must reach the viewport before a subsequent visit can skip the answer.
      for (const end of container.querySelectorAll<HTMLElement>('[data-response-end]')) {
        const rect = end.getBoundingClientRect();
        if (rect.height > 0 && rect.bottom >= viewport.top && rect.bottom <= viewport.bottom) {
          throughIndex = Math.max(throughIndex, Number(end.dataset.responseEnd));
        }
      }
      if (throughIndex >= 0) markResponsesRead(sessionId, messages, throughIndex);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(checkViewport); };
    schedule();
    container.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('focus', schedule);
    window.addEventListener('resize', schedule);
    document.addEventListener('visibilitychange', schedule);
    const observer = new MutationObserver(schedule);
    observer.observe(container, { subtree: true, childList: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      container.removeEventListener('scroll', schedule);
      window.removeEventListener('focus', schedule);
      window.removeEventListener('resize', schedule);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [containerRef, messages, ready, searchNavigation, sessionId, visit, unreadIndex]);

  // An explicit row jump takes ownership even if older unread pages are in flight.
  const cancelUnreadLanding = useCallback(() => {
    if (!blockBottomFollow.current) return;
    settledVisit.current = visit;
    blockBottomFollow.current = false;
  }, [visit]);

  return { unreadIndex, blockBottomFollow, cancelUnreadLanding };
}
