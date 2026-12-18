import assert from 'node:assert/strict';

import { act, render, renderHook } from '@testing-library/react';
import React from 'react';
import { test } from 'vitest';

import '@/modules/i18n';
import ActivityIndicator from '@/modules/chat/composer/ActivityIndicator';
import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';
import { useSessionProtection } from '@/shared/hooks/useSessionProtection';
import type { NormalizedMessage, ProjectSession, ServerEvent } from '@/shared/types';

/**
 * Codex retries an overloaded or dropped response stream inside the same turn.
 * Those attempts used to be dropped, so the composer showed an ordinary
 * "Reasoning" spinner for minutes. The runtime now sends them as a transient
 * status line with the provider's reason, and clears it once the stream
 * produces again.
 */

const SESSION = 'viewed-session';

const renderLiveActivity = () => {
  let listener: ((event: ServerEvent) => void) | null = null;
  const stored: NormalizedMessage[] = [];
  const lastSeqRef = { current: new Map<string, number>() };
  const hook = renderHook(() => {
    const protection = useSessionProtection();
    useChatRealtimeHandlers({
      isActive: true,
      subscribe: (fn) => {
        listener = fn;
        return () => { listener = null; };
      },
      provider: 'codex',
      selectedSession: { id: SESSION } as ProjectSession,
      currentSessionId: SESSION,
      setTokenBudget: () => {},
      pendingPermissionRequests: [],
      setPendingPermissionRequests: () => {},
      streamTimersRef: { current: new Map() },
      accumulatedStreamsRef: { current: new Map() },
      lastSeqRef,
      statusCheckSentAtRef: { current: new Map() },
      onSessionProcessing: protection.markSessionProcessing,
      onSessionIdle: protection.markSessionIdle,
      onSessionBackground: protection.markSessionBackground,
      getSessionActivity: protection.getSessionActivity,
      requestLatestMessages: async () => {},
      sessionStore: {
        appendRealtime: (_sessionId: string, msg: NormalizedMessage) => { stored.push(msg); },
        getMessages: () => stored,
        updateStreaming: () => {},
        finalizeStreaming: () => {},
        finishHistoryEdit: () => false,
      } as unknown as SessionStore,
    });
    return protection;
  });

  const dispatch = (fields: Record<string, unknown>) => act(() => {
    listener?.({
      id: `event-${Math.random()}`,
      sessionId: SESSION,
      provider: 'codex',
      timestamp: '2026-12-18T08:30:00.000Z',
      ...fields,
    } as unknown as ServerEvent);
  });
  const activity = () => hook.result.current.processingSessions.get(SESSION);
  return { hook, dispatch, activity, lastSeqRef };
};

const OVERLOADED = 'Our servers are currently overloaded. Please try again later.';

test('a reconnect attempt replaces the activity label with its count and cause until the stream resumes', () => {
  const { hook, dispatch, activity } = renderLiveActivity();
  act(() => hook.result.current.markSessionProcessing(SESSION));

  dispatch({ kind: 'status', text: 'Reconnecting 2/5', statusDetail: OVERLOADED });
  assert.equal(activity()?.statusText, 'Reconnecting 2/5');
  assert.equal(activity()?.statusDetail, OVERLOADED);

  // A later attempt without a cause must not keep the earlier attempt's cause.
  dispatch({ kind: 'status', text: 'Reconnecting 3/5' });
  assert.equal(activity()?.statusText, 'Reconnecting 3/5');
  assert.equal(activity()?.statusDetail, null);

  dispatch({ kind: 'status', text: 'Reconnecting 4/5', statusDetail: OVERLOADED });
  dispatch({ kind: 'status', clearStatus: true });
  assert.ok(activity(), 'the response is still in flight');
  assert.equal(activity()?.statusText, null, 'the default activity label returns');
  assert.equal(activity()?.statusDetail, null);
  assert.equal(activity()?.canInterrupt, true);
});

test('a reconnect and recovery replayed in one batch restore the default label', () => {
  const { hook, dispatch, activity } = renderLiveActivity();
  act(() => hook.result.current.markSessionProcessing(SESSION));
  const startedAt = activity()!.startedAt;

  act(() => {
    dispatch({ kind: 'status', text: 'Reconnecting 2/5', statusDetail: OVERLOADED, canInterrupt: false });
    dispatch({ kind: 'status', clearStatus: true });
  });

  assert.equal(activity()?.statusText, null);
  assert.equal(activity()?.statusDetail, null);
  assert.equal(activity()?.startedAt, startedAt);
  assert.equal(activity()?.canInterrupt, false);
});

test('a completion and clear replayed together do not restart the response', () => {
  const { dispatch, activity } = renderLiveActivity();
  dispatch({ kind: 'status', text: 'Reconnecting 1/5', statusDetail: OVERLOADED });
  act(() => {
    dispatch({ kind: 'complete', exitCode: 0 });
    dispatch({ kind: 'status', clearStatus: true });
  });
  assert.equal(activity(), undefined);
});

test('a clear that arrives after the response ended does not revive the session', () => {
  const { hook, dispatch, activity } = renderLiveActivity();
  act(() => hook.result.current.markSessionProcessing(SESSION));
  dispatch({ kind: 'status', text: 'Reconnecting 1/5', statusDetail: OVERLOADED });
  dispatch({ kind: 'complete', exitCode: 0 });
  assert.equal(activity(), undefined);

  dispatch({ kind: 'status', clearStatus: true });
  assert.equal(activity(), undefined);
});

test('a running-sessions poll keeps the reconnect cause unless it reports its own status line', () => {
  const { hook, dispatch, activity } = renderLiveActivity();
  act(() => hook.result.current.markSessionProcessing(SESSION));
  dispatch({ kind: 'status', text: 'Reconnecting 2/5', statusDetail: OVERLOADED });
  const { startedAt } = activity()!;

  act(() => hook.result.current.syncProcessingSessions([{ sessionId: SESSION, startedAt }]));
  assert.equal(activity()?.statusText, 'Reconnecting 2/5');
  assert.equal(activity()?.statusDetail, OVERLOADED);

  act(() => hook.result.current.syncProcessingSessions([{ sessionId: SESSION, startedAt, statusText: 'Queued · #1' }]));
  assert.equal(activity()?.statusText, 'Queued · #1');
  assert.equal(activity()?.statusDetail, null);
});

test('the indicator shows the attempt as its label and the cause beside it', () => {
  const { container } = render(
    <ActivityIndicator
      activity={{ statusText: 'Reconnecting 2/5', statusDetail: OVERLOADED, canInterrupt: true, startedAt: Date.now() }}
      onAbort={() => {}}
    />,
  );

  assert.match(container.textContent ?? '', /Reconnecting 2\/5…/);
  const detail = container.querySelector(`[title="${OVERLOADED}"]`);
  assert.ok(detail, 'the cause is shown, truncated with its full text in a tooltip');
  assert.equal(detail.textContent, OVERLOADED);
  assert.ok(detail.classList.contains('truncate'));
  assert.ok(detail.classList.contains('pointer-events-auto'), 'the detail accepts hover inside the noninteractive indicator');
  assert.ok(container.querySelector('button[aria-label="Stop"]'), 'the waiting turn can still be stopped');
});

test('a later turn can replay a missed clear after a higher sequence in the previous turn', () => {
  const { dispatch, activity, lastSeqRef } = renderLiveActivity();
  dispatch({ kind: 'complete', exitCode: 0, seq: 42 });
  dispatch({ kind: 'status', text: 'Reconnecting 2/5', statusDetail: OVERLOADED, seq: 2 });
  const cursor = lastSeqRef.current.get(SESSION);
  assert.equal(cursor, 2);
  // chat.subscribe only replays events strictly above the supplied cursor.
  const clear = { kind: 'status', clearStatus: true, seq: 3 };
  if (clear.seq > cursor) dispatch(clear);
  assert.equal(activity()?.statusText, null);
  assert.equal(activity()?.statusDetail, null);
});

test('a persistent polite status announces changed causes without the elapsed counter or rotating words', () => {
  const base = { canInterrupt: true, startedAt: Date.now(), statusText: null };
  const { container, rerender } = render(<ActivityIndicator activity={base} />);
  const status = container.querySelector('[role="status"]');
  assert.ok(status, 'the live region exists before a retry');
  assert.equal(status.getAttribute('aria-live'), 'polite');
  assert.equal(status.textContent, '');
  for (const cause of [OVERLOADED, 'Connection lost']) {
    rerender(<ActivityIndicator activity={{ ...base, statusText: 'Reconnecting 2/5', statusDetail: cause }} />);
    assert.equal(container.querySelector('[role="status"]'), status);
    assert.equal(status.textContent, `Reconnecting 2/5… ${cause}`);
    const counter = container.querySelector('.tabular-nums');
    assert.ok(counter && !status.contains(counter));
  }
  rerender(<ActivityIndicator activity={base} />);
  assert.equal(status.textContent, '');
});

test('resubscribing replaces a missed completion with the current Codex run status', () => {
  const { dispatch, activity } = renderLiveActivity();
  dispatch({ kind: 'status', text: 'Reconnecting 2/5', statusDetail: OVERLOADED, seq: 42, runStartedAt: 100 });
  dispatch({ kind: 'chat_subscribed', isProcessing: true, lastSeq: 1, runStartedAt: 200, statusText: null });
  assert.equal(activity()?.statusText, null);
  assert.equal(activity()?.statusDetail, null);
  assert.equal(activity()?.canInterrupt, true);
  dispatch({ kind: 'chat_subscribed', isProcessing: true, runStartedAt: 200, statusText: 'Reconnecting 1/5', statusDetail: 'Network' });
  assert.equal(activity()?.statusDetail, 'Network');
  dispatch({ kind: 'chat_subscribed', isProcessing: true, runStartedAt: 200, statusText: null });
  assert.equal(activity()?.statusText, null);
});

test('only a newer run in a poll retires a cached Codex retry', () => {
  const { hook, dispatch, activity } = renderLiveActivity();
  dispatch({ kind: 'status', text: 'Reconnecting 2/5', statusDetail: OVERLOADED, runStartedAt: 100 });
  for (const startedAt of [100, 90]) {
    act(() => hook.result.current.syncProcessingSessions([{ sessionId: SESSION, startedAt }]));
    assert.equal(activity()?.statusDetail, OVERLOADED);
  }
  act(() => hook.result.current.syncProcessingSessions([{ sessionId: SESSION, startedAt: 200 }]));
  assert.equal(activity()?.statusText, null);
  assert.equal(activity()?.statusDetail, null);
  assert.equal(activity()?.startedAt, 200);
});

test('the first retry updates the same polite region that was empty while idle', () => {
  const { container, rerender } = render(<ActivityIndicator activity={null} />);
  const region = container.querySelector('[role="status"]');
  assert.ok(region);
  assert.equal(region.textContent, '');
  rerender(<ActivityIndicator activity={{ statusText: 'Reconnecting 1/5', canInterrupt: true, startedAt: Date.now() }} />);
  assert.equal(container.querySelector('[role="status"]'), region);
  assert.equal(region.textContent, 'Reconnecting 1/5…');
  rerender(<ActivityIndicator activity={null} />);
  assert.equal(region.textContent, '');
});
