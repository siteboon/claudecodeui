import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import { useTranslation } from 'react-i18next';

import { api } from '@/shared/api';
import { useUnreadResponseNavigation } from '@/modules/chat/hooks/useUnreadResponseNavigation';
import type { MarkSessionIdle, SessionActivityMap,Project,ProjectSession,LLMProvider,NormalizedMessage,ChatMessage,PendingPermissionRequest,DiffCalculator } from '@/shared/types';
import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';
import { SESSION_MESSAGES_PAGE_SIZE } from '@/modules/chat/utils/sessionMessagePagination';
import { createMessageHistoryRefreshCoordinator } from '@/modules/chat/utils/messageHistoryRefreshCoordinator';
import { createCachedDiffCalculator } from '@/modules/chat/utils/messageTransforms';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import { getMessageKeys } from '@/modules/chat/utils/messageKeys';
import { findSearchTargetIndex, hasCertainQuoteSource, resolveSearchWindowSize } from '@/modules/chat/utils/searchTargetLocator';
import { toServerTimeMs } from '@/shared/serverClock';
import type { SearchTarget } from '@/modules/chat/utils/searchTargetLocator';
import { takePendingQuoteJump } from '@/modules/chat/utils/quoteReply';
import { readSelectedProvider } from '@/shared/selectedProvider';
import { sideQuestionStore, useSideQuestions } from '@/modules/chat/hooks/useSideQuestions';
import { mergeSideQuestions } from '@/modules/chat/utils/sideQuestions';

const INITIAL_VISIBLE_MESSAGES = 100;

/** Messages kept below a search hit so it lands mid-viewport rather than at the edge. */
const SEARCH_TARGET_CONTEXT_MESSAGES = 20;

/**
 * Widening the window can commit thousands of rows on an old hit, each running
 * the markdown pipeline, so the scroll waits about three seconds for that render
 * — the same budget the previous DOM scan used.
 */
const SEARCH_SCROLL_RETRIES = 20;
const SEARCH_SCROLL_RETRY_DELAY_MS = 150;

/**
 * How far above the bottom edge still counts as resting on it. Scroll offsets
 * are fractional on scaled displays while the heights they are compared with
 * are rounded, so "at the bottom" is never an exact zero.
 */
const BOTTOM_REST_TOLERANCE_PX = 2;

/** Finds an exact search target even when its tool group is collapsed or unmounted. */
function findRenderedSearchTarget(container: HTMLElement, key: string): HTMLElement | undefined {
  const rows = container.querySelectorAll<HTMLElement>('[data-message-key], [data-group-message-keys]');
  for (const row of rows) {
    const { messageKey, groupMessageKeys } = row.dataset;
    if (messageKey === key || (groupMessageKeys && (JSON.parse(groupMessageKeys) as string[]).includes(key))) return row;
  }
  return undefined;
}

/** Finds a timestamp anchor for explicit reveal, with a fallback for collapsed rows. */
function findRenderedMessageElement(
  container: HTMLElement,
  timestamp: unknown,
  allowNearest: boolean,
): HTMLElement | null {
  const targetTimestamp = String(timestamp);
  const targetTime = new Date(targetTimestamp).getTime();
  const candidates = container.querySelectorAll<HTMLElement>('[data-message-timestamp]');

  let nearest: HTMLElement | null = null;
  let nearestDistance = Infinity;

  for (const candidate of candidates) {
    const candidateTimestamp = candidate.getAttribute('data-message-timestamp');
    if (!candidateTimestamp) {
      continue;
    }
    if (candidateTimestamp === targetTimestamp) {
      return candidate;
    }

    if (!allowNearest) {
      continue;
    }

    const candidateTime = new Date(candidateTimestamp).getTime();
    if (!Number.isFinite(candidateTime) || !Number.isFinite(targetTime)) {
      continue;
    }

    const distance = Math.abs(candidateTime - targetTime);
    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearest = candidate;
    }
  }

  return nearest;
}
/** Stable empty list so `chatMessages` keeps its identity while no session is selected. */
const NO_MESSAGES: NormalizedMessage[] = [];

/**
 * The visible-window size that shows the row at `index` of `total` rows, with
 * a page of context above it; the current size when the row already shows.
 * The window is a tail slice, so a row is visible when at most `count` rows
 * follow it, itself included.
 */
export function visibleCountToReveal(total: number, index: number, current: number): number {
  const needed = total - index;
  return needed <= current ? current : needed + SESSION_MESSAGES_PAGE_SIZE;
}

type UseChatSessionStateArgs = {
  pendingPermissionRequests?: PendingPermissionRequest[];
  isActive: boolean;
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  externalMessageUpdate?: number;
  newSessionTrigger?: number;
  processingSessions?: SessionActivityMap;
  onSessionIdle?: MarkSessionIdle;
  resetStreamingState: () => void;
  /** When each session's `chat.subscribe` was last sent; guards stale idle acks. */
  statusCheckSentAtRef: MutableRefObject<Map<string, number>>;
  /** Highest live seq observed per session; sent as `lastSeq` on subscribe. */
  lastSeqRef: MutableRefObject<Map<string, number>>;
  sessionStore: SessionStore;
};

type ScrollRestoreState = {
  height: number;
  top: number;
  anchor: HTMLElement | null;
  anchorOffset: number | null;
};

function captureScrollRestoreState(container: HTMLDivElement): ScrollRestoreState {
  const containerBounds = container.getBoundingClientRect();
  const anchor = Array.from(container.querySelectorAll<HTMLElement>('.chat-message'))
    .find((element) => element.getBoundingClientRect().bottom >= containerBounds.top)
    ?? null;

  return {
    height: container.scrollHeight,
    top: container.scrollTop,
    anchor,
    anchorOffset: anchor
      ? anchor.getBoundingClientRect().top - containerBounds.top
      : null,
  };
}

/**
 * The scroll state a prepend should restore, taken once the older page is in
 * hand. The scroll that triggered the load keeps going while the request is in
 * flight (momentum on a phone, a slow link anywhere); restoring what was
 * captured when the request went out undid that scrolling (#1574). The page
 * renders after this synchronous continuation, so the layout read here is
 * still the one the reader sees. A Chat tab hidden meanwhile has no layout to
 * read, so the request-time state stands in.
 */
function latestScrollRestoreState(
  container: HTMLDivElement,
  requestState: ScrollRestoreState,
): ScrollRestoreState {
  return container.getClientRects().length > 0 ? captureScrollRestoreState(container) : requestState;
}

/* ------------------------------------------------------------------ */
/*  Helper: Convert a ChatMessage to a NormalizedMessage for the store */
/* ------------------------------------------------------------------ */

function chatMessageToNormalized(
  msg: ChatMessage,
  sessionId: string,
  provider: LLMProvider,
): NormalizedMessage | null {
  const id = `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  // The composer stamps its rows with the browser's clock. They are sorted and
  // matched against saved rows, which carry the server's, so the time is moved
  // onto the server's timeline here, the one place every composer row passes.
  const ts = msg.timestamp instanceof Date
    ? new Date(toServerTimeMs(msg.timestamp.getTime())).toISOString()
    : typeof msg.timestamp === 'number'
      ? new Date(toServerTimeMs(msg.timestamp)).toISOString()
      : String(msg.timestamp);
  const base = { id, sessionId, timestamp: ts, provider };

  if (msg.isToolUse) {
    return {
      ...base,
      kind: 'tool_use',
      toolName: msg.toolName,
      toolInput: msg.toolInput,
      toolId: msg.toolId || id,
    } as NormalizedMessage;
  }
  if (msg.isThinking) {
    return { ...base, kind: 'thinking', content: msg.content || '' } as NormalizedMessage;
  }
  if (msg.isTaskNotification) {
    return {
      ...base,
      kind: 'task_notification',
      status: msg.taskNotificationStatus || 'completed',
      summary: msg.content || '',
    } as NormalizedMessage;
  }
  if (msg.type === 'error') {
    return { ...base, kind: 'error', content: msg.content || '' } as NormalizedMessage;
  }
  return {
    ...base,
    kind: 'text',
    role: msg.type === 'user' ? 'user' : 'assistant',
    content: msg.content || '',
    // Keep attachment references on the local echo so the user bubble shows
    // its files immediately, before the server-backed copy replaces it.
    images: Array.isArray(msg.images) && msg.images.length > 0 ? msg.images : undefined,
    files: Array.isArray(msg.files) && msg.files.length > 0 ? msg.files : undefined,
    // Survives the truncation that follows an edit, which clears every other
    // live row.
    replacesAnchorId: msg.replacesAnchorId,
  } as NormalizedMessage;
}

/* ------------------------------------------------------------------ */
/*  Hook                                                              */
/* ------------------------------------------------------------------ */

export function useChatSessionState({
  isActive,
  selectedProject,
  selectedSession,
  ws,
  sendMessage,
  externalMessageUpdate,
  newSessionTrigger,
  pendingPermissionRequests,
  processingSessions,
  onSessionIdle,
  resetStreamingState,
  statusCheckSentAtRef,
  lastSeqRef,
  sessionStore,
}: UseChatSessionStateArgs) {
  const { t } = useTranslation('chat');
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(selectedSession?.id || null);
  const [isLoadingSessionMessages, setIsLoadingSessionMessages] = useState(false);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [totalMessages, setTotalMessages] = useState(0);
  const [isUserScrolledUp, setIsUserScrolledUp] = useState(false);
  const [tokenBudget, setTokenBudget] = useState<Record<string, unknown> | null>(null);
  const [visibleMessageCount, setVisibleMessageCount] = useState(INITIAL_VISIBLE_MESSAGES);
  const [allMessagesLoaded, setAllMessagesLoaded] = useState(false);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const wasNearTopRef = useRef(false);
  // Pending history and quote jumps belong to the visit that started them, including A → B → A.
  const selectedSessionId = selectedSession?.id;
  const selectedProjectId = selectedProject?.projectId;
  const historyVisit = useMemo(() => ({}), [isActive, selectedSessionId, selectedProjectId, sessionStore]);
  const activeSessionId = selectedSessionId || currentSessionId || null;
  const searchSnippet = selectedSession?.__searchTargetSnippet;
  const searchTimestamp = selectedSession?.__searchTargetTimestamp;
  const searchRequestId = selectedSession?.__searchTargetId;
  const sidebarSearch = useMemo<{ sessionId: string; target: SearchTarget } | null>(() => {
    if (!selectedSession?.id || typeof searchSnippet !== 'string' || !searchSnippet) return null;
    return {
      sessionId: selectedSession.id,
      target: {
        snippet: searchSnippet,
        timestamp: typeof searchTimestamp === 'string' ? searchTimestamp : undefined,
      },
    };
  }, [selectedSession?.id, searchRequestId, searchSnippet, searchTimestamp]);
  // A quote jump supersedes the current sidebar target for this visit only.
  const [quoteJump, setQuoteJump] = useState<{
    visit: typeof historyVisit;
    sidebarSearch: typeof sidebarSearch;
    sessionId: string;
    target: SearchTarget;
    onEntry: boolean;
  } | null>(null);
  const quoteSelection = quoteJump?.visit === historyVisit
    && quoteJump.sessionId === activeSessionId && quoteJump.sidebarSearch === sidebarSearch ? quoteJump : null;
  const searchSelection = quoteSelection ?? sidebarSearch;
  useLayoutEffect(() => {
    if (!isActive || !selectedSessionId || sidebarSearch) return;
    const target = takePendingQuoteJump(selectedSessionId);
    if (target) setQuoteJump({ visit: historyVisit, sidebarSearch, sessionId: selectedSessionId, target, onEntry: true });
  }, [historyVisit, isActive, selectedSessionId, sidebarSearch]);
  // Full history belongs to the user's search selection. Effect restarts
  // while the same search is pending must join its existing request.
  const activeSearchRef = useRef(searchSelection);
  activeSearchRef.current = searchSelection;
  const searchHistoryRef = useRef<{
    selection: NonNullable<typeof searchSelection>;
    revision?: number;
    signal?: AbortSignal;
    request: ReturnType<SessionStore['fetchFromServer']>;
  } | null>(null);
  // Completing a quote must not make a previous sidebar result pending again.
  const [settledSearch, setSettledSearch] = useState<{
    sidebar: typeof sidebarSearch;
    quote: typeof quoteSelection;
  }>({ sidebar: null, quote: null });
  const searchNavigation = quoteSelection
    ? settledSearch.quote !== quoteSelection
    : Boolean(sidebarSearch && settledSearch.sidebar !== sidebarSearch);
  const searchScrollActiveRef = useRef(false);
  searchScrollActiveRef.current = searchNavigation;
  /**
   * `isUserScrolledUp` readable from a timer callback. Both deferred
   * scroll-to-bottom calls are armed while the user is at the bottom and fire
   * tens to hundreds of milliseconds later; without re-reading this at fire
   * time, a scroll-up inside that window is silently undone.
   */
  const isUserScrolledUpRef = useRef(false);
  const allMessagesLoadedRef = useRef(false);
  const topLoadLockRef = useRef(false);
  const pendingScrollRestoreRef = useRef<ScrollRestoreState | null>(null);
  // An explicit jump supersedes the captured anchor of a pending history load.
  const scrollRestoreRevisionRef = useRef(0);
  const pendingInitialScrollRef = useRef(true);
  const messagesOffsetRef = useRef(0);
  const scrollPositionRef = useRef({ height: 0, top: 0 });
  const loadAllFinishedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadAllOverlayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastLoadedSessionKeyRef = useRef<string | null>(null);
  const historyVisitRef = useRef<typeof historyVisit | null>(null);
  // Leaving a visit aborts its network requests so the next visit can use the store queue.
  const historyAbortRef = useRef<AbortController | null>(null);
  // The overlay and its success state are visible only on the visit that opened them.
  const [loadAllOverlay, setLoadAllOverlay] = useState<{
    visit: typeof historyVisit;
    phase: 'offer' | 'loading' | 'finished';
  } | null>(null);
  const loadAllPhase = loadAllOverlay?.visit === historyVisit ? loadAllOverlay.phase : null;
  const isLoadingAllMessages = loadAllPhase === 'loading';
  // An explicit full load can queue behind pagination without allowing duplicate clicks.
  const fullHistoryVisitRef = useRef<typeof historyVisit | null>(null);
  const loadAllJustFinished = loadAllPhase === 'finished';
  const showLoadAllOverlay = loadAllPhase !== null;
  // Keep a visit's paging request from blocking a later visit.
  const isLoadingMoreRef = useRef<typeof historyVisit | null>(null);
  const [loadingOlderVisit, setLoadingOlderVisit] = useState<typeof historyVisit | null>(null);
  const isLoadingMoreMessages = loadingOlderVisit === historyVisit;
  const bottomFollowOwner = useMemo(() => ({}), [historyVisit, searchSelection]);
  const bottomFollowOwnerRef = useRef(bottomFollowOwner);
  useLayoutEffect(() => {
    bottomFollowOwnerRef.current = bottomFollowOwner;
    scrollRestoreRevisionRef.current++;
    pendingScrollRestoreRef.current = null;
  }, [bottomFollowOwner]);
  useLayoutEffect(() => {
    const controller = new AbortController();
    historyVisitRef.current = historyVisit;
    historyAbortRef.current = controller;
    wasNearTopRef.current = false;
    topLoadLockRef.current = false;
    if (loadAllOverlayTimerRef.current !== null) clearTimeout(loadAllOverlayTimerRef.current);
    if (loadAllFinishedTimerRef.current !== null) clearTimeout(loadAllFinishedTimerRef.current);
    loadAllOverlayTimerRef.current = null;
    loadAllFinishedTimerRef.current = null;
    return () => {
      controller.abort();
      historyVisitRef.current = null;
      historyAbortRef.current = null;
    };
  }, [historyVisit]);
  const initialHistoryRequestRef = useRef<{ visit: typeof historyVisit } | null>(null);
  // An explicit reveal suspends receipts until its own scroll lands.
  const [pendingReveal, setPendingReveal] = useState<{ sessionId: string | null } | null>(null);
  // Delayed scroll writes must respect a reveal before its React state commits.
  const revealRequestRef = useRef<{ sessionId: string | null; visit: typeof historyVisit } | null>(null);
  /**
   * Tracks the last processed value from `useProjectsState.newSessionTrigger`.
   *
   * The trigger itself is intentionally increment-only and routed via:
   * useProjectsState -> ProjectWorkspaceRoute -> WorkspaceMain -> ChatInterface -> this hook.
   * We compare values to ensure each explicit New Session click runs exactly one
   * reset pass in this local chat state domain.
   */
  const previousNewSessionTriggerRef = useRef(newSessionTrigger ?? 0);

  const createDiff = useMemo<DiffCalculator>(() => createCachedDiffCalculator(), []);

  // Clear the previous session before the new composer can receive input.
  // Otherwise its first keystrokes can be saved to the previous session's draft.
  useLayoutEffect(() => {
    const trigger = newSessionTrigger ?? 0;
    if (trigger === previousNewSessionTriggerRef.current) {
      return;
    }
    previousNewSessionTriggerRef.current = trigger;

    /**
     * Consumer-side reset for explicit New Session intent.
     *
     * Why this is essential:
     * - Chat keeps local state that is not fully derived from `selectedSession`:
     *   `currentSessionId`, `pendingUserMessage`, streaming/status flags, message
     *   pagination/scroll bookkeeping, and provider-specific sessionStorage keys.
     * - If the user clicks New Session while already on the same route with no
     *   selected session, parent state updates can be idempotent and this local
     *   state would otherwise persist, making the click appear to "do nothing".
     *
     * What this reset guarantees:
     * - A deterministic clean draft state on every New Session click.
     * - No dependence on route/tab/session-object identity changes.
     * - No coupling to unrelated external update signals.
     */
    resetStreamingState();
    initialHistoryRequestRef.current = null;
    setCurrentSessionId(null);
    setPendingUserMessage(null);
    setIsLoadingSessionMessages(false);
    messagesOffsetRef.current = 0;
    setHasMoreMessages(false);
    setTotalMessages(0);
    
    setTokenBudget(null);
    setVisibleMessageCount(INITIAL_VISIBLE_MESSAGES);
    setAllMessagesLoaded(false);
    allMessagesLoadedRef.current = false;
    setLoadAllOverlay(null);
    wasNearTopRef.current = false;
    topLoadLockRef.current = false;
    pendingScrollRestoreRef.current = null;
    pendingInitialScrollRef.current = true;
    lastLoadedSessionKeyRef.current = null;

    if (loadAllOverlayTimerRef.current) {
      clearTimeout(loadAllOverlayTimerRef.current);
      loadAllOverlayTimerRef.current = null;
    }
    if (loadAllFinishedTimerRef.current) {
      clearTimeout(loadAllFinishedTimerRef.current);
      loadAllFinishedTimerRef.current = null;
    }
  }, [newSessionTrigger, onSessionIdle, resetStreamingState]);

  /* ---------------------------------------------------------------- */
  /*  Derive processing state for the viewed session                  */
  /* ---------------------------------------------------------------- */


  // The activity indicator always reflects the latest status of the session
  // being viewed — never stale local UI state from the last time it was
  // open. Session ids are concrete before any send, so no pending
  // placeholder entry exists anymore. Background-only work shows in the
  // indicator but is not a response in flight: the composer can send.
  const sessionActivity = (activeSessionId && processingSessions?.get(activeSessionId)) || null;
  const isProcessing = sessionActivity !== null && !sessionActivity.background;
  const canAbortSession = isProcessing && sessionActivity.canInterrupt;

  // Ref mirror so effects can read the latest map without re-running on
  // every activity transition.
  const processingSessionsRef = useRef(processingSessions);
  processingSessionsRef.current = processingSessions;

  const isActiveRef = useRef(isActive);
  const activeSessionIdRef = useRef(activeSessionId);
  isActiveRef.current = isActive;
  activeSessionIdRef.current = activeSessionId;

  const latestRefreshExecutorRef = useRef<(sessionId: string) => Promise<boolean | void>>(
    async () => true,
  );
  latestRefreshExecutorRef.current = async (sessionId: string) => {
    const signal = historyAbortRef.current?.signal;
    const canRequest = () => isActiveRef.current && activeSessionIdRef.current === sessionId;
    const options = { limit: SESSION_MESSAGES_PAGE_SIZE, signal, canRequest };
    const pendingEdit = sessionStore.getSessionSlot(sessionId)?._pendingHistoryEdit;
    let result = await sessionStore.refreshLatestFromServer(sessionId, options);
    // Retry a transient failure while the edit and visit still own this
    // read. A newer edit needs its own terminal signal, and a lasting
    // failure exposes the transcript's existing Retry action.
    for (let attempt = 0; attempt < 2 && result.deferred && pendingEdit?.ready
      && canRequest() && !signal?.aborted && result.slot?._pendingHistoryEdit === pendingEdit; attempt++) {
      result = await sessionStore.refreshLatestFromServer(sessionId, options);
    }
    const slot = result.slot;
    if (slot && !signal?.aborted && activeSessionIdRef.current === sessionId) {
      setHasMoreMessages(slot.hasMore);
      setTotalMessages(slot.total);
      messagesOffsetRef.current = slot.offset;
      if (slot.tokenUsage !== undefined) {
        setTokenBudget((slot.tokenUsage as Record<string, unknown> | null) ?? null);
      }
    }
    return !result.deferred;
  };

  const refreshCoordinatorRef = useRef<ReturnType<typeof createMessageHistoryRefreshCoordinator> | null>(null);
  if (!refreshCoordinatorRef.current) {
    refreshCoordinatorRef.current = createMessageHistoryRefreshCoordinator(
      (sessionId) => latestRefreshExecutorRef.current(sessionId),
      (sessionId) => isActiveRef.current && activeSessionIdRef.current === sessionId,
    );
  }

  const requestLatestMessages = useCallback((sessionId: string, allowNetwork = isActiveRef.current) => (
    refreshCoordinatorRef.current?.request(sessionId, allowNetwork) ?? Promise.resolve()
  ), []);

  /* ---------------------------------------------------------------- */
  /*  Derive chatMessages from the store                              */
  /* ---------------------------------------------------------------- */
  const [pendingUserMessage, setPendingUserMessage] = useState<ChatMessage | null>(null);
  const flushedPendingUserMessageRef = useRef<ChatMessage | null>(null);

  // Hidden Chat tabs keep collecting realtime rows without re-rendering the
  // CSS-hidden tree. Activation itself renders once and reads the latest cache.
  const activeSessionForStore = isActive ? activeSessionId : null;
  const prevActiveForStoreRef = useRef<string | null>(null);
  if (activeSessionForStore !== prevActiveForStoreRef.current) {
    prevActiveForStoreRef.current = activeSessionForStore;
    sessionStore.setActiveSession(activeSessionForStore);
  }

  useEffect(() => {
    if (!pendingUserMessage) {
      flushedPendingUserMessageRef.current = null;
      return;
    }

    if (!activeSessionId) {
      return;
    }

    if (flushedPendingUserMessageRef.current === pendingUserMessage) {
      return;
    }

    const prov = readSelectedProvider();
    const normalized = chatMessageToNormalized(pendingUserMessage, activeSessionId, prov);
    if (normalized) {
      sessionStore.appendRealtime(activeSessionId, normalized);
    }

    flushedPendingUserMessageRef.current = pendingUserMessage;
    setPendingUserMessage(null);
  }, [activeSessionId, pendingUserMessage, sessionStore]);

  const storeMessages = activeSessionId ? sessionStore.getMessages(activeSessionId) : NO_MESSAGES;
  const sideQuestions = useSideQuestions(activeSessionId);

  const activePendingQuestions = useMemo(() => pendingPermissionRequests?.filter(
    (request) => request.sessionId === activeSessionId,
  ), [activeSessionId, pendingPermissionRequests]);
  const chatMessages = useMemo(() => {
    const all = normalizedToChatMessages(storeMessages, !isProcessing, activePendingQuestions);
    // Show pending user message when no session data exists yet (new session, pre-backend-response)
    if (pendingUserMessage && all.length === 0) {
      return [pendingUserMessage];
    }
    // Older pages not loaded yet (`hasMoreMessages`) means a pair older than
    // the oldest loaded row is left out, so it does not jump to the top of
    // the window and move again once those older pages arrive.
    return mergeSideQuestions(all, sideQuestions, {
      hasOlder: hasMoreMessages,
      failedText: t('sideQuestion.failed'),
    });
  }, [storeMessages, isProcessing, activePendingQuestions, pendingUserMessage, sideQuestions, hasMoreMessages, t]);

  /* ---------------------------------------------------------------- */
  /*  addMessage                                                       */
  /* ---------------------------------------------------------------- */

  const addMessage = useCallback((msg: ChatMessage) => {
    if (!activeSessionId) {
      // No session yet — show as pending until the backend creates one
      setPendingUserMessage(msg);
      return;
    }
    const prov = readSelectedProvider();
    const normalized = chatMessageToNormalized(msg, activeSessionId, prov);
    if (normalized) {
      sessionStore.appendRealtime(activeSessionId, normalized);
    }
  }, [activeSessionId, sessionStore]);

  // Mirrors the state into a ref so the two deferred scroll-to-bottom timers
  // can re-read it at fire time. An effect rather than assignments next to each
  // `setIsUserScrolledUp` call, because the setter is also returned from this
  // hook and driven from the composer. A layout effect declared before the unread
  // landing and the follow below, so both see the current value in their commit.
  useLayoutEffect(() => {
    isUserScrolledUpRef.current = isUserScrolledUp;
  }, [isUserScrolledUp]);

  const scrollToBottom = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    container.scrollTop = container.scrollHeight;
  }, []);

  const scrollToBottomAndReset = useCallback(() => {
    scrollToBottom();
    if (allMessagesLoaded) {
      setVisibleMessageCount(INITIAL_VISIBLE_MESSAGES);
      setAllMessagesLoaded(false);
      allMessagesLoadedRef.current = false;
    }
  }, [allMessagesLoaded, scrollToBottom]);

  // Leaves the view where a jump or an unread landing put it. The ref stops the
  // following in the same commit, before the state does, and the recorded
  // position keeps the scroll event that follows from reading as the reader's.
  const settleScroll = useCallback((container: HTMLDivElement, leavesBottom: boolean) => {
    isUserScrolledUpRef.current = leavesBottom;
    setIsUserScrolledUp(leavesBottom);
    scrollPositionRef.current = { height: container.scrollHeight, top: container.scrollTop };
  }, []);

  // Scrolls a row to the middle of the pane, for every jump to a message.
  // Jumping to an earlier row leaves the bottom on purpose, so it stops the
  // following at once: text streaming in before the scroll is reported would
  // pin the view back. The jump is instant so that rows a smooth scroll would
  // pass on the way do not count as read.
  const jumpToRow = useCallback((container: HTMLDivElement, row: HTMLElement) => {
    const paneTop = container.getBoundingClientRect().top;
    const rowBox = row.getBoundingClientRect();
    const rowOffset = rowBox.top + rowBox.height / 2 - paneTop - container.clientHeight / 2;
    const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
    row.scrollIntoView({ block: 'center', behavior: 'instant' });
    settleScroll(container, distanceFromBottom - rowOffset > BOTTOM_REST_TOLERANCE_PX);
  }, [settleScroll]);

  const isNearBottom = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return false;
    const { scrollTop, scrollHeight, clientHeight } = container;
    return scrollHeight - scrollTop - clientHeight < 50;
  }, []);

  const loadOlderMessages = useCallback(
    async (container: HTMLDivElement, restoreScroll = true, fromHistoryStart = false) => {
      if (!isActive) return false;
      if (!container || isLoadingMoreRef.current === historyVisit || isLoadingMoreMessages
        || fullHistoryVisitRef.current === historyVisit) return false;
      if (allMessagesLoadedRef.current) return false;
      if (!hasMoreMessages || !selectedSession || !selectedProject) return false;

      isLoadingMoreRef.current = historyVisit;
      setLoadingOlderVisit(historyVisit);
      const requestScrollState = restoreScroll ? captureScrollRestoreState(container) : null;
      const scrollRestoreRevision = scrollRestoreRevisionRef.current;
      const historyRevision = sessionStore.getSessionSlot(selectedSession.id)?._historyRevision;
      const ownsRequest = () => historyVisitRef.current === historyVisit;

      try {
        const options = { canRequest: ownsRequest, signal: historyAbortRef.current?.signal };
        const previousOffset = messagesOffsetRef.current;
        const result = fromHistoryStart
          ? { slot: await sessionStore.fetchFromServer(selectedSession.id, { ...options, limit: null }), prependedCount: 0 }
          : await sessionStore.fetchMore(selectedSession.id, { ...options, limit: SESSION_MESSAGES_PAGE_SIZE });
        if (!ownsRequest()) return false;
        const { slot } = result;
        if (!slot || slot._historyRevision !== historyRevision) return false;
        if (fromHistoryStart && (slot.status !== 'idle' || slot.hasMore || slot._pendingHistoryEdit)) return false;
        const prependedCount = fromHistoryStart ? Math.max(0, slot.offset - previousOffset) : result.prependedCount;
        setHasMoreMessages(slot.hasMore);
        setTotalMessages(slot.total);
        messagesOffsetRef.current = slot.offset;
        if (slot.tokenUsage !== undefined) {
          setTokenBudget((slot.tokenUsage as Record<string, unknown> | null) ?? null);
        }

        if (prependedCount === 0) {
          if (!slot.hasMore) {
            allMessagesLoadedRef.current = true;
            setAllMessagesLoaded(true);
            if (loadAllOverlayTimerRef.current) {
              clearTimeout(loadAllOverlayTimerRef.current);
              loadAllOverlayTimerRef.current = null;
            }
            setLoadAllOverlay((overlay) => overlay?.phase === 'offer' ? null : overlay);
          }
          return false;
        }

        if (requestScrollState && scrollRestoreRevisionRef.current === scrollRestoreRevision) {
          pendingScrollRestoreRef.current = latestScrollRestoreState(container, requestScrollState);
        }
        setVisibleMessageCount((prev) => prev + SESSION_MESSAGES_PAGE_SIZE);
        if (!slot.hasMore) {
          allMessagesLoadedRef.current = true;
          setAllMessagesLoaded(true);
          if (loadAllOverlayTimerRef.current) {
            clearTimeout(loadAllOverlayTimerRef.current);
            loadAllOverlayTimerRef.current = null;
          }
          setLoadAllOverlay((overlay) => overlay?.phase === 'offer' ? null : overlay);
        }
        return true;
      } finally {
        if (isLoadingMoreRef.current === historyVisit) isLoadingMoreRef.current = null;
        setLoadingOlderVisit((owner) => owner === historyVisit ? null : owner);
      }
    },
    [hasMoreMessages, historyVisit, isActive, isLoadingMoreMessages, selectedProject, selectedSession, sessionStore],
  );

  const handleScroll = useCallback(async () => {
    if (!isActive) return;
    const container = scrollContainerRef.current;
    if (!container) return;

    const nearBottom = isNearBottom();
    // The 50px band around the bottom is too coarse to read intent while a
    // reply streams in: the view is re-pinned ten times a second, so a slow
    // upward drag never covers 50px between two pins and could not get away.
    // Direction settles it instead. Moving up off the bottom edge stops the
    // following at once, and only moving back down (or landing on the edge)
    // resumes it. A shrinking transcript also lowers scrollTop, as does the
    // rebound of an overscroll, and neither is the reader moving up: the first
    // is told apart by the height, the second by ending on the edge.
    const previousPosition = scrollPositionRef.current;
    const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
    const movedUp = container.scrollTop < previousPosition.top
      && container.scrollHeight >= previousPosition.height;
    const movedDown = container.scrollTop > previousPosition.top;
    const restsOnBottom = distanceFromBottom <= BOTTOM_REST_TOLERANCE_PX;
    // Rows also grow after they are on screen (highlighting, fonts, images), and
    // the browser's scroll anchoring then shifts the view down by part of that
    // growth and reports it as a scroll. That leaves a gap below, but the reader
    // has not moved, so it must not stop the following. Without a recorded
    // position there is no growth to speak of, and the scroll is the reader's.
    const grewBy = container.scrollHeight - previousPosition.height;
    const shiftedBy = container.scrollTop - previousPosition.top;
    const isLayoutShift = previousPosition.height > 0 && grewBy > 0 && shiftedBy >= 0 && shiftedBy <= grewBy;
    setIsUserScrolledUp((wasScrolledUp) => {
      if (isLayoutShift && !restsOnBottom) return wasScrolledUp;
      if (!nearBottom || (movedUp && !restsOnBottom)) return true;
      // Still on the edge but on the way up is the start of a jump to an
      // earlier row (revealMessage), which has already stopped the following.
      if (movedDown || (restsOnBottom && !movedUp)) return false;
      return wasScrolledUp;
    });
    scrollPositionRef.current = {
      height: container.scrollHeight,
      top: container.scrollTop,
    };

    const scrolledNearTop = container.scrollTop < 100;

    // "Load all" prompt: appear (with fade-in) when the user reaches the top
    if (scrolledNearTop && hasMoreMessages && !allMessagesLoadedRef.current
      && !isLoadingAllMessages && loadAllPhase !== 'finished') {
      if (!wasNearTopRef.current) {
        wasNearTopRef.current = true;
        if (loadAllOverlayTimerRef.current) clearTimeout(loadAllOverlayTimerRef.current);

        setLoadAllOverlay({ visit: historyVisit, phase: 'offer' });
        loadAllOverlayTimerRef.current = setTimeout(() => {
          setLoadAllOverlay((overlay) => overlay?.visit === historyVisit && overlay.phase === 'offer' ? null : overlay);
          loadAllOverlayTimerRef.current = null;
        }, 2500);
      }
    } else if (!scrolledNearTop) {
      wasNearTopRef.current = false;
    }

    if (!allMessagesLoadedRef.current) {
      if (!scrolledNearTop) { topLoadLockRef.current = false; return; }
      if (topLoadLockRef.current) {
        if (container.scrollTop > 20) topLoadLockRef.current = false;
        return;
      }
      const didLoad = await loadOlderMessages(container);
      if (didLoad) topLoadLockRef.current = true;
    }
  }, [hasMoreMessages, historyVisit, isActive, isLoadingAllMessages, isNearBottom, loadAllPhase, loadOlderMessages]);

  const unreadSlot = activeSessionId ? sessionStore.getSessionSlot(activeSessionId) : null;
  const unreadEdit = unreadSlot?._pendingHistoryEdit;
  const { unreadIndex, blockBottomFollow, cancelUnreadLanding, retryUnreadPage: retryOlderUnreadPage } = useUnreadResponseNavigation({
    sessionId: isActive ? activeSessionId : null,
    messages: chatMessages,
    containerRef: scrollContainerRef,
    ready: Boolean(isActive && unreadSlot?.fetchedAt && unreadSlot.status !== 'loading'
      && (!unreadEdit || (unreadEdit.localCut && !unreadEdit.ready))
      && !isLoadingSessionMessages && lastLoadedSessionKeyRef.current === `${activeSessionId}:${selectedProject?.projectId}`),
    hasMore: Boolean(unreadSlot?.hasMore),
    localEdit: unreadEdit?.localReadPosition,
    projectEditBoundary: unreadEdit?.projectReadBoundary,
    reconciledEdit: unreadSlot?._reconciledHistoryEdit,
    historyRevision: unreadSlot?._historyRevision,
    historyOffset: unreadSlot?.offset,
    canLoadOlder: !unreadEdit && hasMoreMessages && !isLoadingAllMessages && !isLoadingMoreMessages
      && isLoadingMoreRef.current !== historyVisit,
    searchNavigation,
    revealPending: pendingReveal !== null && pendingReveal.sessionId === activeSessionId,
    initialHistoryFailed: unreadSlot?.status === 'error' && !unreadSlot.fetchedAt && !isLoadingSessionMessages,
    scrolledUp: isUserScrolledUp,
    loadOlder: loadOlderMessages,
    visibleMessageCount,
    widenWindow: (count) => setVisibleMessageCount((current) => Math.max(current, count)),
    onLanding: () => {
      scrollRestoreRevisionRef.current++;
      pendingScrollRestoreRef.current = null;
      pendingInitialScrollRef.current = false;
      const container = scrollContainerRef.current;
      if (!container) return;
      settleScroll(container, container.scrollHeight - container.scrollTop - container.clientHeight > BOTTOM_REST_TOLERANCE_PX);
    },
  });

  const retryUnreadPage = isActive && activeSessionId && unreadSlot?._pendingHistoryEdit?.ready && unreadSlot.status === 'error'
    ? () => { void requestLatestMessages(activeSessionId); }
    : retryOlderUnreadPage;

  // Follows a row that grows in place. A streamed reply is one row rewritten on
  // every tick, and a tool result lands inside the row of its call, so neither
  // changes the row count the deferred scroll below waits for: the newest text ran off
  // the bottom of the view until the next row arrived. `chatMessages` changes
  // identity only when the transcript's data does, which is the signal here.
  //
  // A layout effect, so the view is pinned in the frame the text appears in
  // rather than a beat later. Its place among the layout effects matters. It
  // runs after the unread landing, which has moved the view and says so in the
  // ref while `isUserScrolledUp` is still this render's value, and before the
  // history restore below, which clears the pending restore it looks at.
  useLayoutEffect(() => {
    if (!isActive || isUserScrolledUp || isUserScrolledUpRef.current) return;
    const container = scrollContainerRef.current;
    if (!container || chatMessages.length === 0) return;
    if (isLoadingMoreRef.current === historyVisit || fullHistoryVisitRef.current === historyVisit
      || revealRequestRef.current?.visit === historyVisit || pendingScrollRestoreRef.current) return;
    if (searchScrollActiveRef.current || blockBottomFollow.current) return;

    container.scrollTop = container.scrollHeight;
  }, [blockBottomFollow, chatMessages, historyVisit, isActive, isUserScrolledUp]);

  const wasChatActiveRef = useRef(isActive);
  useLayoutEffect(() => {
    const becameActive = isActive && !wasChatActiveRef.current;
    wasChatActiveRef.current = isActive;
    if (!isActive || !scrollContainerRef.current) return;

    const container = scrollContainerRef.current;
    if (pendingScrollRestoreRef.current) {
      const { height, top, anchor, anchorOffset } = pendingScrollRestoreRef.current;
      if (anchor?.isConnected && anchorOffset !== null) {
        const nextAnchorOffset = (
          anchor.getBoundingClientRect().top
          - container.getBoundingClientRect().top
        );
        container.scrollTop += nextAnchorOffset - anchorOffset;
      } else {
        container.scrollTop = top + Math.max(container.scrollHeight - height, 0);
      }
      pendingScrollRestoreRef.current = null;
      return;
    }

    if (becameActive && !searchNavigation && !blockBottomFollow.current && unreadIndex < 0) {
      container.scrollTop = isUserScrolledUp
        ? scrollPositionRef.current.top
        : container.scrollHeight;
    }
  }, [blockBottomFollow, chatMessages.length, isActive, isUserScrolledUp, searchNavigation, unreadIndex]);

  // Reset scroll/pagination state on session change
  useEffect(() => {
    pendingInitialScrollRef.current = true;
    setVisibleMessageCount(INITIAL_VISIBLE_MESSAGES);
    topLoadLockRef.current = false;
    pendingScrollRestoreRef.current = null;
    wasNearTopRef.current = false;
    setIsUserScrolledUp(false);
  }, [selectedProject?.projectId, selectedSession?.id]);

  // Initial scroll to bottom — robust to lazy content reflow.
  // The previous implementation fired one scrollToBottom() at +200ms and
  // cleared the pending flag. When markdown blocks, code highlighting, or
  // images finished rendering after that window, scrollHeight grew but
  // nothing re-anchored the viewport, leaving the chat tab visually
  // "scrolled way up" with the latest assistant message off-screen.
  //
  // This version re-scrolls every animation frame while scrollHeight is
  // still growing, capped at ~1s (60 frames) or 3 consecutive stable
  // frames. Cancels cleanly on session change via the pending flag.
  useEffect(() => {
    if (!isActive) return;
    if (blockBottomFollow.current || !pendingInitialScrollRef.current || !scrollContainerRef.current || isLoadingSessionMessages) return;
    if (chatMessages.length === 0) { pendingInitialScrollRef.current = false; return; }
    if (searchScrollActiveRef.current) { pendingInitialScrollRef.current = false; return; }

    const container = scrollContainerRef.current;
    let frame = 0;
    let lastHeight = 0;
    let stableCount = 0;
    let rafId = 0;

    const tick = () => {
      if (blockBottomFollow.current || searchScrollActiveRef.current
        || !pendingInitialScrollRef.current || !scrollContainerRef.current) return;
      container.scrollTop = container.scrollHeight;
      if (container.scrollHeight === lastHeight) {
        stableCount++;
      } else {
        stableCount = 0;
        lastHeight = container.scrollHeight;
      }
      frame++;
      if (stableCount < 3 && frame < 60) {
        rafId = requestAnimationFrame(tick);
      } else {
        pendingInitialScrollRef.current = false;
      }
    };
    rafId = requestAnimationFrame(tick);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [blockBottomFollow, chatMessages.length, isActive, isLoadingSessionMessages, scrollToBottom, searchNavigation]);

  // Session replay/subscription remains active regardless of which main tab is
  // visible. Only persisted-history HTTP traffic is visibility-gated below.
  useEffect(() => {
    if (!selectedSession || !selectedProject || !ws) return;

    statusCheckSentAtRef.current.set(selectedSession.id, Date.now());
    sendMessage({
      type: 'chat.subscribe',
      sessions: [{
        sessionId: selectedSession.id,
        lastSeq: lastSeqRef.current.get(selectedSession.id) ?? 0,
        historyRevision: sessionStore.getSessionSlot(selectedSession.id)?._historyRevision ?? 0,
      }],
    });
  }, [lastSeqRef, selectedProject, selectedSession, sendMessage, sessionStore, statusCheckSentAtRef, ws]);

  // Main session loading effect — store-based.
  //
  // The dependency list is deliberately narrower than the values the body
  // reads. `selectedSession` is tracked by id only, so a websocket-driven list
  // refresh that hands back a new object for the same session does not reload
  // it; `currentSessionId` is read as the previously-loaded session (the body
  // itself is what advances it), so listing it would re-enter the effect right
  // after every load. Both are always current when the effect does run,
  // because React recreates the closure on each render.
  useEffect(() => {
    if (!selectedSessionId || !selectedProjectId) {
      initialHistoryRequestRef.current = null;
      setIsLoadingSessionMessages(false);
      // A freshly created session can be mid-run before the router has a
      // canonical selectedSession (the URL effect synthesizes one on the
      // next render). Keep the active view intact instead of wiping it — but
      // only for a response in flight: a session whose turn has ended with
      // background work still running has a canonical id, so a missing
      // selection there is a real navigation away.
      const activity = currentSessionId ? processingSessionsRef.current?.get(currentSessionId) : undefined;
      if (activity && !activity.background) {
        return;
      }

      resetStreamingState();
      setCurrentSessionId(null);
      messagesOffsetRef.current = 0;
      setHasMoreMessages(false);
      setTotalMessages(0);
      setTokenBudget(null);
      lastLoadedSessionKeyRef.current = null;
      return;
    }

    if (!isActive) {
      if (initialHistoryRequestRef.current) lastLoadedSessionKeyRef.current = null;
      initialHistoryRequestRef.current = null;
      setIsLoadingSessionMessages(false);
      return;
    }

    if (initialHistoryRequestRef.current?.visit === historyVisit) return;
    initialHistoryRequestRef.current = null;
    const sessionKey = `${selectedSessionId}:${selectedProjectId}`;

    const existingSlot = sessionStore.getSessionSlot(selectedSessionId);
    const isCurrentHydratedSession =
      lastLoadedSessionKeyRef.current === sessionKey
      && Boolean(existingSlot?.fetchedAt);

    // Returning from another tab must not reset pagination or scroll. Refresh
    // a stale hydrated session through the bounded tail path instead.
    if (isCurrentHydratedSession && existingSlot) {
      setHasMoreMessages(existingSlot.hasMore);
      setTotalMessages(existingSlot.total);
      messagesOffsetRef.current = existingSlot.offset;
      if (existingSlot.tokenUsage !== undefined) {
        setTokenBudget((existingSlot.tokenUsage as Record<string, unknown> | null) ?? null);
      }
      if (sessionStore.isStale(selectedSessionId)) {
        void requestLatestMessages(selectedSessionId);
      }
      return;
    }

    const sessionChanged = currentSessionId !== null && currentSessionId !== selectedSessionId;
    if (sessionChanged) {
      resetStreamingState();
    }

    // Reset pagination/scroll state
    messagesOffsetRef.current = 0;
    setHasMoreMessages(false);
    setTotalMessages(0);
    setVisibleMessageCount(INITIAL_VISIBLE_MESSAGES);
    setAllMessagesLoaded(false);
    allMessagesLoadedRef.current = false;
    setLoadAllOverlay(null);
    wasNearTopRef.current = false;
    if (loadAllOverlayTimerRef.current) clearTimeout(loadAllOverlayTimerRef.current);
    if (loadAllFinishedTimerRef.current) clearTimeout(loadAllFinishedTimerRef.current);

    if (sessionChanged) {
      setTokenBudget(null);
    }

    setCurrentSessionId(selectedSessionId);

    lastLoadedSessionKeyRef.current = sessionKey;

    // Fetch from server → store updates → chatMessages re-derives automatically
    setIsLoadingSessionMessages(true);
    const request = { visit: historyVisit };
    initialHistoryRequestRef.current = request;
    const ownsRequest = () => historyVisitRef.current === historyVisit && initialHistoryRequestRef.current === request;
    const options = {
      limit: SESSION_MESSAGES_PAGE_SIZE,
      offset: 0,
      canRequest: ownsRequest,
      signal: historyAbortRef.current?.signal,
    };
    const loadInitialHistory = async () => {
      while (ownsRequest() && !options.signal?.aborted) {
        const slot = await sessionStore.fetchFromServer(selectedSessionId, options);
        // A null slot on the same visit means an edit invalidated the page.
        if (slot) return slot;
      }
      return null;
    };
    void loadInitialHistory().then(slot => {
      if (!ownsRequest()) return;
      initialHistoryRequestRef.current = null;
      if (slot) {
        setHasMoreMessages(slot.hasMore);
        setTotalMessages(slot.total);
        messagesOffsetRef.current = slot.offset;
        if (slot.tokenUsage !== undefined) {
          setTokenBudget((slot.tokenUsage as Record<string, unknown> | null) ?? null);
        }
      }
      setIsLoadingSessionMessages(false);
    }).catch(() => {
      if (!ownsRequest()) return;
      initialHistoryRequestRef.current = null;
      setIsLoadingSessionMessages(false);
    });
  }, [
    historyVisit,
    isActive,
    resetStreamingState,
    requestLatestMessages,
    selectedProjectId,
    selectedSessionId,
    sessionStore,
  ]);

  // Hidden refresh signals are coalesced. An initial page load supersedes a
  // pending latest refresh for an unhydrated/loading slot; otherwise activation
  // flushes exactly one request for the selected session.
  useEffect(() => {
    if (!isActive || !activeSessionId) return;

    const slot = sessionStore.getSessionSlot(activeSessionId);
    if (!slot?.fetchedAt || slot.status === 'loading') {
      refreshCoordinatorRef.current?.discardPending(activeSessionId);
      return;
    }

    void refreshCoordinatorRef.current?.flushPending(activeSessionId);
  }, [activeSessionId, isActive, sessionStore]);

  // External message update (e.g. WebSocket reconnect, background refresh)
  useEffect(() => {
    if (!externalMessageUpdate || !selectedSession || !selectedProject) return;

    const reloadExternalMessages = async () => {
      try {
        // Skip store refresh during active streaming
        if (!isProcessing) {
          const shouldStickToBottom = isActiveRef.current && !searchScrollActiveRef.current && isNearBottom();
          const scrollRevision = scrollRestoreRevisionRef.current;
          const scrollOwner = bottomFollowOwnerRef.current;
          await requestLatestMessages(selectedSession.id);

          if (shouldStickToBottom) {
            setTimeout(() => {
              if (bottomFollowOwnerRef.current === scrollOwner && scrollRestoreRevisionRef.current === scrollRevision
                && revealRequestRef.current?.visit !== historyVisitRef.current
                && isLoadingMoreRef.current !== historyVisitRef.current
                && fullHistoryVisitRef.current !== historyVisitRef.current
                && !pendingScrollRestoreRef.current && !searchScrollActiveRef.current && !blockBottomFollow.current && !isUserScrolledUpRef.current) {
                scrollToBottom();
              }
            }, 200);
          }
        }
      } catch (error) {
        console.error('Error reloading messages from external update:', error);
      }
    };

    reloadExternalMessages();
  }, [
    blockBottomFollow,
    externalMessageUpdate,
    isNearBottom,
    requestLatestMessages,
    scrollToBottom,
    selectedProject,
    selectedSession,
    isProcessing,
  ]);

  // Once the initial page is usable, search owns the viewport until its jump settles.
  const searchProjectId = selectedProject?.projectId;
  // This is the initial page's lifecycle, independent of the search's own
  // request temporarily moving the store slot back to loading or error.
  const searchReady = !isLoadingSessionMessages && (searchProjectId
    ? lastLoadedSessionKeyRef.current === `${activeSessionId}:${searchProjectId}`
    : chatMessages.length > 0);
  const fetchSearchHistory = sessionStore.fetchFromServer;
  const readSearchMessages = sessionStore.getMessages;
  const readSearchSlot = sessionStore.getSessionSlot;
  const searchSlot = activeSessionId ? readSearchSlot(activeSessionId) : undefined;
  const searchEdit = searchSlot?._pendingHistoryEdit;
  const searchRevision = searchSlot?._historyRevision;
  const searchWaitsForEdit = Boolean(searchEdit && !searchEdit.ready);
  const quoteSearchMessages = searchSelection?.target.quote !== undefined ? chatMessages : null;
  useEffect(() => {
    if (!isActive || !searchReady || !searchNavigation || !searchSelection || searchWaitsForEdit) return;
    const { sessionId, target } = searchSelection;
    let cancelled = false;
    const signal = historyAbortRef.current?.signal;
    let scrollTimer: ReturnType<typeof setTimeout> | undefined;
    const ownsSearch = () => !signal?.aborted && isActiveRef.current && activeSessionIdRef.current === sessionId
      && activeSearchRef.current === searchSelection && readSearchSlot(sessionId)?._historyRevision === searchRevision;
    const canSearch = () => !cancelled && ownsSearch();
    const finishSearch = (landed = false) => {
      if (!landed && (!quoteSelection || quoteSelection.onEntry)) {
        pendingInitialScrollRef.current = true;
      }
      setSettledSearch({ sidebar: sidebarSearch, quote: quoteSelection });
    };

    const scrollToTarget = async () => {
      const pendingEdit = readSearchSlot(sessionId)?._pendingHistoryEdit;
      // A quote that is fully present on the loaded page can jump immediately.
      // A partial match still needs the older transcript, and an edit needs reconciliation.
      const loadedQuoteSource = quoteSearchMessages && hasCertainQuoteSource(quoteSearchMessages, target);
      if (searchProjectId && (pendingEdit || (!allMessagesLoadedRef.current && !loadedQuoteSource))) {
        // Fetch the whole transcript, then render only the window the hit needs.
        let history = searchHistoryRef.current;
        if (history?.selection !== searchSelection || history.signal !== signal || history.revision !== searchRevision) {
          const options = { limit: null, offset: 0, canRequest: ownsSearch, signal };
          const request = async () => {
            const slot = await fetchSearchHistory(sessionId, options);
            if (ownsSearch() && (!slot || (slot._pendingHistoryEdit?.ready && slot.status === 'error'))) {
              return fetchSearchHistory(sessionId, options);
            }
            return slot;
          };
          history = { selection: searchSelection, revision: searchRevision, signal, request: request().catch(() => null) };
          searchHistoryRef.current = history;
        }
        const slot = await history.request;
        if (readSearchSlot(sessionId)?._pendingHistoryEdit) {
          if (searchHistoryRef.current === history) searchHistoryRef.current = null;
          // A cut can invalidate the request, while an error after it settles
          // lets the reader resume normal navigation and reselect the result.
          if (canSearch() && slot?.status === 'error') finishSearch();
          return;
        }
        if (!slot && !ownsSearch() && searchHistoryRef.current === history) searchHistoryRef.current = null;
        if (!canSearch()) return;
        if (slot?.status === 'idle') {
          setHasMoreMessages(slot.hasMore);
          setTotalMessages(slot.total);
          messagesOffsetRef.current = slot.offset;
          setAllMessagesLoaded(!slot.hasMore);
          allMessagesLoadedRef.current = !slot.hasMore;
        }
      }
      if (!canSearch()) return;

      const messagesForSearch = normalizedToChatMessages(readSearchMessages(sessionId), !isProcessing, activePendingQuestions);
      const renderedTranscript = mergeSideQuestions(messagesForSearch, sideQuestionStore.forSession(sessionId), {
        hasOlder: readSearchSlot(sessionId)?.hasMore,
        failedText: t('sideQuestion.failed'),
      });
      const candidates = target.quote !== undefined ? renderedTranscript : messagesForSearch;
      const targetIndex = findSearchTargetIndex(candidates, target);
      if (targetIndex < 0) {
        finishSearch();
        return;
      }

      const targetMessage = candidates[targetIndex];
      const targetKey = getMessageKeys(renderedTranscript).get(targetMessage);
      if (targetKey === undefined) {
        finishSearch();
        return;
      }
      const requiredVisibleCount = resolveSearchWindowSize(
        renderedTranscript.length, renderedTranscript.indexOf(targetMessage), SEARCH_TARGET_CONTEXT_MESSAGES,
      );
      setVisibleMessageCount((previous) => Math.max(previous, requiredVisibleCount));

      const scrollToRenderedTarget = (retriesLeft: number) => {
        if (!canSearch()) return;
        const container = scrollContainerRef.current;
        const row = container && findRenderedSearchTarget(container, targetKey);
        if (row) {
          scrollRestoreRevisionRef.current++;
          pendingScrollRestoreRef.current = null;
          jumpToRow(container, row);
          cancelUnreadLanding();
          pendingInitialScrollRef.current = false;
          row.classList.add('search-highlight-flash');
          setTimeout(() => row.classList.remove('search-highlight-flash'), 4000);
          finishSearch(true);
        } else if (retriesLeft > 0) {
          scrollTimer = setTimeout(() => scrollToRenderedTarget(retriesLeft - 1), SEARCH_SCROLL_RETRY_DELAY_MS);
        } else {
          finishSearch();
        }
      };

      scrollTimer = setTimeout(() => scrollToRenderedTarget(SEARCH_SCROLL_RETRIES), SEARCH_SCROLL_RETRY_DELAY_MS);
    };

    void scrollToTarget();
    return () => {
      cancelled = true;
      clearTimeout(scrollTimer);
    };
  }, [activePendingQuestions, cancelUnreadLanding, fetchSearchHistory, historyVisit, isActive, isProcessing, jumpToRow, quoteSearchMessages, quoteSelection, readSearchMessages,
    readSearchSlot, searchEdit, searchNavigation, searchProjectId, searchReady, searchRevision, searchSelection, searchWaitsForEdit,
    sidebarSearch, t]);

  // Initial token usage fetch for providers with file-backed usage data.
  useEffect(() => {
    if (!selectedSession?.id) {
      setTokenBudget(null);
      return;
    }
    const fetchInitialTokenUsage = async () => {
      try {
        // The provider module resolves storage and provider details from the session id.
        const response = await api.providers.sessionTokenUsage(selectedSession.id);
        if (response.ok) {
          const payload = await response.json();
          setTokenBudget(payload.data ?? null);
        } else {
          setTokenBudget(null);
        }
      } catch (error) {
        console.error('Failed to fetch initial token usage:', error);
      }
    };
    fetchInitialTokenUsage();
  }, [selectedSession?.id]);

  const visibleMessages = useMemo(() => {
    if (chatMessages.length <= visibleMessageCount) return chatMessages;
    return chatMessages.slice(-visibleMessageCount);
  }, [chatMessages, visibleMessageCount]);

  useEffect(() => {
    if (!isActive) return;
    const container = scrollContainerRef.current;
    if (!container) return;
    scrollPositionRef.current = { height: container.scrollHeight, top: container.scrollTop };
  });

  useEffect(() => {
    if (!isActive) return;
    if (!scrollContainerRef.current || chatMessages.length === 0) return;
    if (isLoadingMoreRef.current === historyVisit || isLoadingMoreMessages || isLoadingAllMessages
      || pendingScrollRestoreRef.current) return;
    if (searchScrollActiveRef.current) return;

    if (!isUserScrolledUp && revealRequestRef.current?.visit !== historyVisit) {
      const scrollRevision = scrollRestoreRevisionRef.current;
      setTimeout(() => {
        if (bottomFollowOwnerRef.current === bottomFollowOwner && scrollRestoreRevisionRef.current === scrollRevision
          && revealRequestRef.current?.visit !== historyVisit && fullHistoryVisitRef.current !== historyVisit
          && isLoadingMoreRef.current !== historyVisit && !pendingScrollRestoreRef.current
          && !searchScrollActiveRef.current && !blockBottomFollow.current && !isUserScrolledUpRef.current) {
          scrollToBottom();
        }
      }, 50);
    }
  }, [blockBottomFollow, bottomFollowOwner, chatMessages.length, historyVisit, isActive,
    isLoadingAllMessages, isLoadingMoreMessages, isUserScrolledUp, scrollToBottom]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    container.addEventListener('scroll', handleScroll);
    return () => container.removeEventListener('scroll', handleScroll);
  }, [handleScroll]);

  // "Load all" overlay visibility is driven by scroll-to-top in handleScroll;
  // timers are cleared on session change via the reset effect above.

  const loadAllMessages = useCallback(async () => {
    if (!isActive) return;
    if (!selectedSession || !selectedProject) return;
    if (fullHistoryVisitRef.current === historyVisit) return;
    const ownsRequest = () => historyVisitRef.current === historyVisit;
    const requestSessionId = selectedSession.id;
    fullHistoryVisitRef.current = historyVisit;
    setLoadAllOverlay({ visit: historyVisit, phase: 'loading' });
    if (loadAllOverlayTimerRef.current) {
      clearTimeout(loadAllOverlayTimerRef.current);
      loadAllOverlayTimerRef.current = null;
    }

    const container = scrollContainerRef.current;
    const requestScrollState = container ? captureScrollRestoreState(container) : null;
    const scrollRestoreRevision = scrollRestoreRevisionRef.current;

    try {
      const slot = await sessionStore.fetchFromServer(requestSessionId, {
        limit: null,
        offset: 0,
        canRequest: ownsRequest,
        signal: historyAbortRef.current?.signal,
      });

      if (!ownsRequest()) return;

      if (slot?.status === 'idle' && !slot.hasMore && !slot._pendingHistoryEdit) {
        if (container && requestScrollState && scrollRestoreRevisionRef.current === scrollRestoreRevision) {
          pendingScrollRestoreRef.current = latestScrollRestoreState(container, requestScrollState);
        }

        setHasMoreMessages(false);
        setTotalMessages(slot.total);
        messagesOffsetRef.current = slot.offset;
        setVisibleMessageCount(Infinity);
        allMessagesLoadedRef.current = true;
        setAllMessagesLoaded(true);
        setLoadAllOverlay({ visit: historyVisit, phase: 'finished' });
        if (loadAllFinishedTimerRef.current) clearTimeout(loadAllFinishedTimerRef.current);
        loadAllFinishedTimerRef.current = setTimeout(() => {
          setLoadAllOverlay((overlay) => overlay?.visit === historyVisit ? null : overlay);
          loadAllFinishedTimerRef.current = null;
        }, 2500);
      } else {
        wasNearTopRef.current = false;
        setLoadAllOverlay(null);
      }
    } catch (error) {
      if (!ownsRequest()) return;
      console.error('Error loading all messages:', error);
      wasNearTopRef.current = false;
      setLoadAllOverlay(null);
    } finally {
      if (fullHistoryVisitRef.current === historyVisit) fullHistoryVisitRef.current = null;
    }
  }, [historyVisit, isActive, selectedSession, selectedProject, sessionStore]);

  /**
   * Fetches the whole transcript into the store and returns it, without
   * touching the render window.
   *
   * Export needs every message; the screen does not. Keeping those separate is
   * why exporting a long conversation no longer silently produces a file
   * containing only its last page.
   */
  const loadFullTranscript = useCallback(async (): Promise<ChatMessage[]> => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) throw new Error('There is no active transcript to export');

    const slot = await sessionStore.fetchFromServer(sessionId, {
      limit: null,
      offset: 0,
      canRequest: () => activeSessionIdRef.current === sessionId,
    });
    if (!slot || slot.status !== 'idle' || slot.hasMore || slot._pendingHistoryEdit
      || activeSessionIdRef.current !== sessionId
      || slot._historyRevision !== sessionStore.getSessionSlot(sessionId)?._historyRevision) {
      throw new Error('Complete transcript is not available for export');
    }

    // The whole transcript is loaded (`limit: null`), so there is no older
    // page left to protect a pair against: `hasOlder` is false here even
    // though the live view may still have more pages pending.
    return mergeSideQuestions(
      normalizedToChatMessages(slot.merged),
      sideQuestionStore.forSession(sessionId),
      { hasOlder: false, failedText: t('sideQuestion.failed') },
    );
  }, [sessionStore, t]);

  const loadEarlierMessages = useCallback(() => {
    setVisibleMessageCount((prev) => prev + 100);
  }, []);

  // Brings one row into view even when it is outside the visible window or
  // sits in a lazy row that has not mounted: widen the window to include it,
  // then scroll to the row's wrapper, which is in the DOM as soon as the row
  // is inside the window, mounted or not.
  const revealMessage = useCallback((message: ChatMessage) => {
    const search = activeSearchRef.current;
    if (search) {
      activeSearchRef.current = null;
      setSettledSearch({ sidebar: sidebarSearch, quote: quoteSelection });
    }
    const request = { sessionId: activeSessionId, visit: historyVisit };
    revealRequestRef.current = request;
    scrollRestoreRevisionRef.current++;
    pendingScrollRestoreRef.current = null;
    setPendingReveal(request);
    cancelUnreadLanding();
    pendingInitialScrollRef.current = false;
    const index = chatMessages.indexOf(message);
    if (index >= 0) {
      setVisibleMessageCount((prev) => visibleCountToReveal(chatMessages.length, index, prev));
    }

    const finishReveal = () => {
      if (revealRequestRef.current === request) revealRequestRef.current = null;
      setPendingReveal((current) => current === request ? null : current);
    };
    const attempt = (remaining: number) => {
      if (revealRequestRef.current !== request || historyVisitRef.current !== historyVisit
        || activeSessionIdRef.current !== request.sessionId) {
        finishReveal();
        return;
      }
      const container = scrollContainerRef.current;
      // The widened window commits after this frame, so the row can be absent
      // on the first attempts; only the last one may settle for the nearest
      // row (a hit collapsed inside a tool group carries the group's
      // timestamp), or the first attempt scrolls to an unrelated row and the
      // retries never run.
      const element = container ? findRenderedMessageElement(container, message.timestamp, remaining === 0) : null;
      if (container && element) {
        jumpToRow(container, element);
        finishReveal();
        return;
      }
      if (remaining > 0) {
        requestAnimationFrame(() => attempt(remaining - 1));
      } else {
        finishReveal();
      }
    };
    requestAnimationFrame(() => attempt(10));
  }, [activeSessionId, cancelUnreadLanding, chatMessages, historyVisit, jumpToRow, quoteSelection, sidebarSearch]);

  // Scrolls to the reply a quote in a later turn was taken from, and flashes
  // it. Goes through the search jump because it needs the same things: the
  // rest of the transcript when the reply is on an older page, a window wide
  // enough to render it, and no scroll at all when nothing matches.
  const revealQuoteSource = useCallback((quote: string, quotedAt?: ChatMessage['timestamp']) => {
    if (!activeSessionId) return;
    searchScrollActiveRef.current = true;
    setQuoteJump({ visit: historyVisit, sidebarSearch, sessionId: activeSessionId, target: { quote, quotedAt }, onEntry: false });
  }, [activeSessionId, historyVisit, sidebarSearch]);

  return {
    chatMessages,
    addMessage,
    sessionActivity,
    isProcessing,
    canAbortSession,
    currentSessionId,
    setCurrentSessionId,
    isLoadingSessionMessages,
    isLoadingMoreMessages,
    hasMoreMessages,
    totalMessages,
    isUserScrolledUp,
    setIsUserScrolledUp,
    tokenBudget,
    setTokenBudget,
    visibleMessageCount,
    visibleMessages,
    unreadIndex,
    retryUnreadPage,
    loadEarlierMessages,
    revealMessage,
    revealQuoteSource,
    loadAllMessages,
    loadFullTranscript,
    allMessagesLoaded,
    isLoadingAllMessages,
    loadAllJustFinished,
    showLoadAllOverlay,
    createDiff,
    scrollContainerRef,
    scrollToBottom,
    scrollToBottomAndReset,
    handleScroll,
    requestLatestMessages,
  };
}
