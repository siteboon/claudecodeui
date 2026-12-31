import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NormalizedMessage, ServerEvent, SideQuestion } from '@/shared/types';
import { findFirstUnreadResponse, getSessionReadPosition, markResponsesRead } from '@/shared/utils';
import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';

/**
 * When an already-sent message is replaced, every client watching the session
 * drops the superseded turns before the replacement streams in — otherwise the
 * transcript shows the question twice until the next REST refresh.
 */

const sessionMessages = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionMessages: (...args: unknown[]) => sessionMessages(...args),
    },
  },
}));

const row = (id: string, content: string, anchor?: string): NormalizedMessage => ({
  id,
  kind: 'text',
  role: anchor ? 'user' : 'assistant',
  provider: 'claude',
  sessionId: 'session-1',
  content,
  timestamp: `2026-01-01T00:00:0${id}.000Z`,
  ...(anchor ? { transcriptAnchorId: anchor } : {}),
} as NormalizedMessage);

const HISTORY = [
  row('1', 'first prompt', 'u1'),
  row('2', 'first answer'),
  row('3', 'second prompt', 'u2'),
  row('4', 'second answer'),
];

beforeEach(() => {
  sessionMessages.mockReset();
  sessionMessages.mockResolvedValue({
    ok: true,
    json: async () => ({ data: { messages: HISTORY, total: HISTORY.length, hasMore: false } }),
  });
});

afterEach(() => {
  vi.resetModules();
});

async function loadedStore() {
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const view = renderHook(() => useSessionStore());
  await act(async () => {
    await view.result.current.fetchFromServer('session-1', { limit: 20, offset: 0 });
  });
  return view;
}

describe('truncateAt', () => {
  it('drops the anchored message and everything after it', async () => {
    const { result } = await loadedStore();

    act(() => {
      result.current.truncateAt('session-1', 'u2');
    });

    assert.deepEqual(
      result.current.getMessages('session-1').map((message) => message.content),
      ['first prompt', 'first answer'],
    );
  });

  it.each(['older', 'latest', 'full'] as const)('ignores an in-flight %s page from before the edit', async (kind) => {
    const sessionId = 'session-1';
    const page = (messages: NormalizedMessage[], total: number, hasMore: boolean) => ({
      ok: true,
      json: async () => ({ data: { messages, total, hasMore } }),
    });
    sessionMessages.mockResolvedValueOnce(page(HISTORY.slice(1), 4, true));
    const { result } = await loadedStore();
    let release!: (response: ReturnType<typeof page>) => void;
    const heldResponse = new Promise<ReturnType<typeof page>>((resolve) => { release = resolve; });
    sessionMessages.mockReturnValueOnce(heldResponse);
    let pending: Promise<unknown> | undefined;
    await act(async () => {
      if (kind === 'older') pending = result.current.fetchMore(sessionId);
      else if (kind === 'latest') pending = result.current.refreshLatestFromServer(sessionId);
      else pending = result.current.fetchFromServer(sessionId, { limit: null });
    });
    expect(sessionMessages).toHaveBeenCalledTimes(2);

    act(() => result.current.truncateAt(sessionId, 'u2'));
    await act(async () => {
      release(kind === 'older' ? page(HISTORY.slice(0, 1), 4, false) : page(HISTORY, 4, false));
      await pending;
    });
    assert.deepEqual(result.current.getMessages(sessionId).map(({ id }) => id), ['2']);

    expect((await result.current.fetchFromServer(sessionId, { limit: 1 }))?.serverMessages.map(({ id }) => id)).toEqual(['2']);
    expect(sessionMessages).toHaveBeenCalledTimes(2);
    sessionMessages.mockResolvedValueOnce(page(HISTORY.slice(0, 2), 2, false));
    await act(async () => {
      result.current.finishHistoryEdit(sessionId);
      await result.current.fetchFromServer(sessionId, { limit: 1 });
    });
    assert.deepEqual(result.current.getMessages(sessionId).map(({ id }) => id), ['1', '2']);
  });

  it('releases a canceled full-history page for the next request on the same slot', async () => {
    const sessionId = 'session-1';
    const { result } = await loadedStore();
    const visit = new AbortController();
    const nextReply = row('5', 'new visit reply');
    sessionMessages.mockImplementationOnce((_sessionId, _options, { signal }: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })));
    sessionMessages.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: { messages: [nextReply], total: 1, hasMore: false } }),
    });
    let canceled: ReturnType<typeof result.current.fetchFromServer> | undefined;
    await act(async () => {
      canceled = result.current.fetchFromServer(sessionId, { limit: null, signal: visit.signal });
    });
    await act(async () => {
      const next = result.current.fetchFromServer(sessionId);
      visit.abort();
      expect(await canceled).toBeNull();
      expect((await next)?.serverMessages).toEqual([nextReply]);
    });
    expect(sessionMessages).toHaveBeenCalledTimes(3);
  });

  it('rewinds a receipt whose response was removed by the edit', async () => {
    const sessionId = 'session-1';
    localStorage.removeItem('cloudcli:session-read:v1:session-1');
    sessionMessages.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: { messages: HISTORY.map((message) =>
        message.role === 'assistant' ? { ...message, responseId: message.id } : message),
      total: HISTORY.length, hasMore: false } }),
    });
    const { result } = await loadedStore();
    const project = () => normalizedToChatMessages(result.current.getMessages(sessionId), true);
    markResponsesRead(sessionId, project(), 3);
    assert.equal(getSessionReadPosition(sessionId)?.responseId, '4');

    const afterEdit = [
      HISTORY[0], { ...HISTORY[1], responseId: '2' },
      row('5', 'replacement prompt', 'replacement'), { ...row('6', 'replacement reply'), responseId: '6' },
    ];
    sessionMessages.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: { messages: afterEdit, total: afterEdit.length, hasMore: false } }),
    });
    act(() => { result.current.truncateAt(sessionId, 'u2', { provider: 'claude', throughId: '2' }); });
    assert.equal(getSessionReadPosition(sessionId)?.responseId, '4');
    await act(async () => {
      result.current.finishHistoryEdit(sessionId);
      await result.current.refreshLatestFromServer(sessionId);
    });
    assert.equal(getSessionReadPosition(sessionId)?.responseId, '2');
    const replacement = project();
    assert.equal(findFirstUnreadResponse(replacement, getSessionReadPosition(sessionId)!), 3);
    markResponsesRead(sessionId, replacement, 3);
    assert.equal(getSessionReadPosition(sessionId)?.responseId, '6');
  });

  it('drops a cached suffix and its receipt when the edit anchor belongs to an older page', async () => {
    const sessionId = 'off-page-edit';
    const old = { ...row('4', 'obsolete answer'), responseId: 'obsolete' };
    sessionMessages.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: { messages: [HISTORY[2], old], total: 4, hasMore: true } }),
    });
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { result } = renderHook(() => useSessionStore());
    await act(async () => { await result.current.fetchFromServer(sessionId, { limit: 2 }); });
    markResponsesRead(sessionId, normalizedToChatMessages(result.current.getMessages(sessionId), true), 1);
    expect(getSessionReadPosition(sessionId)?.responseId).toBe('obsolete');

    act(() => { result.current.truncateAt(sessionId, 'u1'); });
    expect(result.current.getMessages(sessionId)).toEqual([HISTORY[2], old]);
    const beforeRewind = await result.current.refreshLatestFromServer(sessionId);
    expect(beforeRewind.deferred).toBe(true);
    expect(sessionMessages).toHaveBeenCalledTimes(1);
    expect(getSessionReadPosition(sessionId)?.responseId).toBe('obsolete');

    const newAnswer = { ...row('5', 'replacement answer'), responseId: 'replacement' };
    sessionMessages.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: { messages: [newAnswer], total: 1, hasMore: false } }),
    });
    await act(async () => {
      expect(result.current.finishHistoryEdit(sessionId)).toBe(true);
      expect((await result.current.refreshLatestFromServer(sessionId)).applied).toBe(true);
    });
    expect(sessionMessages.mock.lastCall?.[1]).toEqual({ limit: null, offset: 0 });
    expect(getSessionReadPosition(sessionId)).toEqual({ throughTime: 0 });
    const refreshed = normalizedToChatMessages(result.current.getMessages(sessionId), true);
    expect(findFirstUnreadResponse(refreshed, getSessionReadPosition(sessionId)!)).toBe(0);
  });

  it.each([
    { provider: 'claude', interrupted: false },
    { provider: 'codex', interrupted: false },
    { provider: 'codex', interrupted: true },
  ] as const)(
    'keeps earlier acknowledged responses when the partial page starts at the edited prompt ($provider, interrupted=$interrupted)',
    async ({ provider, interrupted }) => {
      const sessionId = `edit-first-visible-prompt-${provider}-${interrupted}`;
      const read = { ...HISTORY[1], id: '2_0', responseId: 'read-before-page' };
      const removed = { ...HISTORY[3], responseId: 'read-at-cut' };
      const replacement = { ...row('6', 'Replacement reply'), timestamp: HISTORY[1].timestamp, responseId: 'unread-replacement' };
      const latest = [HISTORY[2], removed].map((message) => ({ ...message, provider }));
      const retained = [HISTORY[0], read];
      const afterEdit = (interrupted ? retained : [...retained, row('5', 'Replacement prompt', 'replacement'), replacement])
        .map((message) => ({ ...message, provider }));
      sessionMessages.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: { messages: latest, total: 4, hasMore: true } }),
      }).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: {
          messages: afterEdit, total: afterEdit.length, hasMore: false,
        } }),
      });
      const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
      const { result } = renderHook(() => useSessionStore());
      await act(async () => { await result.current.fetchFromServer(sessionId, { limit: 2 }); });
      markResponsesRead(sessionId, normalizedToChatMessages(latest, true), 1);
      await act(async () => {
        result.current.truncateAt(sessionId, 'u2', { provider, throughId: provider === 'claude' ? '2' : 'u1' });
        result.current.finishHistoryEdit(sessionId);
        await result.current.refreshLatestFromServer(sessionId);
      });
      const transcript = normalizedToChatMessages(result.current.getMessages(sessionId), true);
      const unread = findFirstUnreadResponse(transcript, getSessionReadPosition(sessionId)!, true);
      expect(getSessionReadPosition(sessionId)?.responseId).toBe('read-before-page');
      if (interrupted) expect(unread).toBe(-1);
      else expect(transcript[unread]?.responseId).toBe('unread-replacement');
    },
  );

  it('keeps retained rows and their receipt while reconciling an edit newer than the cached suffix', async () => {
    const sessionId = 'edit-after-cache';
    const cached = { ...row('4', 'already read'), responseId: 'read-before-uncached-edit' };
    sessionMessages.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: { messages: [HISTORY[2], cached], total: 4, hasMore: true } }),
    });
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { result } = renderHook(() => useSessionStore());
    await act(async () => { await result.current.fetchFromServer(sessionId, { limit: 2 }); });
    markResponsesRead(sessionId, normalizedToChatMessages(result.current.getMessages(sessionId), true), 1);

    act(() => { result.current.truncateAt(sessionId, 'newer-uncached-turn'); });
    expect(result.current.getMessages(sessionId)).toEqual([HISTORY[2], cached]);
    expect(getSessionReadPosition(sessionId)?.responseId).toBe('read-before-uncached-edit');

    const replacementPrompt = row('5', 'Revised uncached prompt', 'replacement-turn');
    const replacement = row('6', 'New reply after the cached window');
    const authoritative = [...HISTORY.slice(0, 3), cached, replacementPrompt, replacement];
    sessionMessages.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: { messages: authoritative, total: authoritative.length, hasMore: false } }),
    });
    await act(async () => {
      result.current.finishHistoryEdit(sessionId);
      expect((await result.current.refreshLatestFromServer(sessionId)).applied).toBe(true);
    });
    expect(getSessionReadPosition(sessionId)?.responseId).toBe('read-before-uncached-edit');
    expect(findFirstUnreadResponse(
      normalizedToChatMessages(result.current.getMessages(sessionId), true), getSessionReadPosition(sessionId)!,
    )).toBe(5);
  });

  it.each([
    { kind: 'complete', success: false },
    { kind: 'complete', aborted: true },
    { kind: 'chat_subscribed', isProcessing: false, historyRevision: 1 },
  ])('reconciles an unsuccessful off-page edit on $kind without losing its receipt', async (terminal) => {
    const sessionId = 'edit-failure';
    const cached = { ...HISTORY[3], responseId: 'reply-still-present' };
    sessionMessages.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: { messages: [HISTORY[2], cached], total: 4, hasMore: true } }),
    });
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    let listener: ((event: ServerEvent) => void) | undefined;
    const subscriptions = new Map<string, number>();
    let refresh: Promise<unknown> | undefined;
    const { result } = renderHook(() => {
      const store = useSessionStore();
      useChatRealtimeHandlers({
        isActive: true,
        subscribe: (nextListener) => {
          listener = nextListener;
          return () => { listener = undefined; };
        },
        provider: 'claude',
        selectedSession: null,
        currentSessionId: sessionId,
        setTokenBudget: vi.fn(),
        pendingPermissionRequests: [],
        setPendingPermissionRequests: vi.fn(),
        streamTimersRef: { current: new Map() },
        accumulatedStreamsRef: { current: new Map() },
        lastSeqRef: { current: new Map() },
        statusCheckSentAtRef: { current: subscriptions },
        requestLatestMessages: async (id) => { refresh = store.refreshLatestFromServer(id); },
        sessionStore: store,
      });
      return store;
    });
    await act(async () => { await result.current.fetchFromServer(sessionId, { limit: 2 }); });
    markResponsesRead(sessionId, normalizedToChatMessages(result.current.getMessages(sessionId), true), 1);
    sessionMessages.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: { messages: [...HISTORY.slice(0, 3), cached], total: 4, hasMore: false } }),
    });

    await act(async () => {
      subscriptions.set(sessionId, Date.now() - 1_000);
      listener!({ kind: 'history_truncated', sessionId, anchorId: 'u1' });
      subscriptions.set(sessionId, Date.now());
      listener!({ kind: 'chat_subscribed', sessionId, isProcessing: false, historyRevision: 0 });
      expect(refresh).toBeUndefined();
      expect(sessionMessages).toHaveBeenCalledTimes(1);
      listener!({ ...terminal, sessionId });
      await refresh;
    });
    expect(sessionMessages).toHaveBeenCalledTimes(2);
    expect(result.current.getMessages(sessionId).map((message) => message.id)).toEqual(['1', '2', '3', '4']);
    expect(getSessionReadPosition(sessionId)?.responseId).toBe('reply-still-present');
  });

  it.each(['reopen', 'retry', 'empty'] as const)('reconciles a finished off-page edit through %s after a failed fetch', async (method) => {
    const sessionId = `after-off-page-edit-${method}`;
    const obsolete = { ...HISTORY[3], responseId: 'obsolete-background-answer' };
    sessionMessages.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: { messages: [HISTORY[2], obsolete], total: 4, hasMore: true } }),
    });
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { result } = renderHook(() => useSessionStore());
    await act(async () => { await result.current.fetchFromServer(sessionId, { limit: 2 }); });
    markResponsesRead(sessionId, normalizedToChatMessages(result.current.getMessages(sessionId), true), 1);
    act(() => {
      result.current.truncateAt(sessionId, 'u1');
      result.current.finishHistoryEdit(sessionId);
    });

    // A failed refresh retains the cached receipt and the need to reconcile.
    sessionMessages.mockResolvedValueOnce({ ok: false, status: 500 });
    expect((await result.current.refreshLatestFromServer(sessionId)).deferred).toBe(true);
    expect(result.current.getSessionSlot(sessionId)?._pendingHistoryEdit?.ready).toBe(true);
    expect(getSessionReadPosition(sessionId)?.responseId).toBe('obsolete-background-answer');

    const newHistory = method === 'empty' ? [] : [row('5', 'Replacement prompt', 'replacement'), row('6', 'Replacement answer')];
    sessionMessages.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: { messages: newHistory, total: 2, hasMore: false } }),
    });
    await act(async () => {
      if (method === 'reopen') await result.current.fetchFromServer(sessionId, { limit: 2 });
      else await result.current.fetchMore(sessionId);
    });
    expect(sessionMessages.mock.lastCall?.[1]).toEqual({ limit: null, offset: 0 });
    expect(result.current.getMessages(sessionId)).toEqual(newHistory);
    expect(result.current.getSessionSlot(sessionId)?._pendingHistoryEdit).toBeUndefined();
    expect(getSessionReadPosition(sessionId)).toEqual({ throughTime: 0 });
  });

  it('does not re-fetch stale pre-edit history in a slot still loading its first page', async () => {
    const sessionId = 'edit-during-first-history-load';
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { result } = renderHook(() => useSessionStore());
    let release!: () => void;
    sessionMessages.mockReturnValueOnce(new Promise((resolve) => {
      release = () => resolve({
        ok: true,
        json: async () => ({ data: { messages: HISTORY, total: 4, hasMore: false } }),
      });
    }));
    let delayed!: ReturnType<typeof result.current.fetchFromServer>;
    await act(async () => { delayed = result.current.fetchFromServer(sessionId); });
    act(() => result.current.truncateAt(sessionId, 'u1'));
    await act(async () => {
      release();
      expect(await delayed).toBeNull();
      const waiting = await result.current.fetchFromServer(sessionId);
      expect(waiting?.serverMessages).toEqual([]);
    });
    expect(sessionMessages).toHaveBeenCalledTimes(1);
    const replacement = [row('5', 'Replacement prompt', 'new-turn')];
    sessionMessages.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: { messages: replacement, total: 1, hasMore: false } }),
    });
    await act(async () => {
      result.current.finishHistoryEdit(sessionId);
      await result.current.refreshLatestFromServer(sessionId);
    });
    expect(result.current.getMessages(sessionId)).toEqual(replacement);
  });

  it('resets an unchanged receipt removed by an edit outside the cache', async () => {
    const sessionId = 'off-page-saved-response';
    const removed = { ...row('2', 'Old saved reply'), responseId: 'before-edit' };
    markResponsesRead(sessionId, normalizedToChatMessages([removed], true), 0);
    expect(getSessionReadPosition(sessionId)?.responseId).toBe('before-edit');

    sessionMessages.mockResolvedValueOnce({
      ok: true, json: async () => ({ data: { messages: HISTORY.slice(2), total: 4, hasMore: true } }),
    });
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { result } = renderHook(() => useSessionStore());
    await act(async () => { await result.current.fetchFromServer(sessionId, { limit: 2 }); });
    const rewritten = [
      { ...row('1', 'Replacement prompt', 'replacement'), timestamp: '2026-01-01T00:00:00.100Z' },
      { ...row('3', 'Replacement reply'), timestamp: '2026-01-01T00:00:00.200Z' },
    ];
    sessionMessages.mockResolvedValueOnce({
      ok: true, json: async () => ({ data: { messages: rewritten, total: 2, hasMore: false } }),
    });
    await act(async () => {
      result.current.truncateAt(sessionId, 'u1');
      result.current.finishHistoryEdit(sessionId);
      await result.current.refreshLatestFromServer(sessionId);
    });
    const messages = normalizedToChatMessages(result.current.getMessages(sessionId), true);
    expect(findFirstUnreadResponse(messages, getSessionReadPosition(sessionId)!, true)).toBe(1);
  });

  it('an obsolete full-history request cannot overwrite a later visit to the same store slot', async () => {
    const sessionId = 'repeat-visit';
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { result } = renderHook(() => useSessionStore());
    const page = (messages: NormalizedMessage[]) => ({
      ok: true, json: async () => ({ data: { messages, total: messages.length, hasMore: false } }),
    });
    let release!: () => void;
    sessionMessages.mockReturnValueOnce(new Promise(resolve => { release = () => resolve(page(HISTORY)); }));
    const freshRows = [row('5', 'The current transcript')];
    sessionMessages.mockResolvedValueOnce(page(freshRows));

    const oldVisit = new AbortController();
    let outstanding!: ReturnType<typeof result.current.fetchFromServer>;
    await act(async () => {
      outstanding = result.current.fetchFromServer(sessionId, { limit: null, signal: oldVisit.signal });
    });
    expect(sessionMessages).toHaveBeenCalledTimes(1);
    await act(async () => {
      oldVisit.abort();
      const fresh = result.current.fetchFromServer(sessionId, { limit: null });
      // The store serializes reads. A transport that ignores abort must
      // release its response before the queued revisit can fetch.
      expect(sessionMessages).toHaveBeenCalledTimes(1);
      release();
      expect(await outstanding).toBeNull();
      expect((await fresh)?.serverMessages).toEqual(freshRows);
    });
    expect(result.current.getMessages(sessionId)).toEqual(freshRows);
  });

  it('returns a completed read snapshot while a queued read changes the live slot', async () => {
    const sessionId = 'queued-full-read';
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { result } = renderHook(() => useSessionStore());
    let release!: () => void;
    const page = { ok: true, json: async () => ({ data: { messages: HISTORY, hasMore: false } }) };
    sessionMessages.mockResolvedValueOnce(page)
      .mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(page); }));
    await act(async () => {
      const first = result.current.fetchFromServer(sessionId, { limit: null });
      const next = result.current.fetchFromServer(sessionId, { limit: null });
      const completed = await first;
      expect(result.current.getSessionSlot(sessionId)?.status).toBe('loading');
      expect(completed?.status).toBe('idle');
      expect(completed?.merged).toEqual(HISTORY);
      release();
      await next;
    });
  });

  it('applies newer side questions from an accepted history bridge', async () => {
    const sessionId = 'accepted-bridge-side-question';
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { sideQuestionStore } = await import('@/modules/chat/hooks/useSideQuestions');
    const { result } = renderHook(() => useSessionStore());
    await act(async () => { await result.current.fetchFromServer(sessionId); });
    const persisted: SideQuestion = {
      id: 'question', sessionId, question: 'Check this too', answer: 'Confirmed', status: 'done',
      error: null, model: null, createdAt: HISTORY[0].timestamp, finishedAt: HISTORY[2].timestamp,
    };
    const newest = [row('7', 'Newer prompt', 'last'), row('8', 'Newer output')];
    const bridge = [HISTORY[3], row('5', 'Between prompt', 'between'), row('6', 'Between answer')];
    sessionMessages.mockResolvedValueOnce({
      ok: true, json: async () => ({ data: { messages: newest, total: 8, hasMore: true, sideQuestions: [] } }),
    }).mockResolvedValueOnce({
      ok: true, json: async () => ({ data: { messages: bridge, total: 8, hasMore: true, sideQuestions: [persisted] } }),
    });
    await act(async () => { await result.current.refreshLatestFromServer(sessionId, { limit: 2 }); });
    expect(result.current.getMessages(sessionId)).toEqual([...HISTORY, ...bridge.slice(1), ...newest]);
    expect(sideQuestionStore.forSession(sessionId)).toEqual([persisted]);
  });

  it('keeps a live side-question result when a history bridge fails', async () => {
    const sessionId = 'failed-bridge-side-question';
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { sideQuestionStore } = await import('@/modules/chat/hooks/useSideQuestions');
    const { result } = renderHook(() => useSessionStore());
    await act(async () => { await result.current.fetchFromServer(sessionId); });
    const running: SideQuestion = {
      id: 'question', sessionId, question: 'Check this too', answer: '', status: 'running',
      error: null, model: null, createdAt: HISTORY[0].timestamp, finishedAt: null,
    };
    sessionMessages.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: { messages: [row('7', 'Newer prompt', 'last'), row('8', 'Newer output')],
        total: 8, hasMore: true, sideQuestions: [running] } }),
    });
    sessionMessages.mockImplementationOnce(async () => {
      sideQuestionStore.applyEvent({
        kind: 'side_question', phase: 'done', sessionId, sideQuestionId: running.id, timestamp: HISTORY[2].timestamp,
        sideQuestion: { ...running, answer: 'Confirmed', status: 'done', finishedAt: HISTORY[2].timestamp },
      });
      throw new Error('bridge request failed');
    });
    await act(async () => { await result.current.refreshLatestFromServer(sessionId, { limit: 2 }); });
    expect(sessionMessages).toHaveBeenCalledTimes(3);
    expect(sideQuestionStore.forSession(sessionId)[0]).toMatchObject({ answer: 'Confirmed', status: 'done' });
    expect(result.current.getMessages(sessionId)).toEqual(HISTORY);
  });

  it('keeps a live side-question completion while applying an older page', async () => {
    const sessionId = 'side-question-during-pagination';
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { sideQuestionStore } = await import('@/modules/chat/hooks/useSideQuestions');
    const { result } = renderHook(() => useSessionStore());
    const running: SideQuestion = {
      id: 'question', sessionId, question: 'Check this too', answer: '', status: 'running',
      error: null, model: null, createdAt: HISTORY[0].timestamp, finishedAt: null,
    };
    sessionMessages.mockResolvedValueOnce({
      ok: true, json: async () => ({ data: { messages: HISTORY.slice(2), total: 4, hasMore: true, sideQuestions: [running] } }),
    });
    await act(async () => { await result.current.fetchFromServer(sessionId, { limit: 2 }); });
    expect(sideQuestionStore.forSession(sessionId)[0]?.status).toBe('running');
    sessionMessages.mockImplementationOnce(async () => {
      sideQuestionStore.applyEvent({
        kind: 'side_question', phase: 'done', sessionId, sideQuestionId: running.id, timestamp: HISTORY[2].timestamp,
        sideQuestion: { ...running, answer: 'Confirmed', status: 'done', finishedAt: HISTORY[2].timestamp },
      });
      return { ok: true, json: async () => ({ data: { messages: HISTORY.slice(0, 2), total: 4, hasMore: false, sideQuestions: [running] } }) };
    });
    await act(async () => { await result.current.fetchMore(sessionId, { limit: 2 }); });
    expect(result.current.getMessages(sessionId)).toEqual(HISTORY);
    expect(sideQuestionStore.forSession(sessionId)[0]).toMatchObject({ answer: 'Confirmed', status: 'done' });
  });

  it('keeps a live side-question completion while applying a post-edit transcript', async () => {
    const sessionId = 'side-question-during-edit';
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { sideQuestionStore } = await import('@/modules/chat/hooks/useSideQuestions');
    const { result } = renderHook(() => useSessionStore());
    await act(async () => { await result.current.fetchFromServer(sessionId); });
    const running: SideQuestion = {
      id: 'question', sessionId, question: 'Check this too', answer: '', status: 'running',
      error: null, model: null, createdAt: HISTORY[0].timestamp, finishedAt: null,
    };
    sideQuestionStore.replaceForSession(sessionId, [running]);
    const replacement = [...HISTORY.slice(0, 2), row('5', 'Edited prompt', 'u3'), row('6', 'Edited answer')];
    sessionMessages.mockImplementationOnce(async () => {
      sideQuestionStore.applyEvent({
        kind: 'side_question', phase: 'done', sessionId, sideQuestionId: running.id, timestamp: HISTORY[2].timestamp,
        sideQuestion: { ...running, answer: 'Confirmed', status: 'done', finishedAt: HISTORY[2].timestamp },
      });
      return { ok: true, json: async () => ({ data: { messages: replacement, hasMore: false, sideQuestions: [running] } }) };
    });
    await act(async () => {
      result.current.truncateAt(sessionId, 'u2');
      result.current.finishHistoryEdit(sessionId);
      await result.current.refreshLatestFromServer(sessionId);
    });
    expect(result.current.getMessages(sessionId)).toEqual(replacement);
    expect(sideQuestionStore.forSession(sessionId)[0]).toMatchObject({ answer: 'Confirmed', status: 'done' });
  });

  it('keeps a message whose anchor was not the cut point', async () => {
    const { result } = await loadedStore();

    act(() => {
      result.current.truncateAt('session-1', 'u1');
    });

    assert.deepEqual(result.current.getMessages('session-1'), []);
  });

  it('leaves the transcript alone for an anchor it does not hold', async () => {
    const { result } = await loadedStore();

    act(() => {
      result.current.truncateAt('session-1', 'not-here');
    });

    assert.equal(result.current.getMessages('session-1').length, 4);
  });

  it('clears rows that streamed for the turn being replaced', async () => {
    const { result } = await loadedStore();

    act(() => {
      result.current.appendRealtime('session-1', row('5', 'streaming reply'));
    });
    assert.equal(result.current.getMessages('session-1').length, 5);

    act(() => {
      result.current.truncateAt('session-1', 'u2');
    });

    assert.deepEqual(
      result.current.getMessages('session-1').map((message) => message.content),
      ['first prompt', 'first answer'],
    );
  });

  it('keeps the replacement the cut was made for', async () => {
    const { result } = await loadedStore();

    // The composer appends its echo of the edited message before the server
    // acknowledges the edit, so the cut arrives with the replacement already
    // on screen. Clearing it left the chat pane without the message the user
    // had just sent until the run finished.
    act(() => {
      result.current.appendRealtime('session-1', {
        ...row('5', 'second prompt, corrected'),
        role: 'user',
        replacesAnchorId: 'u2',
      } as NormalizedMessage);
    });

    act(() => {
      result.current.truncateAt('session-1', 'u2');
    });

    assert.deepEqual(
      result.current.getMessages('session-1').map((message) => message.content),
      ['first prompt', 'first answer', 'second prompt, corrected'],
    );
  });

  it('keeps the replacement last when the kept history comes back re-stamped', async () => {
    const { result } = await loadedStore();

    act(() => {
      result.current.appendRealtime('session-1', {
        ...row('5', 'second prompt, corrected'),
        role: 'user',
        replacesAnchorId: 'u2',
      } as NormalizedMessage);
      result.current.truncateAt('session-1', 'u2');
    });

    // A provider that rewinds by branching writes the surviving turns into a
    // fresh transcript, so the next refresh returns them stamped later than
    // the replacement was typed. Without a floor on where a replacement can
    // sort, the message the user just sent moves to the top.
    sessionMessages.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: {
          messages: [
            { ...row('1', 'first prompt', 'u1'), timestamp: '2026-01-01T00:00:09.000Z' },
            { ...row('2', 'first answer'), timestamp: '2026-01-01T00:00:09.001Z' },
          ],
          total: 2,
          hasMore: false,
        },
      }),
    });

    await act(async () => {
      result.current.finishHistoryEdit('session-1');
      await result.current.refreshLatestFromServer('session-1');
    });

    assert.deepEqual(
      result.current.getMessages('session-1').map((message) => message.content),
      ['first prompt', 'first answer', 'second prompt, corrected'],
    );
  });

  it('keeps only the newest replacement when an earlier attempt was refused', async () => {
    const { result } = await loadedStore();

    // A refused send leaves its echo in place — nothing rolls it back — so by
    // the time an edit succeeds the store can be holding two attempts at the
    // same message.
    act(() => {
      result.current.appendRealtime('session-1', {
        ...row('5', 'first attempt'),
        role: 'user',
        replacesAnchorId: 'u2',
      } as NormalizedMessage);
      result.current.appendRealtime('session-1', {
        ...row('6', 'second attempt'),
        role: 'user',
        replacesAnchorId: 'u2',
      } as NormalizedMessage);
      result.current.truncateAt('session-1', 'u2');
    });

    assert.deepEqual(
      result.current.getMessages('session-1').map((message) => message.content),
      ['first prompt', 'first answer', 'second attempt'],
    );
  });

  it('clears a replacement tagged for a different cut', async () => {
    const { result } = await loadedStore();

    act(() => {
      result.current.appendRealtime('session-1', {
        ...row('5', 'first prompt, corrected'),
        role: 'user',
        replacesAnchorId: 'u1',
      } as NormalizedMessage);
    });

    act(() => {
      result.current.truncateAt('session-1', 'u2');
    });

    assert.deepEqual(
      result.current.getMessages('session-1').map((message) => message.content),
      ['first prompt', 'first answer'],
    );
  });
});

it('retains Codex items across runs and folds progress frames for the same live row', async () => {
  const { result } = await loadedStore();
  const first = { ...row('5', 'first live answer'), provider: 'codex', id: 'codex-live:run-1:item_0' } as const;
  const second = { ...row('6', 'second live answer'), provider: 'codex', id: 'codex-live:run-2:item_0' } as const;
  const tool = { ...row('7', ''), provider: 'codex', kind: 'tool_use', id: 'codex-live:run-2:item_1',
    status: 'in_progress' } as const;
  act(() => {
    result.current.appendRealtime('session-1', first);
    result.current.appendRealtime('session-1', second);
    result.current.appendRealtime('session-1', tool);
    result.current.appendRealtime('session-1', { ...tool, status: 'completed', timestamp: row('8', '').timestamp });
  });
  const live = result.current.getMessages('session-1').slice(HISTORY.length);
  assert.deepEqual(live.map((message) => message.id), [first.id, second.id, tool.id]);
  assert.equal(live[2].status, 'completed');
  assert.equal(live[2].timestamp, tool.timestamp);
});

it('timestamps a Codex answer at completion when progress becomes an eligible response', async () => {
  const { result } = await loadedStore();
  const progress = { ...row('5', 'Working'), provider: 'codex', id: 'codex-live:run-1:item_0',
    responsePhase: 'commentary' } as const;
  const final = { ...progress, content: 'Done', timestamp: row('6', '').timestamp,
    responsePhase: 'final_answer' } as const;
  act(() => {
    result.current.appendRealtime('session-1', progress);
    result.current.appendRealtime('session-1', final);
  });
  const answer = result.current.getMessages('session-1').find((message) => message.id === progress.id);
  assert.equal(answer?.responsePhase, 'final_answer');
  assert.equal(answer?.timestamp, final.timestamp);
});

it('keeps a final answer that repeats adjacent commentary', async () => {
  const sessionId = 'session-1';
  const commentary = { ...row('2', 'Done'), provider: 'codex', responsePhase: 'commentary' } as const;
  const finalAnswer = { ...row('3', 'Done'), provider: 'codex', responsePhase: 'final_answer', responseId: 'answer' } as const;
  const messages = [HISTORY[0], commentary, finalAnswer, { ...finalAnswer, id: '4' }];
  sessionMessages.mockResolvedValueOnce({
    ok: true,
    json: async () => ({ data: { messages, total: messages.length, hasMore: false } }),
  });
  const { result } = await loadedStore();
  const projected = normalizedToChatMessages(result.current.getMessages(sessionId), true);
  assert.deepEqual(projected.map(message => [message.content, message.responseKind]),
    [['first prompt', undefined], ['Done', undefined], ['Done', 'answer']]);
});

it.each([false, true])('keeps the read receipt through a failed cached edit, including independent progress: %s', async (otherTab) => {
  const sessionId = 'session-1';
  const key = 'cloudcli:session-read:v1:session-1';
  localStorage.removeItem(key);
  const messages = HISTORY.map(message => message.role === 'assistant' ? { ...message, responseId: message.id } : message);
  sessionMessages.mockResolvedValue({
    ok: true,
    json: async () => ({ data: { messages, total: messages.length, hasMore: false } }),
  });
  const { result } = await loadedStore();
  markResponsesRead(sessionId, normalizedToChatMessages(messages, true), 3);
  const previous = localStorage.getItem(key);
  assert.equal(getSessionReadPosition(sessionId)?.responseId, '4');
  act(() => result.current.truncateAt(sessionId, 'u2'));
  const duringEdit = localStorage.getItem(key);
  if (otherTab) localStorage.setItem(key, JSON.stringify({ throughTime: 1767225605000, responseId: 'another-tab' }));
  const beforeRefresh = localStorage.getItem(key);
  await act(async () => {
    result.current.finishHistoryEdit(sessionId);
    await result.current.refreshLatestFromServer(sessionId);
  });
  assert.deepEqual(result.current.getMessages(sessionId).map(message => message.id), ['1', '2', '3', '4']);
  assert.equal(duringEdit, previous);
  assert.equal(localStorage.getItem(key), beforeRefresh);
});
