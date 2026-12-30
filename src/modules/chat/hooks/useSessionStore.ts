/**
 * Session-keyed message store.
 *
 * Holds per-session state in a Map keyed by sessionId.
 * Session switch = change activeSessionId pointer. No clearing. Old data stays.
 * WebSocket handler = store.appendRealtime(msg.sessionId, msg). One line.
 * No localStorage for messages. Backend JSONL is the source of truth.
 */

import { useCallback, useMemo, useRef, useState } from 'react';

import { api } from '@/shared/api';
import type { LLMProvider, LocalEditReadPosition, NormalizedMessage, SessionReadPosition, SideQuestion } from '@/shared/types';
import { classifyResponse, createCachedEditReadBoundary, getRetainedEditReadBoundary, getSessionReadSnapshot, reconcileSessionReadPositionAfterEdit } from '@/shared/utils';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import { sideQuestionStore } from '@/modules/chat/hooks/useSideQuestions';
import { removeOptimisticUserEchoes } from '@/modules/chat/utils/sessionMessageReconciliation';
import { serverNowIso } from '@/shared/serverClock';
import {
  hasReachedCachedTailTimeBoundary,
  mergeLatestServerPage,
  mergeOlderServerPage,
  planLatestPageBridge,
  resolveLatestPagePagination,
  SESSION_MESSAGES_PAGE_SIZE,
} from '@/modules/chat/utils/sessionMessagePagination';
import type { SessionMessagesRequestOptions } from '@/modules/chat/utils/sessionMessagePagination';

// ─── NormalizedMessage (mirrors server/adapters/types.js) ────────────────────


// ─── Per-session slot ────────────────────────────────────────────────────────

export type SessionStatus = 'idle' | 'loading' | 'streaming' | 'error';

type HistoryEditBoundary = { provider: 'claude' | 'codex'; throughId: string | null };

export type SessionSlot = {
  serverMessages: NormalizedMessage[];
  realtimeMessages: NormalizedMessage[];
  merged: NormalizedMessage[];
  /** @internal Cache-invalidation refs for computeMerged */
  _lastServerRef: NormalizedMessage[];
  _lastRealtimeRef: NormalizedMessage[];
  /**
   * @internal Serializes history reads for this session so an older-page
   * request calculates its offset after any latest-page refresh completes.
   */
  _historyMutationQueue: Promise<void>;
  /** @internal Advances when a transcript edit invalidates existing requests. */
  _historyRevision: number;
  /** @internal A transcript cut awaiting authoritative provider history. */
  _pendingHistoryEdit?: {
    anchorId: string;
    previousRealtime: NormalizedMessage[];
    previousReceipt: ReturnType<typeof getSessionReadSnapshot>;
    /** Lets this viewport continue from the surviving prefix until provider history is available. */
    localReadPosition?: LocalEditReadPosition;
    projectReadBoundary?: ReturnType<typeof createCachedEditReadBoundary>;
    boundary?: HistoryEditBoundary;
    /** The loaded rows were cut at the exact edit anchor and can be read during the run. */
    localCut: boolean;
    ready: boolean;
  };
  /** The current cut was applied; its complete surviving prefix can replace a temporary divider boundary. */
  _reconciledHistoryEdit?: { readBoundary?: SessionReadPosition };
  status: SessionStatus;
  fetchedAt: number;
  total: number;
  hasMore: boolean;
  offset: number;
  tokenUsage: unknown;
};

const EMPTY: NormalizedMessage[] = [];
const SESSION_HISTORY_REQUEST_TIMEOUT_MS = 30_000;

function createEmptySlot(): SessionSlot {
  return {
    serverMessages: EMPTY,
    realtimeMessages: EMPTY,
    merged: EMPTY,
    _lastServerRef: EMPTY,
    _lastRealtimeRef: EMPTY,
    status: 'idle',
    fetchedAt: 0,
    total: 0,
    hasMore: false,
    offset: 0,
    // `undefined` means "no page has reported usage for this session yet", and
    // every consumer distinguishes that from a reported `null`. Initialising it
    // to `null` made the two indistinguishable, so a provider whose history
    // payload carries no usage looked like one reporting zero — and every
    // history refresh overwrote the value fetched from the token-usage
    // endpoint with it.
    tokenUsage: undefined,
    _historyMutationQueue: Promise.resolve(),
    _historyRevision: 0,
  };
}

type SessionHistoryPage = {
  messages: NormalizedMessage[];
  total: number;
  hasMore: boolean;
  tokenUsage?: unknown;
  sideQuestions?: SideQuestion[];
};

function enqueueHistoryMutation<T>(
  slot: SessionSlot,
  operation: () => Promise<T>,
): Promise<T> {
  const result = slot._historyMutationQueue.then(operation);
  slot._historyMutationQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function requestSessionHistoryPage(
  sessionId: string,
  options: SessionMessagesRequestOptions,
  visitSignal?: AbortSignal,
): Promise<SessionHistoryPage> {
  const controller = new AbortController();
  const cancelVisit = () => controller.abort(visitSignal?.reason);
  const timer = setTimeout(() => controller.abort(new DOMException('History request timed out', 'TimeoutError')),
    SESSION_HISTORY_REQUEST_TIMEOUT_MS);
  if (visitSignal?.aborted) cancelVisit();
  else visitSignal?.addEventListener('abort', cancelVisit, { once: true });

  try {
    const response = await api.providers.sessionMessages(sessionId, options, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const body = await response.json();
    const data = body?.data ?? body;
    if (!Array.isArray(data?.messages)) throw new Error('History response is missing messages');
    const messages: NormalizedMessage[] = data.messages;

    return {
      messages,
      sideQuestions: Array.isArray(data.sideQuestions) ? data.sideQuestions : undefined,
      total: typeof data.total === 'number' ? data.total : messages.length,
      hasMore: Boolean(data.hasMore),
      ...(
        data && typeof data === 'object' && 'tokenUsage' in data
          ? { tokenUsage: data.tokenUsage }
          : {}
      ),
    };
  } finally {
    clearTimeout(timer);
    visitSignal?.removeEventListener('abort', cancelVisit);
  }
}

/**
 * Compute merged messages: server + realtime, deduped by id and adjacent
 * assistant echo (same trimmed text), so finalized stream rows do not stack
 * on top of the persisted copy before realtime is cleared.
 */
function readMessageTime(m: NormalizedMessage): number | null {
  const time = Date.parse(m.timestamp);
  return Number.isFinite(time) ? time : null;
}

function compareMessagesChronologically(a: NormalizedMessage, b: NormalizedMessage): number {
  const timeA = readMessageTime(a) ?? 0;
  const timeB = readMessageTime(b) ?? 0;
  if (timeA !== timeB) {
    return timeA - timeB;
  }
  return 0;
}

/**
 * The time a row sorts by, which is its own except for one case.
 *
 * The optimistic echo of an edited message is the row whose clock cannot be
 * trusted against the rows around it. Providers that rewind by branching —
 * Codex has no way to resume a transcript partway, so an edit copies the kept
 * history into a new one — write the copy with the timestamps of the copy. So
 * every turn that survived the cut comes back from the next refresh stamped a
 * moment *after* the replacement was typed, and the message the user just sent
 * jumps to the top of the conversation.
 *
 * A replacement is by definition the newest thing in the conversation, so it
 * is sorted as such instead of by what the clock said when it was typed.
 */
function readSortTime(message: NormalizedMessage, replacementFloor: number): number {
  const time = readMessageTime(message) ?? 0;
  return message.replacesAnchorId ? Math.max(time, replacementFloor) : time;
}

/**
 * Count how many user turns precede `message` in a chronologically merged view
 * of server + realtime rows. Used to match a realtime row to the correct turn
 * on disk when several turns share identical assistant text.
 */
function getUserTurnOrdinalBefore(
  message: NormalizedMessage,
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): number {
  const messageTime = readMessageTime(message);
  let userCount = 0;

  for (const candidate of [...serverMessages, ...realtimeMessages].sort(compareMessagesChronologically)) {
    if (candidate.id === message.id) {
      break;
    }

    const candidateTime = readMessageTime(candidate);
    if (
      messageTime !== null
      && candidateTime !== null
      && candidateTime > messageTime
    ) {
      break;
    }

    if (candidate.kind === 'text' && candidate.role === 'user') {
      userCount++;
    }
  }

  return Math.max(0, userCount - 1);
}

function findServerTurnRangeByOrdinal(
  serverMessages: NormalizedMessage[],
  turnOrdinal: number,
): { start: number; end: number } | null {
  let userCount = -1;
  let start = -1;

  for (let index = 0; index < serverMessages.length; index++) {
    const message = serverMessages[index];
    if (message.kind === 'text' && message.role === 'user') {
      userCount++;
      if (userCount === turnOrdinal) {
        start = index;
        break;
      }
    }
  }

  if (start < 0) {
    return null;
  }

  let end = serverMessages.length;
  for (let index = start + 1; index < serverMessages.length; index++) {
    if (serverMessages[index].kind === 'text' && serverMessages[index].role === 'user') {
      end = index;
      break;
    }
  }

  return { start, end };
}

function isAssistantTextEchoedInSameTurnOnServer(
  message: NormalizedMessage,
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
  isEcho: (serverText: string, assistantText: string) => boolean = (serverText, assistantText) => serverText === assistantText,
): boolean {
  const assistantText = (message.content || '').trim();
  if (!assistantText) {
    return false;
  }

  const turnOrdinal = getUserTurnOrdinalBefore(message, serverMessages, realtimeMessages);
  const turnRange = findServerTurnRangeByOrdinal(serverMessages, turnOrdinal);
  if (!turnRange) {
    return false;
  }

  return serverMessages
    .slice(turnRange.start + 1, turnRange.end)
    .some((serverMessage) =>
      serverMessage.kind === 'text'
      && serverMessage.role === 'assistant'
      && (!message.responsePhase || !serverMessage.responsePhase || message.responsePhase === serverMessage.responsePhase)
      && isEcho((serverMessage.content || '').trim(), assistantText),
    );
}

/**
 * A failed turn is reported live and, once the provider has recorded it, by the
 * transcript as well, under another id. The live row gives way to the stored
 * one of the same turn; an identical error from an earlier turn does not count.
 */
function isErrorEchoedInSameTurnOnServer(
  message: NormalizedMessage,
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): boolean {
  const errorText = (message.content || '').trim();
  if (!errorText) {
    return false;
  }

  const turnOrdinal = getUserTurnOrdinalBefore(message, serverMessages, realtimeMessages);
  const turnRange = findServerTurnRangeByOrdinal(serverMessages, turnOrdinal);
  if (!turnRange) {
    return false;
  }

  return serverMessages
    .slice(turnRange.start + 1, turnRange.end)
    .some((serverMessage) =>
      serverMessage.kind === 'error' && (serverMessage.content || '').trim() === errorText,
    );
}

/**
 * After `finalizeStreaming`, the client holds a synthetic assistant `text` row
 * while the sessions API soon returns the same reply with a different id.
 * Those sit back-to-back in merged order and look like duplicate bubbles until
 * A persisted-tail refresh reconciles realtime. Collapse same-text assistant rows and
 * stream_placeholder → text when content matches.
 */
function dedupeAdjacentAssistantEchoes(merged: NormalizedMessage[]): NormalizedMessage[] {
  const out: NormalizedMessage[] = [];
  for (const m of merged) {
    const prev = out[out.length - 1];
    if (prev) {
      if (prev.kind === 'stream_delta' && m.kind === 'text' && m.role === 'assistant') {
        const ps = (prev.content || '').trim();
        const ms = (m.content || '').trim();
        if (ps.length > 0 && ps === ms) {
          out[out.length - 1] = m;
          continue;
        }
      }
      if (
        prev.kind === 'text'
        && m.kind === 'text'
        && prev.role === 'assistant'
        && m.role === 'assistant'
        && prev.responsePhase === m.responsePhase
      ) {
        const ms = (m.content || '').trim();
        if (ms.length > 0 && ms === (prev.content || '').trim()) {
          continue;
        }
      }
    }
    out.push(m);
  }
  return out;
}

/**
 * After a server refresh, drop only the realtime rows the persisted transcript
 * already owns. Anything not yet on disk (common right after `complete`, while
 * JSONL indexing lags) stays in `realtimeMessages` so the chat pane never
 * flashes the empty "Continue your conversation" state.
 */
function pruneRealtimeSupersededByServer(
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): NormalizedMessage[] {
  if (realtimeMessages.length === 0) {
    return realtimeMessages;
  }

  const serverIds = new Set(serverMessages.map((message) => message.id));
  const reconciledRealtimeMessages = removeOptimisticUserEchoes(serverMessages, realtimeMessages);

  return reconciledRealtimeMessages.filter((message) => {
    if (serverIds.has(message.id)) {
      return false;
    }

    if (message.kind === 'stream_delta' || message.id === `__streaming_${message.sessionId}`) {
      // The beginning is enough: a connection lost while the reply was written
      // leaves only that here. Should the reply still be going on, its next
      // piece puts the row back.
      if (isAssistantTextEchoedInSameTurnOnServer(
        message,
        serverMessages,
        realtimeMessages,
        (serverText, streamedText) => serverText.startsWith(streamedText),
      )) {
        return false;
      }
      return true;
    }

    if (message.kind === 'text' && message.role === 'assistant') {
      if (isAssistantTextEchoedInSameTurnOnServer(message, serverMessages, realtimeMessages)) {
        return false;
      }
      return true;
    }

    if (message.kind === 'text' && message.role === 'user') {
      return true;
    }

    if (message.kind === 'error') {
      // Counted without the prompt's own optimistic echo, which the transcript
      // has replaced by now and would otherwise count as a turn of its own.
      return !isErrorEchoedInSameTurnOnServer(message, serverMessages, reconciledRealtimeMessages);
    }

    if (message.kind === 'tool_use' && message.toolId) {
      if (serverMessages.some((serverMessage) => serverMessage.kind === 'tool_use' && serverMessage.toolId === message.toolId)) {
        return false;
      }
    }

    return true;
  });
}

function computeMerged(server: NormalizedMessage[], realtime: NormalizedMessage[]): NormalizedMessage[] {
  if (realtime.length === 0) {
    return dedupeAdjacentAssistantEchoes(server);
  }
  if (server.length === 0) {
    return dedupeAdjacentAssistantEchoes(realtime);
  }

  const serverIds = new Set(server.map((message) => message.id));
  const reconciledRealtime = removeOptimisticUserEchoes(server, realtime);
  const extra = reconciledRealtime.filter((message) => {
    if (serverIds.has(message.id)) {
      return false;
    }
    return true;
  });

  if (extra.length === 0) {
    return dedupeAdjacentAssistantEchoes(server);
  }

  // Interleave by timestamp so live rows stay with their turn instead of
  // piling up at the bottom after every refresh. Sorting is stable and the
  // live rows come second, so a replacement that ties with the newest server
  // row still lands after it.
  const newestServerTime = server.reduce(
    (newest, message) => Math.max(newest, readMessageTime(message) ?? 0),
    0,
  );
  return dedupeAdjacentAssistantEchoes(
    [...server, ...extra].sort(
      (a, b) => readSortTime(a, newestServerTime) - readSortTime(b, newestServerTime),
    ),
  );
}

/**
 * Recompute slot.merged only when the input arrays have actually changed
 * (by reference). Returns true if merged was recomputed.
 */
function recomputeMergedIfNeeded(slot: SessionSlot): boolean {
  if (slot.serverMessages === slot._lastServerRef && slot.realtimeMessages === slot._lastRealtimeRef) {
    return false;
  }
  slot._lastServerRef = slot.serverMessages;
  slot._lastRealtimeRef = slot.realtimeMessages;
  slot.merged = computeMerged(slot.serverMessages, slot.realtimeMessages);
  return true;
}

type LatestHistoryRefreshResult = {
  applied: boolean;
  changed: boolean;
  deferred: boolean;
};

type CanRequestHistory = () => boolean;

// Token usage is JSON response data, so compare its serialized value instead
// of treating each freshly parsed response object as a state change.
function hasEquivalentTokenUsage(left: unknown, right: unknown): boolean {
  return Object.is(left, right) || JSON.stringify(left) === JSON.stringify(right);
}

function olderPagePrecedesCachedHistory(
  olderMessages: NormalizedMessage[],
  cachedMessages: NormalizedMessage[],
): boolean {
  const olderNewest = olderMessages[olderMessages.length - 1];
  const cachedOldest = cachedMessages[0];
  if (!olderNewest || !cachedOldest) return true;

  const olderTime = readMessageTime(olderNewest);
  const cachedTime = readMessageTime(cachedOldest);
  return olderTime === null || cachedTime === null || olderTime <= cachedTime;
}

/**
 * Fetches and atomically applies a bounded persisted-tail reconciliation.
 * Every request is finite. Claude/Codex bridge discovery may use more than one
 * bounded chunk because their response `total` omits paginated tool results.
 */
async function refreshLatestSlotFromServer(
  sessionId: string,
  slot: SessionSlot,
  limit: number,
  canRequest: CanRequestHistory = () => true,
  signal?: AbortSignal,
): Promise<LatestHistoryRefreshResult> {
  if (!canRequest()) {
    return { applied: false, changed: false, deferred: true };
  }

  const previousServerMessages = slot.serverMessages;
  const previousTotal = slot.total;
  const previousHasMore = slot.hasMore;
  const initialSideQuestions = sideQuestionStore.forSession(sessionId);
  const latestPage = await requestSessionHistoryPage(sessionId, {
    limit,
    offset: 0,
  }, signal);

  if (!canRequest()) return { applied: false, changed: false, deferred: true };

  let acceptedSideQuestions = latestPage.sideQuestions;

  const ownsSideQuestions = sideQuestionStore.forSession(sessionId) === initialSideQuestions;
  if (latestPage.sideQuestions && ownsSideQuestions) {
    sideQuestionStore.replaceForSession(sessionId, latestPage.sideQuestions);
  }
  const sideQuestionsAfterLatest = sideQuestionStore.forSession(sessionId);
  let nextServerMessages: NormalizedMessage[] | null = null;
  let nextHasMore = previousHasMore;

  // A page with no older rows is the complete authoritative transcript. This
  // also removes cached rows after a provider-side truncation.
  if (!latestPage.hasMore) {
    nextServerMessages = latestPage.messages;
    nextHasMore = false;
  } else if (previousServerMessages.length === 0) {
    nextServerMessages = latestPage.messages;
    nextHasMore = true;
  } else {
    let fetchedWindow = latestPage.messages;
    let oldestFetchedPage = latestPage;
    let bridgeRowsFetched = 0;
    let reachedStartOfHistory = false;
    let mergedPage = mergeLatestServerPage(previousServerMessages, fetchedWindow);

    while (
      mergedPage.overlapLength === 0
      && !hasReachedCachedTailTimeBoundary(previousServerMessages, fetchedWindow)
    ) {
      const bridgeRequest = planLatestPageBridge(
        previousServerMessages,
        latestPage.messages,
        previousTotal,
        latestPage.total,
        bridgeRowsFetched,
      );
      if (!bridgeRequest) break;
      if (!canRequest()) {
        return { applied: false, changed: false, deferred: true };
      }

      const bridgePage = await requestSessionHistoryPage(sessionId, bridgeRequest, signal);
      if (!canRequest()) return { applied: false, changed: false, deferred: true };
      if (bridgePage.total !== latestPage.total) {
        console.warn(`[SessionStore] History changed while bridging ${sessionId}; retaining cached suffix.`);
        return { applied: false, changed: false, deferred: false };
      }
      if (bridgePage.messages.length === 0) break;

      const bridgeMerge = mergeOlderServerPage(fetchedWindow, bridgePage.messages);
      if (
        bridgeMerge.overlapLength > 0
        || !olderPagePrecedesCachedHistory(bridgePage.messages, fetchedWindow)
      ) {
        console.warn(`[SessionStore] History shifted while bridging ${sessionId}; retaining cached suffix.`);
        return { applied: false, changed: false, deferred: false };
      }

      acceptedSideQuestions = bridgePage.sideQuestions ?? acceptedSideQuestions;
      fetchedWindow = bridgeMerge.messages;
      oldestFetchedPage = bridgePage;
      bridgeRowsFetched += bridgePage.messages.length;
      mergedPage = mergeLatestServerPage(previousServerMessages, fetchedWindow);

      if (!bridgePage.hasMore) {
        reachedStartOfHistory = true;
        break;
      }
    }

    if (reachedStartOfHistory) {
      nextServerMessages = fetchedWindow;
      nextHasMore = false;
    } else if (mergedPage.overlapLength > 0) {
      nextServerMessages = mergedPage.messages;
      nextHasMore = resolveLatestPagePagination(
        previousServerMessages.length,
        nextServerMessages.length,
        previousHasMore,
        oldestFetchedPage.hasMore,
      ).hasMore;
    }
  }

  if (!canRequest()) {
    return { applied: false, changed: false, deferred: true };
  }
  if (nextServerMessages && ownsSideQuestions && acceptedSideQuestions !== latestPage.sideQuestions
    && acceptedSideQuestions && sideQuestionStore.forSession(sessionId) === sideQuestionsAfterLatest) {
    sideQuestionStore.replaceForSession(sessionId, acceptedSideQuestions);
  }
  let changed = false;
  if (
    latestPage.tokenUsage !== undefined
    && !hasEquivalentTokenUsage(latestPage.tokenUsage, slot.tokenUsage)
  ) {
    slot.tokenUsage = latestPage.tokenUsage;
    changed = true;
  }

  if (!nextServerMessages) {
    console.warn(`[SessionStore] Could not bridge latest history for ${sessionId}; retaining cached suffix.`);
    return { applied: false, changed, deferred: false };
  }

  slot.serverMessages = nextServerMessages;
  slot.total = latestPage.total;
  slot.offset = nextServerMessages.length;
  slot.hasMore = nextHasMore;
  slot.fetchedAt = Date.now();
  slot.realtimeMessages = pruneRealtimeSupersededByServer(
    slot.serverMessages,
    slot.realtimeMessages,
  );
  recomputeMergedIfNeeded(slot);

  return { applied: true, changed: true, deferred: false };
}

/** Replaces the cached server window while preserving newer unsaved live rows. */
function replaceHistoryPage(
  sessionId: string,
  slot: SessionSlot,
  page: SessionHistoryPage,
  offset: number,
  initialSideQuestions: ReturnType<typeof sideQuestionStore.forSession>,
) {
  if (page.sideQuestions && sideQuestionStore.forSession(sessionId) === initialSideQuestions) {
    sideQuestionStore.replaceForSession(sessionId, page.sideQuestions);
  }
  if (page.tokenUsage !== undefined) slot.tokenUsage = page.tokenUsage;
  slot.serverMessages = page.messages;
  slot.total = page.total;
  slot.hasMore = page.hasMore;
  slot.offset = offset + page.messages.length;
  slot.fetchedAt = Date.now();
  slot.realtimeMessages = pruneRealtimeSupersededByServer(page.messages, slot.realtimeMessages);
  recomputeMergedIfNeeded(slot);
}

/** Locates the surviving prefix using the provider's inclusive resume address. */
function retainedHistoryAfterEdit(
  messages: NormalizedMessage[], boundary: HistoryEditBoundary | undefined,
): NormalizedMessage[] | undefined {
  if (!boundary) return;
  if (boundary.throughId === null) return EMPTY;
  const { provider, throughId } = boundary;
  if (provider === 'claude') {
    // Each content block from the resumed assistant row adds a numeric suffix to its UUID.
    for (let i = messages.length - 1; i >= 0; i--) {
      const { id } = messages[i];
      if (id === throughId || (id.startsWith(throughId + '_') && /^\d+$/.test(id.slice(throughId.length + 1)))) {
        return messages.slice(0, i + 1);
      }
    }
    return;
  }
  // Codex forks through an entire turn. Its user row carries that native turn ID.
  const index = messages.findIndex((row) => row.transcriptAnchorId === throughId);
  if (index < 0) return;
  const nextTurn = messages.findIndex((row, i) =>
    i > index && row.kind === 'text' && row.role === 'user' && !row.isSteeredMessage
    && !row.isLocalCommand && row.transcriptAnchorId !== throughId,
  );
  // The run may stop after the fork and before it stores a replacement prompt.
  return nextTurn < 0 ? messages : messages.slice(0, nextTurn);
}

/** Reopens the provider transcript after an edit has settled. */
async function reconcileHistoryEdit(
  sessionId: string,
  slot: SessionSlot,
  canRequest: CanRequestHistory,
  signal?: AbortSignal,
): Promise<boolean> {
  const edit = slot._pendingHistoryEdit;
  if (!edit?.ready || !canRequest()) return false;
  const revision = slot._historyRevision;
  const initialSideQuestions = sideQuestionStore.forSession(sessionId);
  const page = await requestSessionHistoryPage(sessionId, { limit: null, offset: 0 }, signal);
  if (!canRequest()) return false;
  if (page.hasMore) throw new Error('Could not load complete history after an edit');

  // A failed rewind can leave the original prompt and its responses intact.
  const editWasApplied = !page.messages.some((message) => message.transcriptAnchorId === edit.anchorId);
  if (editWasApplied) {
    const retained = retainedHistoryAfterEdit(page.messages, edit.boundary);
    const retainedMessages = normalizedToChatMessages(retained ?? EMPTY, true);
    await reconcileSessionReadPositionAfterEdit(
      sessionId,
      normalizedToChatMessages(page.messages, true),
      edit.previousReceipt,
      () => slot._historyRevision === revision && canRequest(),
      retainedMessages,
    );
    if (!canRequest()) return false;
    slot._reconciledHistoryEdit = { readBoundary: retained ? getRetainedEditReadBoundary(retainedMessages, true) : undefined };
  }
  if (!editWasApplied) {
    slot.realtimeMessages = slot.realtimeMessages.filter((message) => message.replacesAnchorId !== edit.anchorId);
  } else {
    const beforeEdit = new Set(edit.previousRealtime);
    const replacement = edit.previousRealtime.filter((message) => message.replacesAnchorId === edit.anchorId).at(-1);
    slot.realtimeMessages = slot.realtimeMessages.filter((message) => message === replacement || !beforeEdit.has(message));
  }

  slot._pendingHistoryEdit = undefined;
  replaceHistoryPage(sessionId, slot, page, 0, initialSideQuestions);
  slot.status = 'idle';
  return true;
}

// ─── Stale threshold ─────────────────────────────────────────────────────────

const STALE_THRESHOLD_MS = 30_000;

const MAX_REALTIME_MESSAGES = 500;

// ─── Hook ────────────────────────────────────────────────────────────────────

export function useSessionStore() {
  const storeRef = useRef(new Map<string, SessionSlot>());
  const activeSessionIdRef = useRef<string | null>(null);
  // Bump to force re-render — only when the active session's data changes.
  // Session ids are stable for the whole conversation lifetime (the backend
  // allocates them before the first send), so slots are keyed directly with
  // no alias/redirect indirection.
  const [, setTick] = useState(0);
  const notify = useCallback((sessionId: string) => {
    if (sessionId === activeSessionIdRef.current) {
      setTick(n => n + 1);
    }
  }, []);

  const setActiveSession = useCallback((sessionId: string | null) => {
    activeSessionIdRef.current = sessionId;
  }, []);

  const getSlot = useCallback((sessionId: string): SessionSlot => {
    const store = storeRef.current;
    if (!store.has(sessionId)) {
      store.set(sessionId, createEmptySlot());
    }
    return store.get(sessionId)!;
  }, []);

  /**
   * Fetch messages from the provider sessions endpoint and populate serverMessages.
   *
   * Provider and project metadata are resolved server-side from `sessionId`.
   * The endpoint returns the standard `{ success, data }` envelope.
   */
  const fetchFromServer = useCallback(async (
    sessionId: string,
    opts: {
      limit?: number | null;
      offset?: number;
      canRequest?: CanRequestHistory;
      signal?: AbortSignal;
    } = {},
  ) => {
    const slot = getSlot(sessionId);
    const revision = slot._historyRevision;
    const { canRequest, signal, ...requestOptions } = opts;
    const ownsHistory = () => slot._historyRevision === revision && !signal?.aborted && (canRequest?.() ?? true);

    return enqueueHistoryMutation(slot, async () => {
      if (!ownsHistory()) return null;
      const previousStatus = slot.status;
      slot.status = 'loading';
      notify(sessionId);

      try {
        if (slot._pendingHistoryEdit) {
          if (!slot._pendingHistoryEdit.ready) return { ...slot, status: previousStatus };
          if (!await reconcileHistoryEdit(sessionId, slot, ownsHistory, signal)) return null;
        } else {
          const initialSideQuestions = sideQuestionStore.forSession(sessionId);
          const data = await requestSessionHistoryPage(sessionId, requestOptions, signal);
          if (!ownsHistory()) return null;
          replaceHistoryPage(sessionId, slot, data, requestOptions.offset ?? 0, initialSideQuestions);
        }
        slot.status = 'idle';

        notify(sessionId);
        return { ...slot };
      } catch (error) {
        if (!ownsHistory()) return null;
        console.error(`[SessionStore] fetch failed for ${sessionId}:`, error);
        slot.status = 'error';
        notify(sessionId);
        return { ...slot };
      } finally {
        if (slot.status === 'loading') {
          slot.status = previousStatus;
          notify(sessionId);
        }
      }
    });
  }, [getSlot, notify]);

  /**
   * Load older (paginated) messages and prepend to serverMessages.
   */
  const fetchMore = useCallback(async (
    sessionId: string,
    opts: {
      limit?: number;
      canRequest?: CanRequestHistory;
      signal?: AbortSignal;
    } = {},
  ) => {
    const slot = getSlot(sessionId);
    const revision = slot._historyRevision;
    const canRequest = () => slot._historyRevision === revision && !opts.signal?.aborted && (opts.canRequest?.() ?? true);

    return enqueueHistoryMutation(slot, async () => {
      let prependedCount = 0;
      let changed = false;
      if (!canRequest()) return { slot, prependedCount };

      try {
        if (slot._pendingHistoryEdit) {
          const previousOffset = slot.offset;
          if (await reconcileHistoryEdit(sessionId, slot, canRequest, opts.signal)) {
            prependedCount = Math.max(0, slot.offset - previousOffset);
            notify(sessionId);
          }
          return { slot, prependedCount };
        }
        if (!slot.hasMore) return { slot, prependedCount };
        // A tail-relative offset can shift while JSONL is still growing. One
        // bounded latest-page reconciliation realigns the cache, after which
        // the older-page request is retried once with the new raw-row offset.
        for (let attempt = 0; attempt < 2 && slot.hasMore; attempt++) {
          if (!canRequest()) break;

          const cachedMessages = slot.serverMessages;
          const expectedTotal = slot.total;
          const initialSideQuestions = sideQuestionStore.forSession(sessionId);
          const data = await requestSessionHistoryPage(sessionId, {
            limit: opts.limit ?? SESSION_MESSAGES_PAGE_SIZE,
            offset: slot.offset,
          }, opts.signal);
          if (!canRequest()) break;
          if (data.sideQuestions && sideQuestionStore.forSession(sessionId) === initialSideQuestions) {
            sideQuestionStore.replaceForSession(sessionId, data.sideQuestions);
          }
          const olderMerge = mergeOlderServerPage(cachedMessages, data.messages);
          const shiftedWhileFetching = (
            data.total !== expectedTotal
            || olderMerge.overlapLength > 0
            || !olderPagePrecedesCachedHistory(data.messages, cachedMessages)
          );

          if (shiftedWhileFetching) {
            if (attempt > 0 || !canRequest()) break;
            const latestResult = await refreshLatestSlotFromServer(
              sessionId,
              slot,
              SESSION_MESSAGES_PAGE_SIZE,
              canRequest,
              opts.signal,
            );
            changed = changed || latestResult.changed;
            if (!latestResult.applied) break;
            continue;
          }

          slot.serverMessages = olderMerge.messages;
          slot.hasMore = data.hasMore;
          slot.total = data.total;
          slot.offset = slot.serverMessages.length;
          prependedCount = olderMerge.prependedCount;
          if (data.tokenUsage !== undefined) {
            slot.tokenUsage = data.tokenUsage;
          }
          recomputeMergedIfNeeded(slot);
          changed = true;
          break;
        }

        if (changed) notify(sessionId);
        return { slot, prependedCount };
      } catch (error) {
        if (!canRequest()) return { slot, prependedCount };
        console.error(`[SessionStore] fetchMore failed for ${sessionId}:`, error);
        if (changed) notify(sessionId);
        return { slot, prependedCount };
      }
    });
  }, [getSlot, notify]);

  /**
   * Drops the message carrying `anchorId` and everything after it.
   *
   * Sent when an already-sent message is edited: the replacement streams in
   * from the provider, so the rows it supersedes have to go first or the
   * transcript shows the question twice. Runs on every subscribed client, not
   * just the one that made the edit.
   */
  const truncateAt = useCallback((sessionId: string, anchorId: string, boundary?: HistoryEditBoundary) => {
    const slot = getSlot(sessionId);
    // Even if the edit anchor is outside the cache, pre-edit pages may contain discarded rows.
    slot._historyRevision++;
    slot._reconciledHistoryEdit = undefined;

    const cutIndex = slot.serverMessages.findIndex((message) => message.transcriptAnchorId === anchorId);
    const previousReceipt = getSessionReadSnapshot(sessionId);
    // Even a known cut must wait for the provider to finish before new
    // history responses are allowed to replace the local truncated rows.
    slot._pendingHistoryEdit = {
      anchorId, previousRealtime: slot.realtimeMessages,
      previousReceipt, boundary, localCut: cutIndex >= 0, ready: false,
    };
    if (cutIndex < 0) {
      notify(sessionId);
      return;
    }

    const projectReadBoundary = createCachedEditReadBoundary(
      normalizedToChatMessages(slot.serverMessages, true), anchorId, !slot.hasMore,
    );
    slot._pendingHistoryEdit.projectReadBoundary = projectReadBoundary;
    if (previousReceipt.position && previousReceipt.storedValue !== undefined) {
      const retained = projectReadBoundary?.(previousReceipt.position);
      if (retained) slot._pendingHistoryEdit.localReadPosition = { before: previousReceipt, retained };
    }
    slot.serverMessages = slot.serverMessages.slice(0, cutIndex);
    // Anything already streamed belonged to the turn being replaced — except
    // the replacement itself. The client that made the edit appends its
    // optimistic echo before the server acknowledges, so clearing live rows
    // outright took the message the user had just sent with it, and it only
    // came back when the run finished and the transcript was re-read.
    // Only the last one: a send that was refused leaves its echo behind, so a
    // second attempt at the same message would otherwise survive the cut
    // alongside the abandoned first and show the user both.
    const replacements = slot.realtimeMessages.filter(
      (message) => message.replacesAnchorId === anchorId,
    );
    slot.realtimeMessages = replacements.length > 0
      // Stamped here because this is the only place that knows how much of the
      // conversation survived, which is what tells the echo apart from the
      // turns it now sits after.
      ? [{ ...replacements[replacements.length - 1], replacesAfterRowCount: cutIndex }]
      : EMPTY;
    slot._pendingHistoryEdit.previousRealtime = EMPTY;
    // `total` counts what the server would serve; it is about to be re-fetched
    // anyway, but leaving it high makes the pager offer pages that do not exist.
    slot.total = slot.serverMessages.length;
    slot.offset = slot.serverMessages.length;
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [getSlot, notify]);

  const finishHistoryEdit = useCallback((sessionId: string, subscribedRevision?: number) => {
    const slot = storeRef.current.get(sessionId);
    const edit = slot?._pendingHistoryEdit;
    if (!edit || edit.ready || (subscribedRevision !== undefined && subscribedRevision !== slot?._historyRevision)) return false;
    edit.ready = true;
    notify(sessionId);
    return true;
  }, [notify]);

  /** Appends a live message even when its session is in the background. */
  const appendRealtime = useCallback((sessionId: string, msg: NormalizedMessage) => {
    const slot = getSlot(sessionId);
    const normalizedMessage =
      msg.sessionId === sessionId
        ? msg
        : { ...msg, sessionId };
    // Codex SDK progress frames and their terminal frame share a namespaced
    // live row ID. The server assigns a new namespace for every execution.
    const existingIndex = msg.provider === 'codex' && typeof msg.id === 'string' && msg.id.startsWith('codex-live:')
      ? slot.realtimeMessages.findIndex((row) => row.id === msg.id && row.kind === msg.kind)
      : -1;
    let updated = [...slot.realtimeMessages];
    if (existingIndex >= 0) {
      const previous = updated[existingIndex];
      // A row that just became an answer is unread from that frame's time.
      const becameAnswer = classifyResponse(normalizedMessage) === 'answer' && classifyResponse(previous) !== 'answer';
      if (becameAnswer) {
        updated.splice(existingIndex, 1);
        updated.push(normalizedMessage);
        if (slot.serverMessages.length === 0) {
          updated.sort((left, right) => readSortTime(left, 0) - readSortTime(right, 0));
        }
      } else {
        updated[existingIndex] = { ...normalizedMessage, timestamp: previous.timestamp };
      }
    } else {
      updated.push(normalizedMessage);
    }
    if (updated.length > MAX_REALTIME_MESSAGES) {
      updated = updated.slice(-MAX_REALTIME_MESSAGES);
    }
    slot.realtimeMessages = updated;
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [getSlot, notify]);

  /**
   * Refreshes only the persisted tail and stitches it onto the contiguous
   * cached suffix. Large turns request a small offset bridge rather than the
   * whole transcript, and the final state is applied atomically.
   */
  const refreshLatestFromServer = useCallback(async (
    sessionId: string,
    opts: {
      limit?: number;
      canRequest?: CanRequestHistory;
      signal?: AbortSignal;
    } = {},
  ) => {
    const slot = getSlot(sessionId);
    const revision = slot._historyRevision;
    const canRequest = () => slot._historyRevision === revision && !opts.signal?.aborted && (opts.canRequest?.() ?? true);

    return enqueueHistoryMutation(slot, async () => {
      try {
        if (slot._pendingHistoryEdit) {
          const applied = await reconcileHistoryEdit(sessionId, slot, canRequest, opts.signal);
          if (applied) notify(sessionId);
          return { slot, applied, changed: applied, deferred: !applied };
        }
        const result = await refreshLatestSlotFromServer(
          sessionId,
          slot,
          opts.limit ?? SESSION_MESSAGES_PAGE_SIZE,
          canRequest,
          opts.signal,
        );
        if (result.changed) notify(sessionId);
        return { slot, ...result };
      } catch (error) {
        if (!canRequest()) return { slot, applied: false, changed: false, deferred: true };
        console.error(`[SessionStore] latest refresh failed for ${sessionId}:`, error);
        if (slot._pendingHistoryEdit?.ready) {
          slot.status = 'error';
          notify(sessionId);
        }
        return { slot, applied: false, changed: false, deferred: Boolean(slot._pendingHistoryEdit) };
      }
    });
  }, [getSlot, notify]);

  /**
   * Check if a session's data is stale (>30s old).
   */
  const isStale = useCallback((sessionId: string) => {
    const slot = storeRef.current.get(sessionId);
    if (!slot) return true;
    return Boolean(slot._pendingHistoryEdit?.ready) || Date.now() - slot.fetchedAt > STALE_THRESHOLD_MS;
  }, []);

  /**
   * Update or create a streaming message (accumulated text so far).
   * Uses a well-known ID so subsequent calls replace the same message.
   */
  const updateStreaming = useCallback((sessionId: string, accumulatedText: string, msgProvider: LLMProvider) => {
    const slot = getSlot(sessionId);
    const streamId = `__streaming_${sessionId}`;
    const msg: NormalizedMessage = {
      id: streamId,
      sessionId,
      // On the server's timeline, like the saved rows it is sorted among.
      timestamp: serverNowIso(),
      provider: msgProvider,
      kind: 'stream_delta',
      content: accumulatedText,
    };
    const idx = slot.realtimeMessages.findIndex(m => m.id === streamId);
    if (idx >= 0) {
      slot.realtimeMessages = [...slot.realtimeMessages];
      slot.realtimeMessages[idx] = msg;
    } else {
      slot.realtimeMessages = [...slot.realtimeMessages, msg];
    }
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [getSlot, notify]);

  /**
   * Finalize streaming: convert the streaming message to a regular text message.
   * The well-known streaming ID is replaced with a unique text message ID.
   */
  const finalizeStreaming = useCallback((sessionId: string) => {
    const slot = storeRef.current.get(sessionId);
    if (!slot) return;
    const streamId = `__streaming_${sessionId}`;
    const idx = slot.realtimeMessages.findIndex(m => m.id === streamId);
    if (idx >= 0) {
      const stream = slot.realtimeMessages[idx];
      slot.realtimeMessages = [...slot.realtimeMessages];
      slot.realtimeMessages[idx] = {
        ...stream,
        id: `text_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        kind: 'text',
        role: 'assistant',
      };
      recomputeMergedIfNeeded(slot);
      notify(sessionId);
    }
  }, [notify]);

  /**
   * Removes the row a session is streaming into. The finished message that
   * holds its whole text is appended right after.
   */
  const discardStreaming = useCallback((sessionId: string) => {
    const slot = storeRef.current.get(sessionId);
    const streamId = `__streaming_${sessionId}`;
    if (!slot?.realtimeMessages.some((message) => message.id === streamId)) return;
    slot.realtimeMessages = slot.realtimeMessages.filter((message) => message.id !== streamId);
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [notify]);

  /**
   * Get merged messages for a session (for rendering).
   */
  const getMessages = useCallback((sessionId: string): NormalizedMessage[] => {
    return storeRef.current.get(sessionId)?.merged ?? EMPTY;
  }, []);

  /**
   * Get session slot (for status, pagination info, etc.).
   */
  const getSessionSlot = useCallback((sessionId: string): SessionSlot | undefined => {
    return storeRef.current.get(sessionId);
  }, []);

  return useMemo(() => ({
    fetchFromServer,
    fetchMore,
    appendRealtime,
    truncateAt,
    finishHistoryEdit,
    refreshLatestFromServer,
    setActiveSession,
    isStale,
    updateStreaming,
    finalizeStreaming,
    discardStreaming,
    getMessages,
    getSessionSlot,
  }), [
    fetchFromServer, fetchMore, appendRealtime, truncateAt, finishHistoryEdit, refreshLatestFromServer,
    setActiveSession, isStale, updateStreaming, finalizeStreaming, discardStreaming,
    getMessages, getSessionSlot,
  ]);
}

/** Full store API returned by useSessionStore; chat hooks take it as a parameter. */
export type SessionStore = ReturnType<typeof useSessionStore>;
