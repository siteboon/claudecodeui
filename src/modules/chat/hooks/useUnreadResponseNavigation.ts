import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';

import type { ChatMessage, LocalEditReadPosition, SessionReadPosition } from '@/shared/types';
import {
  findFirstUnreadResponse, getSessionReadPosition, getSessionReadSnapshot, markResponsesRead,
  projectLocalEditReadPosition, readPositionNeedsOlderMessages, startSessionReadTracking,
} from '@/shared/utils';

type NavigationOptions = {
  sessionId: string | null;
  messages: ChatMessage[];
  containerRef: RefObject<HTMLDivElement>;
  ready: boolean;
  hasMore: boolean;
  localEdit?: LocalEditReadPosition;
  projectEditBoundary?: (position: SessionReadPosition) => SessionReadPosition | undefined;
  reconciledEdit?: { readBoundary?: SessionReadPosition };
  historyRevision?: number;
  historyOffset?: number;
  canLoadOlder: boolean;
  searchNavigation: boolean;
  revealPending?: boolean;
  initialHistoryFailed?: boolean;
  scrolledUp: boolean;
  loadOlder: (container: HTMLDivElement, restoreScroll: boolean, fromHistoryStart?: boolean) => Promise<boolean>;
  visibleMessageCount: number;
  widenWindow: (count: number) => void;
  onLanding: () => void;
};

/** Keeps the transcript's entry boundary fixed independently of subsequent viewport read receipts. */
export function useUnreadResponseNavigation({
  sessionId, messages, containerRef, ready, hasMore, historyRevision, historyOffset, canLoadOlder, searchNavigation,
  scrolledUp, loadOlder, visibleMessageCount, widenWindow, onLanding, revealPending, initialHistoryFailed, localEdit,
  projectEditBoundary, reconciledEdit,
}: NavigationOptions) {
  // Each visit starts with a snapshot; scrolling or another tab may advance storage while this divider stays put.
  const visit = useMemo(() => ({
    snapshot: sessionId ? getSessionReadSnapshot(sessionId) : null,
    openedAt: Date.now(),
  }), [sessionId]);
  // Only the first settled load takes ownership of the scroll position on a visit.
  const [settledVisit, setSettledVisit] = useState<typeof visit | null>(null);
  // Search and reveal can land below an unread reply. Keep receipts contiguous on that visit.
  const jumpedVisit = useRef<typeof visit | null>(null);
  // A page can outlive a render or visit. Only its own visit can retry it.
  const attemptedPage = useRef<{ visit: typeof visit; offset?: number; revision?: number; pending: boolean } | null>(null);
  // Page completion wakes the next automatic load or exposes a retry on failure.
  const [finishedPage, setFinishedPage] = useState<{ visit: typeof visit; offset?: number; revision?: number; loaded: boolean } | null>(null);
  const failedPage = finishedPage?.visit === visit && finishedPage.revision === historyRevision
    && finishedPage.offset === historyOffset && !finishedPage.loaded;
  const settled = settledVisit === visit;
  const viewportHistoryAttempt = useRef<{ visit: typeof visit; revision?: number } | null>(null);
  // The settled viewport offers a retry if it cannot load the receipt's history.
  const [viewportHistoryFailure, setViewportHistoryFailure] = useState<{
    visit: typeof visit; revision?: number;
  } | null>(null);
  const loadViewportHistory = useCallback((container: HTMLDivElement) => {
    const attempt = { visit, revision: historyRevision };
    viewportHistoryAttempt.current = attempt;
    setViewportHistoryFailure(null);
    void loadOlder(container, true, true).catch(() => false).then(loaded => {
      if (!loaded && viewportHistoryAttempt.current === attempt) setViewportHistoryFailure(attempt);
    });
  }, [historyRevision, loadOlder, visit]);
  // A divider can also start during the visit if a response arrives while the reader is away from the tail.
  const [pinned, setPinned] = useState<{
    visit: typeof visit;
    position: SessionReadPosition;
    edit?: { revision: number; original?: SessionReadPosition };
  } | null>(null);
  const visitPin = pinned?.visit === visit ? pinned : null;
  let currentPin = visitPin;
  if (currentPin?.edit && currentPin.edit.revision !== historyRevision) {
    currentPin = null;
  } else if (currentPin?.edit && !projectEditBoundary) {
    // A rollback restores the old pin. A successful edit can bring older
    // retained rows into view, even when the cached prefix was empty.
    const position = reconciledEdit
      ? reconciledEdit.readBoundary ?? (currentPin.position.responseId
        && !readPositionNeedsOlderMessages(messages, currentPin.position) ? currentPin.position : undefined)
      : currentPin.edit.original;
    currentPin = position ? { visit, position } : null;
  }
  if (currentPin && !currentPin.edit && projectEditBoundary && historyRevision !== undefined) {
    const position = projectEditBoundary(currentPin.position);
    if (position) currentPin = { visit, position, edit: { revision: historyRevision, original: currentPin.position } };
  }
  useLayoutEffect(() => {
    if (currentPin !== visitPin) setPinned(currentPin);
  }, [currentPin, visitPin]);

  const pinnedForVisit = currentPin !== null;
  const entry = visit.snapshot && projectLocalEditReadPosition(visit.snapshot, localEdit);
  const boundary = currentPin?.position ?? (!settled ? entry : null);
  const needsHistory = Boolean(boundary && !currentPin?.edit && boundary !== localEdit?.retained
    && hasMore && readPositionNeedsOlderMessages(messages, boundary));
  // Clocks can move backwards within a transcript. Resolve a time-only
  // boundary from the start in one request, without chaining older pages.
  const needsHistoryStart = Boolean(boundary && !boundary.responseId && !boundary.fingerprint);
  const unreadIndex = ready && !searchNavigation && boundary && !needsHistory ? findFirstUnreadResponse(messages, boundary, !hasMore) : -1;
  // Timers belonging to the existing bottom-follow behavior recheck this after a session change or landing.
  const blockBottomFollow = useRef(false);
  blockBottomFollow.current = Boolean(sessionId && !searchNavigation && !initialHistoryFailed && entry && !settled);

  const requestUnreadPage = useCallback((retry = false) => {
    const container = containerRef.current;
    if (!canLoadOlder || !container || !needsHistory || settled || searchNavigation) return;
    const previous = attemptedPage.current;
    if (previous?.visit === visit && previous.revision === historyRevision
      && (previous.pending || (!retry && previous.offset === historyOffset))) return;
    const page = { visit, offset: historyOffset, revision: historyRevision, pending: true };
    attemptedPage.current = page;
    if (retry) setFinishedPage(null);
    void loadOlder(container, false, needsHistoryStart).catch(() => false).then((loaded) => {
      page.pending = false;
      if (attemptedPage.current === page) setFinishedPage({ visit, offset: page.offset, revision: page.revision, loaded });
    });
  }, [canLoadOlder, containerRef, historyOffset, historyRevision, loadOlder, needsHistory, needsHistoryStart, searchNavigation, settled, visit]);

  useLayoutEffect(() => {
    if (searchNavigation) return;
    if (!ready || !sessionId || !containerRef.current) return;
    const container = containerRef.current;
    const pinPosition = (position: SessionReadPosition) => {
      const edit = localEdit && position === localEdit.retained && historyRevision !== undefined
        ? { revision: historyRevision, original: localEdit.before.position ?? undefined } : undefined;
      setPinned({ visit, position, edit });
    };
    if (needsHistory && !settled) {
      if (!failedPage) requestUnreadPage();
      return;
    }

    if (settled && needsHistory && canLoadOlder) {
      const previous = viewportHistoryAttempt.current;
      if (previous?.visit !== visit || previous.revision !== historyRevision) loadViewportHistory(container);
    }

    if (!settled) {
      if (unreadIndex >= 0) {
        if (messages.length - unreadIndex > visibleMessageCount) {
          widenWindow(messages.length - unreadIndex + 1);
          return;
        }
        const divider = container.querySelector<HTMLElement>('[data-unread-divider]');
        if (!divider) return;
        // Move only the transcript scroller, including inside the mobile shell.
        container.scrollTop += divider.getBoundingClientRect().top - container.getBoundingClientRect().top - 12;
        onLanding();
        if (entry) pinPosition(entry);
      } else if (!entry) {
        // Pre-visit history keeps the usual tail entry. Responses arriving
        // during the first load need their own focused viewport receipt.
        startSessionReadTracking(sessionId, !hasMore && messages.length === 0 ? 0 : visit.openedAt - 1);
      }
      setSettledVisit(visit);
      blockBottomFollow.current = false;
    } else if (!pinnedForVisit && (scrolledUp || document.hidden || !document.hasFocus())) {
      const position = getSessionReadPosition(sessionId, messages, !hasMore, localEdit);
      if (position && findFirstUnreadResponse(messages, position, !hasMore) >= 0) {
        pinPosition(position);
      }
    }
  }, [canLoadOlder, containerRef, entry, failedPage, finishedPage, hasMore, historyRevision, loadViewportHistory, localEdit, messages, needsHistory, onLanding, pinnedForVisit, ready, requestUnreadPage,
    scrolledUp, searchNavigation, sessionId, settled, unreadIndex, visit, visibleMessageCount, widenWindow]);

  // Cancel the old frame in the same commit that updates the DOM indices.
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!sessionId || !container || !ready || !settled || searchNavigation || revealPending) return;
    if (!messages.some((message) => message.responseKind)) return;
    let frame = 0;
    let observing = true;
    const checkViewport = () => {
      frame = 0;
      if (!observing || document.hidden || !document.hasFocus()) return;
      const viewport = container.getBoundingClientRect();
      if (viewport.height <= 0 || viewport.width <= 0) return;
      let throughIndex = -1;
      const visibleIndices = new Set<number>();
      // These endpoints exist only in mounted rows. The end of a long answer
      // must reach the viewport before a subsequent visit can skip the answer.
      for (const end of container.querySelectorAll<HTMLElement>('[data-response-end]')) {
        const rect = end.getBoundingClientRect();
        if (rect.height > 0 && rect.bottom > viewport.top && rect.bottom <= viewport.bottom) {
          const index = Number(end.dataset.responseEnd);
          throughIndex = Math.max(throughIndex, index);
          visibleIndices.add(index);
        }
      }
      if (throughIndex >= 0) {
        // A read position may have been created or changed after landing.
        // Resolve its older history before acknowledging a visible reply.
        if (hasMore && canLoadOlder && jumpedVisit.current !== visit) {
          const position = getSessionReadPosition(sessionId, messages);
          const firstUnread = position ? findFirstUnreadResponse(messages, position) : -1;
          const previous = viewportHistoryAttempt.current;
          if (position && firstUnread >= 0 && firstUnread <= throughIndex
            && readPositionNeedsOlderMessages(messages, position)
            && (previous?.visit !== visit || previous.revision !== historyRevision)) {
            loadViewportHistory(container);
            return;
          }
        }
        markResponsesRead(sessionId, messages, throughIndex, jumpedVisit.current === visit ? visit.snapshot : undefined,
          { visibleIndices, hasMore, localEdit, isCurrent: () => observing });
      }
    };
    const schedule = () => { if (observing && !frame) frame = requestAnimationFrame(checkViewport); };
    schedule();
    container.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('focus', schedule);
    window.addEventListener('resize', schedule);
    document.addEventListener('visibilitychange', schedule);
    const observer = new MutationObserver(schedule);
    observer.observe(container, { subtree: true, childList: true });
    const resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    resizeObserver?.observe(container);
    const content = container.querySelector('[data-transcript-content]');
    if (content) resizeObserver?.observe(content);
    return () => {
      observing = false;
      resizeObserver?.disconnect();
      observer.disconnect();
      cancelAnimationFrame(frame);
      container.removeEventListener('scroll', schedule);
      window.removeEventListener('focus', schedule);
      window.removeEventListener('resize', schedule);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [canLoadOlder, containerRef, hasMore, historyRevision, loadViewportHistory, localEdit, messages, ready,
    revealPending, searchNavigation, sessionId, settled, unreadIndex, visit]);

  // An explicit row jump takes ownership even if older unread pages are in flight.
  const cancelUnreadLanding = useCallback(() => {
    jumpedVisit.current = visit;
    setSettledVisit(visit);
    blockBottomFollow.current = false;
  }, [visit]);

  const retryViewportHistory = settled && hasMore && !searchNavigation && canLoadOlder
    && viewportHistoryFailure?.visit === visit && viewportHistoryFailure.revision === historyRevision;
  const retryUnreadPage = needsHistory && !settled && !searchNavigation && failedPage && canLoadOlder
    ? () => requestUnreadPage(true)
    : retryViewportHistory ? () => {
      if (!sessionId || !containerRef.current) return;
      const position = getSessionReadPosition(sessionId, messages);
      if (needsHistory || (position && readPositionNeedsOlderMessages(messages, position))) {
        loadViewportHistory(containerRef.current);
      } else {
        setViewportHistoryFailure(null);
      }
    } : undefined;

  return { unreadIndex, blockBottomFollow, cancelUnreadLanding, retryUnreadPage };
}
