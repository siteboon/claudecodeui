import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NormalizedMessage, Project, ProjectSession } from '@/shared/types';

/**
 * The transcript's scroll position is written from five places coordinated by
 * refs and timers rather than by one owner. These are the two cases where that
 * coordination was observably wrong; both are timing bugs, so they are driven
 * on fake timers rather than by clicking.
 */

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionTokenUsage: () => Promise.resolve({ ok: false, json: async () => ({}) }),
    },
  },
}));

const SESSION_A = 'session-a';
const SESSION_B = 'session-b';

const project: Project = {
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'Repo',
  isStarred: false,
};

const buildMessage = (index: number, timestamp: string): NormalizedMessage => ({
  id: `m-${index}`,
  kind: 'text',
  role: index % 2 === 0 ? 'user' : 'assistant',
  provider: 'claude',
  sessionId: SESSION_A,
  content: `message ${index}`,
  timestamp,
} as NormalizedMessage);

/**
 * jsdom has no layout, so scrollHeight/clientHeight are always 0 and assigning
 * scrollTop emits nothing. These are the exact reads the scroll code makes.
 */
function createContainer(scrollHeight: number, clientHeight: number) {
  const element = document.createElement('div');
  const writes: number[] = [];
  let scrollTop = scrollHeight - clientHeight;

  Object.defineProperty(element, 'scrollHeight', { get: () => scrollHeight });
  Object.defineProperty(element, 'clientHeight', { get: () => clientHeight });
  Object.defineProperty(element, 'scrollTop', {
    get: () => scrollTop,
    set: (next: number) => {
      scrollTop = next;
      writes.push(next);
    },
  });

  return { element: element as HTMLDivElement, writes, scrollHeight };
}

function createStore(messagesBySession: Map<string, NormalizedMessage[]>) {
  // A hydrated slot, so the session-loading effect takes its early return
  // instead of re-fetching on every render.
  const slotFor = (sessionId: string) => ({
    fetchedAt: 1,
    status: 'idle' as const,
    total: messagesBySession.get(sessionId)?.length ?? 0,
    hasMore: false,
    offset: messagesBySession.get(sessionId)?.length ?? 0,
  });

  return {
    fetchFromServer: vi.fn(async (sessionId: string) => slotFor(sessionId)),
    fetchMore: vi.fn(async (sessionId: string) => ({ slot: slotFor(sessionId), prependedCount: 0 })),
    appendRealtime: vi.fn(),
    refreshLatestFromServer: vi.fn(async (sessionId: string) => ({
      slot: slotFor(sessionId),
      applied: true,
      changed: false,
      deferred: false,
    })),
    setActiveSession: vi.fn(),
    isStale: vi.fn(() => false),
    updateStreaming: vi.fn(),
    finalizeStreaming: vi.fn(),
    getMessages: vi.fn((sessionId: string) => messagesBySession.get(sessionId) ?? []),
    getSessionSlot: vi.fn((sessionId: string) => slotFor(sessionId)),
  };
}

async function renderChatSessionState(options: {
  session: ProjectSession;
  store: ReturnType<typeof createStore>;
}) {
  const { useChatSessionState } = await import('@/modules/chat/hooks/useChatSessionState');

  return renderHook(
    ({ session }: { session: ProjectSession }) =>
      useChatSessionState({
        isActive: true,
        selectedProject: project,
        selectedSession: session,
        ws: null,
        sendMessage: vi.fn(),
        resetStreamingState: vi.fn(),
        statusCheckSentAtRef: { current: new Map() },
        lastSeqRef: { current: new Map() },
        sessionStore: options.store as never,
      }),
    { initialProps: { session: options.session } },
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  // The initial-scroll effect is a separate writer that re-scrolls to the
  // bottom every animation frame until the height settles. It would satisfy an
  // assertion meant for the deferred timer, so it is silenced here — these
  // tests are about which writer wins, and it is not one of the two.
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.resetModules();
});

describe('deferred scroll-to-bottom', () => {
  it('does not yank the view back down when the user scrolls up inside the delay', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
    ]);
    const store = createStore(messages);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    // A new row lands while the user is at the bottom: a scroll is armed for +50ms.
    messages.set(SESSION_A, [
      ...messages.get(SESSION_A)!,
      buildMessage(1, '2026-01-01T00:00:01.000Z'),
    ]);
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession });
    });

    // ...and the user drags upward before it fires.
    act(() => {
      result.current.setIsUserScrolledUp(true);
    });
    container.writes.length = 0;

    act(() => {
      vi.advanceTimersByTime(200);
    });

    assert.deepEqual(
      container.writes,
      [],
      `a scroll armed before the user scrolled up must not fire afterwards; got ${JSON.stringify(container.writes)}`,
    );
  });

  it('still sticks to the bottom when the user has not scrolled away', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
    ]);
    const store = createStore(messages);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    messages.set(SESSION_A, [
      ...messages.get(SESSION_A)!,
      buildMessage(1, '2026-01-01T00:00:01.000Z'),
    ]);
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession });
    });
    container.writes.length = 0;

    act(() => {
      vi.advanceTimersByTime(200);
    });

    expect(container.writes).toContain(container.scrollHeight);
  });
});

describe('search jump ownership', () => {
  it('does not follow the user into the next session', { timeout: 20_000 }, async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
      [SESSION_B, [buildMessage(1, '2026-01-01T00:00:05.000Z')]],
    ]);
    const store = createStore(messages);
    const searchSession = {
      id: SESSION_A,
      __searchTargetSnippet: 'message 0',
      __searchTargetTimestamp: '2026-01-01T00:00:00.000Z',
    } as unknown as ProjectSession;

    const { result, rerender } = await renderChatSessionState({ session: searchSession, store });

    const container = createContainer(5000, 500);
    // The row session B renders. The jump requested against session A resolves
    // by timestamp, and on its last retry it accepts the nearest row it can
    // find — which, after the switch, is this one.
    const sessionBRow = document.createElement('div');
    sessionBRow.setAttribute('data-message-timestamp', '2026-01-01T00:00:05.000Z');
    container.element.appendChild(sessionBRow);

    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    // Let the jump arm and start retrying.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    // The user gives up waiting and opens a different session.
    await act(async () => {
      rerender({ session: { id: SESSION_B } as ProjectSession });
    });

    // Let the whole retry budget elapse (20 retries, 150ms apart).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3400);
    });

    assert.equal(
      scrollIntoView.mock.calls.length,
      0,
      'a jump requested in the previous session must not scroll the new one',
    );
    assert.equal(
      container.element.querySelectorAll('.search-highlight-flash').length,
      0,
      'and must not flash the search highlight on one of its rows',
    );
  });
});

describe('older-history restore', () => {
  // Issue #1574: the position to restore was captured when the request went
  // out, so the prepend undid whatever the reader scrolled while it loaded.
  it('keeps the scrolling the reader did while the older page was loading', async () => {
    const olderPage = Array.from({ length: 20 }, (_, index) => (
      buildMessage(index, new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString())
    ));
    const latestPage = Array.from({ length: 20 }, (_, index) => (
      buildMessage(20 + index, new Date(Date.UTC(2026, 0, 1, 0, 1, index)).toISOString())
    ));
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, latestPage]]);
    const store = createStore(messages);
    store.getSessionSlot.mockImplementation(() => ({
      fetchedAt: 1, status: 'idle' as const, total: 40, hasMore: true, offset: 20,
    }));
    store.fetchFromServer.mockImplementation(async () => ({
      fetchedAt: 1, status: 'idle' as const, total: 40, hasMore: true, offset: 20,
    }));

    // The older page lands only when the test says so, like a slow network.
    let deliverOlderPage: () => void = () => undefined;
    store.fetchMore.mockImplementation(() => new Promise((resolve) => {
      deliverOlderPage = () => {
        messages.set(SESSION_A, [...olderPage, ...latestPage]);
        resolve({
          slot: { fetchedAt: 1, status: 'idle' as const, total: 40, hasMore: false, offset: 40 },
          prependedCount: 20,
        });
      };
    }) as never);

    // The first rendered row, laid out 100px down the content until the older
    // page renders above it and pushes it 2000px further down. React renders
    // the page when the hook reads the merged messages, so the model moves the
    // row then.
    let rowContentTop = 100;
    const getMessages = store.getMessages.getMockImplementation()!;
    store.getMessages.mockImplementation((sessionId: string) => {
      const list = getMessages(sessionId);
      if (list.length === 40) rowContentTop = 2100;
      return list;
    });

    const { result } = await renderChatSessionState({ session: { id: SESSION_A } as ProjectSession, store });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });

    const container = createContainer(6000, 500);
    const pane = container.element;
    pane.getBoundingClientRect = () => ({ top: 0, bottom: 500, height: 500, width: 400 }) as DOMRect;
    pane.getClientRects = () => [pane.getBoundingClientRect()] as unknown as DOMRectList;
    const row = document.createElement('div');
    row.className = 'chat-message';
    row.getBoundingClientRect = () => {
      const top = rowContentTop - pane.scrollTop;
      return { top, bottom: top + 300, height: 300, width: 400 } as DOMRect;
    };
    pane.appendChild(row);
    document.body.appendChild(pane);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = pane;

    // Reaching the top asks for the older page...
    pane.scrollTop = 90;
    await act(async () => {
      void result.current.handleScroll();
      await vi.advanceTimersByTimeAsync(0);
    });
    assert.equal(store.fetchMore.mock.calls.length, 1, 'the older page must have been requested');

    // ...and the momentum carries the transcript another 60px while it loads.
    pane.scrollTop = 30;
    const offsetBeforePage = row.getBoundingClientRect().top;

    await act(async () => {
      deliverOlderPage();
      await vi.advanceTimersByTimeAsync(0);
    });

    assert.equal(
      row.getBoundingClientRect().top,
      offsetBeforePage,
      'the row on screen when the page arrived must stay where it was, not jump back to where it was at the request',
    );
    pane.remove();
  });
});

describe('the transcript pane shrinking under the reader', () => {
  /** A container whose visible height the test can change, as the composer growing does. */
  function createResizableContainer(scrollHeight: number, clientHeight: number) {
    const element = document.createElement('div');
    const size = { clientHeight, scrollHeight };
    let scrollTop = scrollHeight - clientHeight;
    Object.defineProperty(element, 'scrollHeight', { get: () => size.scrollHeight });
    Object.defineProperty(element, 'clientHeight', { get: () => size.clientHeight });
    // Like a browser: a write is clamped to the current maximum, and the
    // position does not move by itself when the visible height changes.
    const clamp = (next: number) => Math.max(0, Math.min(next, size.scrollHeight - size.clientHeight));
    Object.defineProperty(element, 'scrollTop', { get: () => scrollTop, set: (next: number) => { scrollTop = clamp(next); } });
    return { element: element as HTMLDivElement, size, scrollTop: () => scrollTop, setScrollTop: (next: number) => { scrollTop = clamp(next); } };
  }

  async function renderAttached(container: HTMLDivElement, options: { mountWithProject?: boolean } = {}) {
    const observers: Array<() => void> = [];
    vi.stubGlobal('ResizeObserver', class {
      private readonly callback: () => void;
      constructor(callback: () => void) { this.callback = callback; }
      observe() { observers.push(this.callback); }
      unobserve() {}
      disconnect() {}
    });
    const { useChatSessionState } = await import('@/modules/chat/hooks/useChatSessionState');
    const store = createStore(new Map([[SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]]]));
    const view = renderHook(
      ({ active, withProject }: { active: boolean; withProject: boolean }) => useChatSessionState({
        isActive: active,
        selectedProject: withProject ? project : null,
        selectedSession: { id: SESSION_A } as ProjectSession,
        ws: null,
        sendMessage: vi.fn(),
        resetStreamingState: vi.fn(),
        statusCheckSentAtRef: { current: new Map() },
        lastSeqRef: { current: new Map() },
        sessionStore: store as never,
      }),
      { initialProps: { active: !options.mountWithProject ? false : true, withProject: !options.mountWithProject } },
    );
    // The pane is on screen before the transcript becomes active, as in the app,
    // or (no project yet) it mounts with the project's selection.
    (view.result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container;
    act(() => { view.rerender({ active: true, withProject: true }); });
    const resize = () => act(() => { for (const callback of observers) callback(); });
    return { view, resize };
  }

  it('keeps a reader at the bottom there when the composer grows', async () => {
    const container = createResizableContainer(5000, 500);
    const { resize } = await renderAttached(container.element);

    // The activity indicator appears in the composer: the pane loses 40px.
    container.size.clientHeight = 460;
    resize();

    assert.equal(container.scrollTop(), 5000 - 460, 'the last line stays visible');
  });

  it('keeps a reader at the bottom when wrapping text grows the transcript as the pane shrinks', async () => {
    const container = createResizableContainer(5000, 500);
    const { resize } = await renderAttached(container.element);

    // A narrower workspace: the composer wraps taller and so does the text.
    container.size.clientHeight = 460;
    container.size.scrollHeight = 5100;
    resize();

    assert.equal(container.scrollTop(), 5100 - 460);
  });

  it('watches the pane that mounts when a project is selected', async () => {
    const container = createResizableContainer(5000, 500);
    const { resize } = await renderAttached(container.element, { mountWithProject: true });

    container.size.clientHeight = 460;
    resize();

    assert.equal(container.scrollTop(), 5000 - 460);
  });

  it('leaves a reader who scrolled up where they are', async () => {
    const container = createResizableContainer(5000, 500);
    const { view, resize } = await renderAttached(container.element);
    container.setScrollTop(2000);
    act(() => { view.result.current.setIsUserScrolledUp(true); });

    container.size.clientHeight = 460;
    resize();

    assert.equal(container.scrollTop(), 2000);
  });
});
