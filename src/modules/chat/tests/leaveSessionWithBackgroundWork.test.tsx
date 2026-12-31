import assert from 'node:assert/strict';

import { useLayoutEffect } from 'react';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { Project, ProjectSession, SessionActivityMap } from '@/shared/types';

/**
 * Clearing the selection (new chat, project switch) resets the pane — unless
 * the viewed session is mid-response, when the selection is only lagging the
 * router and the view must survive. A session whose turn has ended with
 * background work still running is not mid-response: it is a real session
 * the user is leaving, and the pane must follow.
 */

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionTokenUsage: () => Promise.resolve({ ok: false, json: async () => ({}) }),
    },
  },
}));

const project: Project = {
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'Repo',
  isStarred: false,
};
const session: ProjectSession = { id: 'session-a', summary: 'A', lastActivity: '2026-01-01T00:00:00.000Z', messageCount: 1 } as ProjectSession;

const store = {
  fetchFromServer: vi.fn(async () => ({ fetchedAt: 1, status: 'idle' as const, total: 0, hasMore: false, offset: 0 })),
  fetchMore: vi.fn(),
  appendRealtime: vi.fn(),
  refreshLatestFromServer: vi.fn(),
  setActiveSession: vi.fn(),
  isStale: vi.fn(() => false),
  updateStreaming: vi.fn(),
  finalizeStreaming: vi.fn(),
  getMessages: vi.fn(() => []),
  getSessionSlot: vi.fn(() => ({ fetchedAt: 1, status: 'idle' as const, total: 0, hasMore: false, offset: 0 })),
};

async function renderWith(processingSessions: SessionActivityMap, openNewSession = false) {
  const { useChatSessionState } = await import('@/modules/chat/hooks/useChatSessionState');
  const resetStreamingState = vi.fn();
  const bindings: (string | null)[] = [];
  const hook = renderHook(
    ({ selectedSession, trigger }: { selectedSession: ProjectSession | null; trigger: number }) => {
      const chat = useChatSessionState({
        newSessionTrigger: trigger,
        isActive: true,
        selectedProject: project,
        selectedSession,
        ws: null,
        sendMessage: vi.fn(),
        resetStreamingState,
        statusCheckSentAtRef: { current: new Map() },
        lastSeqRef: { current: new Map() },
        sessionStore: store as never,
        processingSessions,
      });
      // A keystroke can reach the composer after any commit, before passive effects run.
      useLayoutEffect(() => {
        if (!selectedSession) bindings.push(chat.currentSessionId);
      });
      return chat;
    },
    { initialProps: { selectedSession: session as ProjectSession | null, trigger: 0 } },
  );
  assert.equal(hook.result.current.currentSessionId, 'session-a');
  resetStreamingState.mockClear();
  await act(async () => {
    hook.rerender({ selectedSession: null, trigger: openNewSession ? 1 : 0 });
  });
  return { hook, resetStreamingState, bindings };
}

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

test('leaving a session whose turn has ended, with its background work running, resets the pane', async () => {
  const { hook, resetStreamingState } = await renderWith(new Map([
    ['session-a', { statusText: null, canInterrupt: false, startedAt: 1, background: true, tasks: [] }],
  ]));

  assert.equal(hook.result.current.currentSessionId, null);
  assert.equal(resetStreamingState.mock.calls.length, 1);
});

test('a session mid-response keeps its view while the selection catches up', async () => {
  const { hook, resetStreamingState } = await renderWith(new Map([
    ['session-a', { statusText: null, canInterrupt: true, startedAt: 1 }],
  ]));

  assert.equal(hook.result.current.currentSessionId, 'session-a');
  assert.equal(resetStreamingState.mock.calls.length, 0);
});

test('New Session detaches the previous draft target on the first commit', async () => {
  const { bindings } = await renderWith(new Map(), true);

  assert.equal(bindings[0], null, 'typing immediately must not write to the previous session');
  assert.ok(bindings.every((id) => id === null));
});
