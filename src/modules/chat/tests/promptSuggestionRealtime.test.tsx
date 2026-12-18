import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import { promptSuggestionStore } from '@/modules/chat/hooks/usePromptSuggestion';
import type { NormalizedMessage, ProjectSession, ServerEvent } from '@/shared/types';

/**
 * A `prompt_suggestion` event offers Claude's predicted next prompt above the
 * composer. It is never a transcript row. Drives the real realtime handler
 * against the real store (harness as in streamingMessageBoundary.test.tsx).
 */

const VIEWED = 'viewed-session';

const event = (fields: Record<string, unknown>, sessionId = VIEWED): ServerEvent => ({
  id: `event-${Math.random()}`,
  sessionId,
  provider: 'claude',
  timestamp: '2026-08-21T10:32:10.000Z',
  ...fields,
} as unknown as ServerEvent);

const renderChat = () => {
  let listener: ((message: ServerEvent) => void) | null = null;

  const view = renderHook(() => {
    const sessionStore = useSessionStore();
    // The refs ChatInterface owns and hands to the handler, held across
    // renders exactly as it holds them.
    const streamTimersRef = useRef(new Map<string, number>());
    const accumulatedStreamsRef = useRef(new Map<string, string>());
    const lastSeqRef = useRef(new Map<string, number>());
    const statusCheckSentAtRef = useRef(new Map<string, number>());

    useChatRealtimeHandlers({
      isActive: true,
      subscribe: (fn) => {
        listener = fn;
        return () => { listener = null; };
      },
      provider: 'claude',
      selectedSession: { id: VIEWED } as ProjectSession,
      currentSessionId: VIEWED,
      setTokenBudget: () => {},
      pendingPermissionRequests: [],
      setPendingPermissionRequests: () => {},
      streamTimersRef,
      accumulatedStreamsRef,
      lastSeqRef,
      statusCheckSentAtRef,
      requestLatestMessages: async () => {},
      sessionStore,
    });

    return sessionStore;
  });

  act(() => {
    view.result.current.setActiveSession(VIEWED);
  });

  const dispatch = (...events: ServerEvent[]) => {
    act(() => {
      for (const item of events) listener?.(item);
      vi.advanceTimersByTime(200);
    });
  };

  const rows = (sessionId = VIEWED) => view.result.current
    .getMessages(sessionId)
    .map((message: NormalizedMessage) => `${message.kind}:${message.content ?? message.toolName ?? ''}`);

  return { dispatch, rows };
};

describe('prompt suggestions on the live stream', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    promptSuggestionStore.set(VIEWED, null);
  });
  afterEach(() => { vi.useRealTimers(); });

  it('stores the suggestion for its session and adds no transcript row', () => {
    const { dispatch, rows } = renderChat();

    dispatch(
      event({ kind: 'text', role: 'assistant', content: 'Done.' }),
      event({ kind: 'complete' }),
      event({ kind: 'prompt_suggestion', content: 'Now run the tests' }),
    );

    assert.equal(promptSuggestionStore.get(VIEWED), 'Now run the tests');
    assert.deepEqual(rows(), ['text:Done.']);
  });

  it('keeps each session\'s suggestion apart', () => {
    const { dispatch } = renderChat();
    promptSuggestionStore.set('other-session', null);

    dispatch(event({ kind: 'prompt_suggestion', content: 'For the other one' }, 'other-session'));

    assert.equal(promptSuggestionStore.get('other-session'), 'For the other one');
    assert.equal(promptSuggestionStore.get(VIEWED), null);
  });

  it('clears the suggestion when the server says it is stale', () => {
    const { dispatch } = renderChat();
    promptSuggestionStore.set(VIEWED, 'Old one');

    dispatch(event({ kind: 'prompt_suggestion', content: null }));

    assert.equal(promptSuggestionStore.get(VIEWED), null);
  });
});
