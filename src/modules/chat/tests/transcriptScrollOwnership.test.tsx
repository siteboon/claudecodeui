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
function createContainer(initialScrollHeight: number, clientHeight: number) {
  let scrollHeight = initialScrollHeight;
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

  /**
   * Moves the view the way a wheel, a drag or the scrollbar does: the offset
   * changes without going through the hook's own writes, then the browser
   * reports it with a scroll event.
   */
  const userScrollTo = (next: number) => {
    scrollTop = next;
    element.dispatchEvent(new Event('scroll'));
  };

  /**
   * Rows above the fold grow after they are on screen, and the browser's scroll
   * anchoring moves the view by part of that growth, again with a scroll event.
   */
  const layoutShift = (grewBy: number, shiftedBy: number) => {
    scrollHeight += grewBy;
    scrollTop += shiftedBy;
    element.dispatchEvent(new Event('scroll'));
  };

  return {
    element: element as HTMLDivElement,
    writes,
    get scrollHeight() { return scrollHeight; },
    userScrollTo,
    layoutShift,
  };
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

describe('a busy session that keeps adding messages', () => {
  // Issue #1633: with tool output arriving every second or two, the first few
  // pixels of a scroll up were still inside the 50px "near bottom" band, so
  // the next message pulled the view back to the bottom.
  it('leaves a reader who moved up a few pixels where they are when the next message lands', async () => {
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

    const addMessage = (index: number) => {
      messages.set(SESSION_A, [
        ...messages.get(SESSION_A)!,
        buildMessage(index, `2026-01-01T00:00:0${index}.000Z`),
      ]);
      act(() => {
        rerender({ session: { id: SESSION_A } as ProjectSession });
      });
    };

    // The session is followed at the bottom while its messages arrive.
    addMessage(1);
    act(() => {
      vi.advanceTimersByTime(200);
    });

    // The reader starts to scroll up: 20px, well inside the 50px band.
    await act(async () => {
      container.userScrollTo(5000 - 500 - 20);
    });
    container.writes.length = 0;

    addMessage(2);
    act(() => {
      vi.advanceTimersByTime(400);
    });

    assert.deepEqual(
      container.writes,
      [],
      `the next message must not pull a reader who moved up back to the bottom; got ${JSON.stringify(container.writes)}`,
    );
  });
});

describe('following a row that grows in place', () => {
  /** The row a streamed reply is rewritten into on every tick. */
  const streamedRow = (content: string): NormalizedMessage => ({
    id: `__streaming_${SESSION_A}`,
    kind: 'stream_delta',
    role: 'assistant',
    provider: 'claude',
    sessionId: SESSION_A,
    content,
    timestamp: '2026-01-01T00:00:01.000Z',
  } as NormalizedMessage);

  /**
   * Opens session A on a prompt and the first words of its reply, with the
   * view resting on the bottom edge and the scroll listener attached.
   */
  async function openStreamingSession() {
    // An earlier reply first: the row the jumps below go to. It is a reply, and
    // long enough to be quoted, because a quote is only looked for in replies.
    const earlier = {
      ...buildMessage(1, '2025-12-31T23:59:00.000Z'),
      content: 'You can read the installation guide before running the setup script on the server.',
    } as NormalizedMessage;
    const prompt = buildMessage(0, '2026-01-01T00:00:00.000Z');
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, [earlier, prompt]]]);
    const store = createStore(messages);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    const stream = (content: string) => {
      messages.set(SESSION_A, [earlier, prompt, streamedRow(content)]);
      act(() => {
        rerender({ session: { id: SESSION_A } as ProjectSession });
      });
    };

    // The reply's row arrives, and its deferred scroll runs out.
    stream('The first');
    act(() => {
      vi.advanceTimersByTime(200);
    });
    container.writes.length = 0;

    return { container, result, stream };
  }

  it('keeps the newest text in view while a reply streams in', async () => {
    const { container, stream } = await openStreamingSession();

    // Same row, more text: the row count the deferred scroll waits for is unchanged.
    stream('The first words of a reply that keeps growing past the bottom of the view');

    assert.deepEqual(
      container.writes,
      [container.scrollHeight],
      'the view must be pinned to the bottom in the same commit the text grew in',
    );
  });

  it('lets the reader move up a few pixels without being pulled back', async () => {
    const { container, result, stream } = await openStreamingSession();

    // 20px above the bottom edge: still inside the 50px "near bottom" band.
    await act(async () => {
      container.userScrollTo(5000 - 500 - 20);
    });

    assert.equal(
      result.current.isUserScrolledUp,
      true,
      'moving up off the bottom edge must stop the following, however short the move',
    );

    stream('The first words of a reply that keeps growing past the bottom of the view');
    act(() => {
      vi.advanceTimersByTime(200);
    });

    assert.deepEqual(
      container.writes,
      [],
      `a reader who moved up must stay where they are; got ${JSON.stringify(container.writes)}`,
    );
  });

  it('keeps following after late layout leaves a gap the reader did not make', async () => {
    const { container, result, stream } = await openStreamingSession();

    // Measured in Chromium on a freshly opened session: 93px taller, view moved by 43px.
    await act(async () => {
      container.userScrollTo(5000 - 500);
      container.layoutShift(93, 43);
      container.layoutShift(60, 0);
    });
    assert.equal(result.current.isUserScrolledUp, false, 'the reader has not moved');

    stream('The first words of a reply that keeps growing past the bottom of the view');
    expect(container.writes).toContain(container.scrollHeight);

    // A real scroll up still stops it, also when rows grow in the same moment.
    await act(async () => {
      container.userScrollTo(container.scrollHeight - 500 - 20);
      container.layoutShift(40, 10);
    });
    assert.equal(result.current.isUserScrolledUp, true);
  });

  it('takes a scroll for the reader\'s when no earlier position is known', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]]]);
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store: createStore(messages),
    });
    // Attached after the last render, so the hook has not recorded a position.
    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    container.element.scrollTop = 1000;

    await act(async () => {
      await result.current.handleScroll();
    });

    assert.equal(result.current.isUserScrolledUp, true);
  });

  /**
   * Puts a row into the pane, `fromBottom` px above the bottom edge of the
   * content, and jumps to it: directly, or through a quote taken from it.
   */
  async function revealRowAbove(
    session: Awaited<ReturnType<typeof openStreamingSession>>,
    fromBottom: number,
    through: 'message' | 'quote' = 'message',
  ) {
    const { container, result } = session;
    const earlier = result.current.chatMessages[0];
    const row = document.createElement('div');
    row.setAttribute('data-message-timestamp', String(earlier.timestamp));
    const scrollIntoView = vi.fn();
    row.scrollIntoView = scrollIntoView;
    row.getBoundingClientRect = () => (
      { top: container.scrollHeight - fromBottom - container.element.scrollTop, height: 40 } as DOMRect
    );
    container.element.appendChild(row);
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(0);
      return 0;
    });

    await act(async () => {
      if (through === 'message') {
        result.current.revealMessage(earlier);
      } else {
        result.current.revealQuoteSource(String(earlier.content));
      }
    });
    // The quote's way there goes through the search jump, which waits a little.
    for (let waited = 0; waited < 2000 && scrollIntoView.mock.calls.length === 0; waited += 50) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
    }
    assert.equal(scrollIntoView.mock.calls.length, 1);
  }

  it.each(['message', 'quote'] as const)('does not cancel a jump to an earlier row (%s) when text streams in before the jump moves', async (through) => {
    const session = await openStreamingSession();
    const { container, result, stream } = session;
    await act(async () => {
      container.userScrollTo(5000 - 500);
    });

    await revealRowAbove(session, 4000, through);
    container.writes.length = 0;
    stream('The first words, and more');
    // The smooth scroll starts slowly: one pixel is still on the bottom edge.
    await act(async () => {
      container.userScrollTo(5000 - 500 - 1);
    });
    stream('The first words, and more, and more again');

    assert.deepEqual(container.writes, [], 'the view must be left to the jump');
    assert.equal(result.current.isUserScrolledUp, true);
  });

  it('keeps following after a jump to a row that is in view at the bottom', async () => {
    const session = await openStreamingSession();

    await revealRowAbove(session, 100);

    assert.equal(session.result.current.isUserScrolledUp, false);
  });

  it('follows again once the reader scrolls back down to the bottom', async () => {
    const { container, result, stream } = await openStreamingSession();

    await act(async () => {
      container.userScrollTo(5000 - 500 - 20);
    });
    await act(async () => {
      container.userScrollTo(5000 - 500);
    });
    assert.equal(result.current.isUserScrolledUp, false);
    container.writes.length = 0;

    stream('The first words of a reply that keeps growing past the bottom of the view');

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
    const fireObservers = () => { for (const callback of observers) callback(); };
    const resize = () => act(fireObservers);
    return { view, resize, fireObservers };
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

  it('leaves a scroll up alone when the pane shrinks in the same frame', async () => {
    const container = createResizableContainer(5000, 500);
    const { view, fireObservers } = await renderAttached(container.element);
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    act(() => { void view.result.current.handleScroll(); });

    act(() => {
      container.setScrollTop(4400);
      void view.result.current.handleScroll();
      container.size.clientHeight = 460;
      fireObservers();
    });
    assert.equal(container.scrollTop(), 4400);
  });

  it('leaves a jump to an earlier row alone when the pane shrinks in the same frame', async () => {
    const container = createResizableContainer(5000, 500);
    const { view, fireObservers } = await renderAttached(container.element);
    // The scroll to the bottom on opening takes a few frames; it is over by the jump.
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    const earlier = view.result.current.chatMessages[0];
    const row = document.createElement('div');
    row.setAttribute('data-message-timestamp', String(earlier.timestamp));
    row.scrollIntoView = vi.fn();
    row.getBoundingClientRect = () => ({ top: -3000, height: 40 } as DOMRect);
    container.element.appendChild(row);
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 0; });

    container.setScrollTop(4400);
    act(() => {
      view.result.current.revealMessage(earlier);
      container.size.clientHeight = 460;
      fireObservers();
    });

    assert.equal(vi.mocked(row.scrollIntoView).mock.calls.length, 1);
    assert.equal(container.scrollTop(), 4400);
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
