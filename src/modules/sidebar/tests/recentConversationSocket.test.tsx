import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { afterEach, test, vi } from 'vitest';

import { useSidebarController } from '@/modules/sidebar/hooks/useSidebarController';
import { useWebSocket, WebSocketProvider } from '@/shared/context/WebSocketContext';

const AUTH = vi.hoisted(() => ({ user: { id: 1 }, token: 'token-1', isLoading: false }));
const feed = vi.hoisted(() => vi.fn());
vi.mock('@/modules/auth', () => ({ useAuth: () => AUTH }));
vi.mock('@/shared/api', () => ({ api: {
  recentConversations: feed,
  archivedProjects: async () => ({ ok: true, json: async () => ({ data: { projects: [] } }) }),
  getArchivedSessions: async () => ({ ok: true, json: async () => ({ data: { sessions: [] } }) }),
} }));

class Socket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: Socket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() { Socket.instances.push(this); }
  open() {
    this.readyState = Socket.OPEN;
    this.onopen?.();
  }
  close() {
    this.readyState = Socket.CLOSED;
    this.onclose?.();
  }
  send() {}
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test('production socket dispatch refreshes an unloaded project and catches up after reconnect', async () => {
  localStorage.clear();
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', Socket);
  Socket.instances = [];
  const first = { sessionId: 'first', sessionTitle: 'First', provider: 'claude', projectId: null,
    projectDisplayName: 'External', lastActivity: '2026-11-27T00:00:00Z' };
  const resumed = { ...first, sessionId: 'resumed', provider: 'codex', sessionTitle: 'Resumed' };
  let rows = [first];
  feed.mockImplementation(async () => ({ ok: true, json: async () => ({ data: {
    conversations: rows, total: rows.length, hasMore: false,
  } }) }));
  const projects: [] = [];
  const { result, unmount } = renderHook(() => {
    const { subscribe } = useWebSocket();
    return useSidebarController({
      projects, selectedProject: null, selectedSession: null,
      activeSessions: new Set<string>(), backgroundSessionIds: new Set<string>(),
      isLoading: false, isMobile: false, sidebarVisible: true,
      t: ((key: string) => key) as unknown as TFunction,
      onRefresh: vi.fn(), onProjectSelect: vi.fn(), onSessionSelect: vi.fn(),
      setCurrentProject: vi.fn(), setSidebarVisible: vi.fn(), subscribeToSessionEvents: subscribe,
    });
  }, { wrapper: WebSocketProvider });
  await act(async () => {
    Socket.instances[0].open();
    result.current.setSearchMode('conversations');
  });
  assert.deepEqual(result.current.recentConversations, [first]);
  rows = [resumed, first];
  await act(async () => {
    Socket.instances[0].onmessage?.({ data: JSON.stringify({
      kind: 'session_upserted',
      sessionId: resumed.sessionId,
      providerSessionId: 'native-resumed',
      provider: resumed.provider,
      session: { id: resumed.sessionId, summary: resumed.sessionTitle, messageCount: 0, lastActivity: resumed.lastActivity },
      project: null,
      timestamp: resumed.lastActivity,
    }) });
    await vi.advanceTimersByTimeAsync(150);
  });
  assert.deepEqual(result.current.recentConversations, rows);
  rows = [first, resumed];
  await act(async () => {
    Socket.instances[0].close();
    await vi.advanceTimersByTimeAsync(2999);
    assert.equal(Socket.instances.length, 1);
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(Socket.instances.length, 2);
    Socket.instances[1].open();
    await vi.advanceTimersByTimeAsync(150);
  });
  assert.deepEqual(result.current.recentConversations, rows);
  assert.equal(feed.mock.calls.length, 3);
  unmount();
});
