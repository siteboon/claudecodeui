import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, it, vi } from 'vitest';

import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import type { NormalizedMessage, ProjectSession, ServerEvent } from '@/shared/types';

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionMessages: vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ data: { messages: [], total: 0, hasMore: false } }),
      }),
    },
  },
}));

vi.mock('@/shared/spokenSessionNames', () => ({
  playSessionNotification: vi.fn().mockResolvedValue(undefined),
}));

afterEach(() => {
  vi.useRealTimers();
});

function setupHarness(activeSessionId: string) {
  let listener: ((event: ServerEvent) => void) | null = null;
  const streamTimerRef = { current: null as number | null };
  const accumulatedStreamRef = { current: '' };

  const storeView = renderHook(() => useSessionStore());
  const handlerView = renderHook(
    ({ viewedId }: { viewedId: string }) =>
      useChatRealtimeHandlers({
        isActive: true,
        subscribe: (fn) => {
          listener = fn;
          return () => {
            listener = null;
          };
        },
        provider: 'antigravity',
        selectedSession: { id: viewedId } as ProjectSession,
        currentSessionId: viewedId,
        setTokenBudget: () => {},
        pendingPermissionRequests: [],
        setPendingPermissionRequests: () => {},
        streamTimerRef,
        accumulatedStreamRef,
        lastSeqRef: { current: new Map() },
        statusCheckSentAtRef: { current: new Map() },
        requestLatestMessages: async () => {},
        sessionStore: storeView.result.current,
      }),
    { initialProps: { viewedId: activeSessionId } },
  );

  const dispatch = (event: Record<string, unknown>) => {
    act(() => {
      listener?.({
        id: `evt-${Math.random().toString(36).slice(2)}`,
        provider: 'antigravity',
        timestamp: '2026-12-07T04:01:44.000Z',
        ...event,
      } as unknown as ServerEvent);
    });
  };

  return {
    store: storeView.result,
    dispatch,
    rerender: (viewedId: string) => handlerView.rerender({ viewedId }),
    unmount: () => {
      handlerView.unmount();
      storeView.unmount();
    },
  };
}

describe('streaming session isolation and deduplication', () => {
  it('does not split non-active session stream_delta chunks into separate bubbles alongside the final reply', () => {
    const { store, dispatch, unmount } = setupHarness('other-session');
    const bgSession = 'bg-session-1';

    dispatch({ kind: 'stream_delta', sessionId: bgSession, content: '在线，请' });
    dispatch({ kind: 'stream_delta', sessionId: bgSession, content: '直接说你' });
    dispatch({ kind: 'stream_delta', sessionId: bgSession, content: '要处理的事情。\n' });
    dispatch({ kind: 'stream_end', sessionId: bgSession });
    dispatch({
      id: `${bgSession}:text:2`,
      kind: 'text',
      role: 'assistant',
      sessionId: bgSession,
      content: '在线，请直接说你要处理的事情。\n',
      model: 'gemini-4-neon-high',
    });
    dispatch({ kind: 'complete', sessionId: bgSession, success: true });

    const messages = store.current.getMessages(bgSession);
    assert.equal(messages.length, 1, `expected 1 assistant message, got ${messages.length}: ${JSON.stringify(messages.map((m) => m.content))}`);
    assert.equal(messages[0]?.kind, 'text');
    assert.equal(messages[0]?.role, 'assistant');
    assert.equal(messages[0]?.content?.trim(), '在线，请直接说你要处理的事情。');
    assert.equal(messages[0]?.model, 'gemini-4-neon-high');
    unmount();
  });

  it('keeps concurrent active and background session streams isolated without cross-contamination', () => {
    vi.useFakeTimers();
    const { store, dispatch, unmount } = setupHarness('session-a');

    dispatch({ kind: 'stream_delta', sessionId: 'session-a', content: 'Alpha ' });
    dispatch({ kind: 'stream_delta', sessionId: 'session-b', content: 'Beta ' });
    act(() => {
      vi.advanceTimersByTime(120);
    });

    dispatch({ kind: 'stream_delta', sessionId: 'session-b', content: 'done.' });
    dispatch({ kind: 'stream_end', sessionId: 'session-b' });
    dispatch({
      id: 'session-b:text:1',
      kind: 'text',
      role: 'assistant',
      sessionId: 'session-b',
      content: 'Beta done.',
      model: 'gemini-4-neon-high',
    });
    dispatch({ kind: 'complete', sessionId: 'session-b', success: true });

    // Session A continues streaming after Session B completes
    dispatch({ kind: 'stream_delta', sessionId: 'session-a', content: 'complete.' });
    dispatch({ kind: 'stream_end', sessionId: 'session-a' });
    dispatch({
      id: 'session-a:text:1',
      kind: 'text',
      role: 'assistant',
      sessionId: 'session-a',
      content: 'Alpha complete.',
      model: 'gemini-4-neon-high',
    });
    dispatch({ kind: 'complete', sessionId: 'session-a', success: true });

    const messagesA = store.current.getMessages('session-a');
    const messagesB = store.current.getMessages('session-b');

    assert.equal(messagesA.length, 1);
    assert.equal(messagesA[0]?.content?.trim(), 'Alpha complete.');
    assert.equal(messagesA[0]?.model, 'gemini-4-neon-high');

    assert.equal(messagesB.length, 1);
    assert.equal(messagesB[0]?.content?.trim(), 'Beta done.');
    assert.equal(messagesB[0]?.model, 'gemini-4-neon-high');
    unmount();
  });

  it('preserves canonical model metadata on active session even if text arrives before stream_end', () => {
    vi.useFakeTimers();
    const { store, dispatch, unmount } = setupHarness('session-active');

    dispatch({ kind: 'stream_delta', sessionId: 'session-active', content: '第一段' });
    act(() => {
      vi.advanceTimersByTime(120);
    });
    dispatch({ kind: 'stream_delta', sessionId: 'session-active', content: '第二段' });
    // Even if a provider sends canonical text before stream_end, no duplicate or missing model
    dispatch({
      id: 'session-active:text:1',
      kind: 'text',
      role: 'assistant',
      sessionId: 'session-active',
      content: '第一段第二段',
      model: 'gemini-4-neon-high',
    });
    dispatch({ kind: 'stream_end', sessionId: 'session-active' });

    const messages = store.current.getMessages('session-active');
    assert.equal(messages.length, 1);
    assert.equal(messages[0]?.content, '第一段第二段');
    assert.equal(messages[0]?.model, 'gemini-4-neon-high');
    unmount();
  });

  it('coalesces raw stream_delta passed directly to appendRealtime into the single streaming slot', () => {
    const storeView = renderHook(() => useSessionStore());
    const sid = 'direct-delta-session';

    act(() => {
      storeView.result.current.appendRealtime(sid, {
        id: 'delta-1',
        kind: 'stream_delta',
        provider: 'antigravity',
        sessionId: sid,
        content: '片段一',
        timestamp: '2026-12-07T04:01:44.000Z',
      } as NormalizedMessage);
      storeView.result.current.appendRealtime(sid, {
        id: 'delta-2',
        kind: 'stream_delta',
        provider: 'antigravity',
        sessionId: sid,
        content: '片段二',
        timestamp: '2026-12-07T04:01:44.010Z',
      } as NormalizedMessage);
    });

    const messages = storeView.result.current.getMessages(sid);
    assert.equal(messages.length, 1);
    assert.equal(messages[0]?.kind, 'stream_delta');
    assert.equal(messages[0]?.content, '片段一片段二');
    storeView.unmount();
  });
});
