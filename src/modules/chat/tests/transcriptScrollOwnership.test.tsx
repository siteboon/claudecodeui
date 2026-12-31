import assert from 'node:assert/strict';

import { createRef } from 'react';
import { act, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as SharedApiModule from '@/shared/api';
import ChatMessagesPane from '@/modules/chat/transcript/ChatMessagesPane';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import { getMessageKeys } from '@/modules/chat/utils/messageKeys';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { NormalizedMessage, Project, ProjectSession } from '@/shared/types';
import { getSessionReadPosition, markResponsesRead, startSessionReadTracking } from '@/shared/utils';

/**
 * The transcript's scroll position is written from five places coordinated by
 * refs and timers rather than by one owner. These are the two cases where that
 * coordination was observably wrong; both are timing bugs, so they are driven
 * on fake timers rather than by clicking.
 */

const sessionMessages = vi.fn();

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<typeof SharedApiModule>();
  return {
    ...actual,
    api: {
      ...actual.api,
      providers: {
        ...actual.api.providers,
        sessionMessages: (...args: unknown[]) => sessionMessages(...args),
        sessionTokenUsage: () => Promise.resolve({ ok: false, json: async () => ({}) }),
      },
    },
  };
});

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
    merged: messagesBySession.get(sessionId) ?? [],
    status: 'idle' as 'idle' | 'loading' | 'error',
    total: messagesBySession.get(sessionId)?.length ?? 0,
    hasMore: false,
    offset: messagesBySession.get(sessionId)?.length ?? 0,
  });

  return {
    fetchFromServer: vi.fn(async (sessionId: string, _options?: { limit?: number | null; signal?: AbortSignal }) => slotFor(sessionId)),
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
  session: ProjectSession | null;
  store: ReturnType<typeof createStore>;
}) {
  const { useChatSessionState } = await import('@/modules/chat/hooks/useChatSessionState');
  const sendMessage = vi.fn();
  const resetStreamingState = vi.fn();
  const statusCheckSentAtRef = { current: new Map<string, number>() };
  const lastSeqRef = { current: new Map<string, number>() };

  const initialProps: { session: ProjectSession | null; trigger?: number; selectedProject?: Project; active?: boolean } = { session: options.session };

  return renderHook(
    ({ session, trigger, selectedProject = project, active = true }: typeof initialProps) =>
      useChatSessionState({
        isActive: active,
        selectedProject,
        selectedSession: session,
        newSessionTrigger: trigger,
        ws: null,
        sendMessage,
        resetStreamingState,
        statusCheckSentAtRef,
        lastSeqRef,
        sessionStore: options.store as never,
      }),
    { initialProps },
  );
}

beforeEach(() => {
  sessionMessages.mockReset();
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

it('clears initial-history loading on New Session and ignores a late response', async () => {
  const store = createStore(new Map());
  const slot = store.getSessionSlot(SESSION_A);
  let resolvePage!: (response: typeof slot) => void;
  store.fetchFromServer.mockImplementationOnce(() => new Promise(resolve => { resolvePage = resolve; }));
  const view = await renderChatSessionState({ session: { id: SESSION_A }, store });
  expect(view.result.current.isLoadingSessionMessages).toBe(true);

  view.rerender({ session: null, trigger: 1 });
  expect(view.result.current.isLoadingSessionMessages).toBe(false);
  await act(async () => { resolvePage({ ...slot, hasMore: true, total: 99 }); });
  expect(view.result.current.hasMoreMessages).toBe(false);
  expect(view.result.current.totalMessages).toBe(0);
});

it('finishes a pending initial page after metadata refresh for the same project', async () => {
  const store = createStore(new Map());
  const slot = store.getSessionSlot(SESSION_A);
  let resolvePage!: (response: typeof slot) => void;
  store.fetchFromServer.mockImplementationOnce(() => new Promise(resolve => { resolvePage = resolve; }));
  const view = await renderChatSessionState({ session: { id: SESSION_A }, store });

  view.rerender({ session: { id: SESSION_A }, selectedProject: { ...project } });
  expect(store.fetchFromServer).toHaveBeenCalledOnce();
  await act(async () => { resolvePage({ ...slot, hasMore: true, total: 99 }); });
  expect(view.result.current.isLoadingSessionMessages).toBe(false);
  expect(view.result.current.hasMoreMessages).toBe(true);
  expect(view.result.current.totalMessages).toBe(99);
});

it('retries an initial page invalidated by an edit while the visit is still active', async () => {
  const store = createStore(new Map());
  const slot = store.getSessionSlot(SESSION_A);
  let release!: (response: null) => void;
  store.fetchFromServer.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }) as never);
  store.fetchFromServer.mockResolvedValueOnce({ ...slot, total: 3 });
  const view = await renderChatSessionState({ session: { id: SESSION_A }, store });
  expect(view.result.current.isLoadingSessionMessages).toBe(true);
  await act(async () => { release(null); });
  expect(store.fetchFromServer).toHaveBeenCalledTimes(2);
  expect(view.result.current.isLoadingSessionMessages).toBe(false);
  expect(view.result.current.totalMessages).toBe(3);
});

it('ignores an older-page response from a previous visit to the same session', async () => {
  const store = createStore(new Map());
  const slot = store.getSessionSlot(SESSION_A);
  store.fetchFromServer.mockResolvedValue({ ...slot, hasMore: true, total: 8 });
  let resolveOlder!: (response: { slot: typeof slot; prependedCount: number }) => void;
  store.fetchMore.mockImplementationOnce(() => new Promise(resolve => { resolveOlder = resolve; }));
  const view = await renderChatSessionState({ session: { id: SESSION_A }, store });
  await act(async () => {});
  const container = createContainer(500, 400);
  container.element.scrollTop = 5;
  (view.result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
  act(() => { void view.result.current.handleScroll(); });
  expect(store.fetchMore).toHaveBeenCalledOnce();

  view.rerender({ session: { id: SESSION_B } });
  view.rerender({ session: { id: SESSION_A } });
  await act(async () => { resolveOlder({ slot: { ...slot, total: 99 }, prependedCount: 1 }); });
  expect(view.result.current.totalMessages).toBe(8);
  expect(view.result.current.hasMoreMessages).toBe(true);
});

describe('Load all ownership', () => {
  it('clears a full-history HTTP 503 and leaves older pages available', async () => {
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { useChatSessionState } = await import('@/modules/chat/hooks/useChatSessionState');
    const early = buildMessage(0, '2026-01-01T00:00:01.000Z');
    const late = buildMessage(1, '2026-01-01T00:00:02.000Z');
    const page = (messages: NormalizedMessage[], hasMore: boolean) => ({
      ok: true, json: async () => ({ data: { messages, total: 2, hasMore } }),
    });
    sessionMessages.mockResolvedValueOnce(page([late], true))
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce(page([early], false));
    const session = { id: SESSION_A };
    const sendMessage = vi.fn();
    const resetStreamingState = vi.fn();
    const statusCheckSentAtRef = { current: new Map<string, number>() };
    const lastSeqRef = { current: new Map<string, number>() };
    const { result } = renderHook(() => {
      const store = useSessionStore();
      return useChatSessionState({ isActive: true, selectedProject: project, selectedSession: session, ws: null,
        sendMessage, resetStreamingState, statusCheckSentAtRef, lastSeqRef, sessionStore: store });
    });
    await act(async () => {});
    await act(async () => result.current.loadAllMessages());
    expect(result.current.showLoadAllOverlay).toBe(false);
    expect(result.current.isLoadingAllMessages).toBe(false);
    expect(result.current.allMessagesLoaded).toBe(false);
    expect(result.current.hasMoreMessages).toBe(true);

    const { element } = createContainer(500, 400);
    element.scrollTop = 5;
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = element;
    await act(async () => result.current.handleScroll());
    expect(sessionMessages).toHaveBeenLastCalledWith(SESSION_A, expect.objectContaining({ offset: 1 }), expect.anything());
    expect(result.current.chatMessages.map(message => message.content)).toEqual([early.content, late.content]);
  });

  it('honors the Load all click while an older page is pending', async () => {
    const store = createStore(new Map());
    const slot = { ...store.getSessionSlot(SESSION_A), total: 8, hasMore: true };
    store.fetchFromServer.mockResolvedValueOnce(slot);
    const view = await renderChatSessionState({ session: { id: SESSION_A }, store });
    await act(async () => {});
    const { element } = createContainer(500, 400);
    element.scrollTop = 5;
    (view.result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = element;
    let finishOlder!: (response: { slot: typeof slot; prependedCount: number }) => void;
    const older = new Promise<{ slot: typeof slot; prependedCount: number }>(
      (resolve) => { finishOlder = resolve; },
    );
    store.fetchMore.mockReturnValueOnce(older);
    store.fetchFromServer.mockImplementationOnce(async () => {
      await older;
      return { ...slot, hasMore: false };
    });
    act(() => { void view.result.current.handleScroll(); });
    expect(view.result.current.showLoadAllOverlay).toBe(true);
    act(() => { void view.result.current.loadAllMessages(); });
    expect(view.result.current.isLoadingAllMessages).toBe(true);
    await act(async () => { finishOlder({ slot, prependedCount: 1 }); });
    expect(store.fetchFromServer).toHaveBeenCalledTimes(2);
    expect(view.result.current.loadAllJustFinished).toBe(true);
    expect(view.result.current.hasMoreMessages).toBe(false);
  });

  it('discards a full-history load on tab switch and keeps the next visit in control', async () => {
    const store = createStore(new Map());
    const slot = { ...store.getSessionSlot(SESSION_A), total: 8, hasMore: true };
    store.fetchFromServer.mockResolvedValue(slot);
    store.getSessionSlot.mockReturnValue(slot);
    const session = { id: SESSION_A };
    const view = await renderChatSessionState({ session, store });
    await act(async () => {});
    let finishOld!: (response: typeof slot) => void;
    store.fetchFromServer.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }));
    act(() => { void view.result.current.loadAllMessages(); });
    expect(view.result.current.showLoadAllOverlay).toBe(true);
    expect(view.result.current.isLoadingAllMessages).toBe(true);
    expect(view.result.current.allMessagesLoaded).toBe(false);

    view.rerender({ session, active: false });
    expect(view.result.current.showLoadAllOverlay).toBe(false);
    view.rerender({ session, active: true });
    expect(view.result.current.isLoadingAllMessages).toBe(false);
    expect(view.result.current.hasMoreMessages).toBe(true);

    let finishCurrent!: (response: typeof slot) => void;
    store.fetchFromServer.mockImplementationOnce(() => new Promise(resolve => { finishCurrent = resolve; }));
    act(() => { void view.result.current.loadAllMessages(); });
    await act(async () => { finishOld({ ...slot, total: 99, hasMore: false }); });
    expect(view.result.current.isLoadingAllMessages).toBe(true);
    expect(view.result.current.totalMessages).toBe(8);
    await act(async () => { finishCurrent({ ...slot, hasMore: false }); });
    expect(view.result.current.isLoadingAllMessages).toBe(false);
    expect(view.result.current.loadAllJustFinished).toBe(true);
    expect(view.result.current.hasMoreMessages).toBe(false);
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
    row.dataset.messageKey = getMessageKeys(result.current.chatMessages).get(earlier);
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

  it('leaves the view on the first unread reply when text streams in with the landing', async () => {
    const { startSessionReadTracking: startTracking } = await import('@/shared/utils');
    const unread = { ...buildMessage(1, '2026-01-01T00:00:01.000Z'), responsePhase: 'final_answer' as const };
    const prompt = buildMessage(2, '2026-01-01T00:00:02.000Z');
    const reply = (content: string) => ({ ...streamedRow(content), timestamp: '2026-01-01T00:00:03.000Z' });
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, [unread, prompt, reply('The first')]]]);
    startTracking(SESSION_A, Date.parse('2026-01-01T00:00:00.000Z'));
    const session = { id: SESSION_A } as ProjectSession;
    const { result, rerender } = await renderChatSessionState({ session, store: createStore(messages) });
    await act(async () => {});

    // The divider is 30px above where the bottom edge would put it: inside the
    // 50px band, and still a place the reader was taken to on purpose.
    const container = createContainer(5000, 500);
    const divider = document.createElement('div');
    divider.dataset.unreadDivider = '';
    divider.getBoundingClientRect = () => ({ top: 4482 - container.element.scrollTop } as DOMRect);
    container.element.appendChild(divider);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    // The commit that lands also carries more streamed text.
    messages.set(SESSION_A, [unread, prompt, reply('The first words')]);
    act(() => { rerender({ session }); });
    expect(result.current.unreadIndex).toBe(0);
    assert.equal(container.element.scrollTop, 4470);

    // The browser reports the landing afterwards, and the reply keeps growing.
    await act(async () => {
      container.userScrollTo(4470);
      await result.current.handleScroll();
    });
    messages.set(SESSION_A, [unread, prompt, reply('The first words, and more')]);
    act(() => { rerender({ session }); });
    act(() => { vi.advanceTimersByTime(200); });
    assert.equal(container.element.scrollTop, 4470, 'following must not take the reader off the unread reply');
    assert.equal(result.current.isUserScrolledUp, true);

    // Going back down to the bottom edge resumes the following.
    await act(async () => {
      container.userScrollTo(4500);
      await result.current.handleScroll();
    });
    messages.set(SESSION_A, [unread, prompt, reply('The first words, and more, and more again')]);
    act(() => { rerender({ session }); });
    assert.equal(container.element.scrollTop, container.scrollHeight);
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
  it.each([false, true])('lands on the selected row or its own collapsed group: %s', async (collapsed) => {
    const timestamp = '2026-01-01T00:00:01.000Z';
    const first = buildMessage(5, timestamp);
    const target = collapsed ? {
      ...buildMessage(3, timestamp), kind: 'tool_use' as const, toolName: 'Read', toolId: 'second-read',
      toolInput: '{"file_path":"/src/selected-file.ts"}', content: '',
    } : { ...buildMessage(1, timestamp), content: 'The selected search result' };
    const groupStart = {
      ...target, id: 'group-start', timestamp: '2026-01-01T00:00:00.000Z',
      toolId: 'first-read', toolInput: '{"file_path":"/src/first-file.ts"}',
    };
    const messages = collapsed ? [first, groupStart, target] : [first, target];
    const store = createStore(new Map([[SESSION_A, messages]]));
    const session = {
      id: SESSION_A, __searchTargetSnippet: collapsed ? '/src/selected-file.ts' : target.content,
      __searchTargetTimestamp: timestamp, __searchTargetId: 8,
    };
    const { result } = await renderChatSessionState({ session, store });
    const noop = () => undefined;
    const saveModel = async () => undefined;
    const pane = render(
      <UiPreferencesProvider>
        <ChatMessagesPane {...result.current} selectedProject={project} selectedSession={session}
          sessionMessagesCount={messages.length} provider="claude"
          providerModels={{ claude: '', codex: '', cursor: '', opencode: '', antigravity: '' }} setProvider={noop}
          providerModelActions={{
            create: saveModel, update: saveModel, remove: saveModel, setCustomModelsOnly: saveModel, refresh: saveModel,
          }}
          setProviderModel={noop} providerModelCatalog={{}} providerModelsLoading={false}
          textareaRef={createRef<HTMLTextAreaElement>()} tasksEnabled={false} isTaskMasterInstalled={false}
          onWheel={noop} onTouchMove={noop} setInput={noop} sendMessage={noop}
          onQuoteInReply={noop} onOpenQuoteSource={noop}
          onGrantToolPermission={() => ({ success: true })}
        />
      </UiPreferencesProvider>,
    );
    const [unrelated, destination] = pane.container.querySelectorAll<HTMLElement>(
      '[data-transcript-content] [data-message-timestamp]:not(.chat-message)',
    );
    expect(unrelated.dataset.messageTimestamp).toBe(timestamp);
    expect(destination.dataset.messageTimestamp).toBe(collapsed ? groupStart.timestamp : target.timestamp);
    if (collapsed) expect(destination.querySelector('button[aria-expanded="false"]')).toBeTruthy();
    unrelated.scrollIntoView = vi.fn();
    destination.scrollIntoView = vi.fn();
    await act(async () => {});
    await act(async () => { await vi.advanceTimersByTimeAsync(3500); });

    expect(unrelated.scrollIntoView).not.toHaveBeenCalled();
    expect(destination.scrollIntoView).toHaveBeenCalledOnce();
    expect(destination.scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'instant' });
    expect(destination.classList.contains('search-highlight-flash')).toBe(true);
  });

  it('finishes an unsuccessful history search once even if its request sets the slot back to loading', async () => {
    const store = createStore(new Map());
    const slot = { ...store.getSessionSlot(SESSION_A), fetchedAt: 0, status: 'error' as 'loading' | 'error' };
    store.getSessionSlot.mockReturnValue(slot);
    let finishSearch!: (response: typeof slot) => void;
    store.fetchFromServer.mockImplementationOnce(async () => slot)
      .mockImplementationOnce(() => {
        slot.status = 'loading';
        return new Promise(resolve => { finishSearch = resolve; });
      });
    const session = { id: SESSION_A, __searchTargetSnippet: 'A missing search hit', __searchTargetId: 1 };
    const view = await renderChatSessionState({ session, store });
    await act(async () => {});
    expect(store.fetchFromServer.mock.calls.filter(([,options]) => options?.limit === null)).toHaveLength(1);

    view.rerender({ session: { ...session } });
    await act(async () => {
      slot.status = 'error';
      finishSearch(slot);
    });
    view.rerender({ session: { ...session } });
    await act(async () => {});
    expect(store.fetchFromServer.mock.calls.filter(([,options]) => options?.limit === null)).toHaveLength(1);
  });

  it('returns to normal entry scrolling when the matched search row is gone', async () => {
    const store = createStore(new Map([[SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]]]));
    const slot = store.getSessionSlot(SESSION_A);
    let finishSearch!: (history: typeof slot) => void;
    store.fetchFromServer.mockResolvedValueOnce(slot)
      .mockImplementationOnce(() => new Promise(resolve => { finishSearch = resolve; }));
    const session = { id: SESSION_A, __searchTargetSnippet: 'Deleted match', __searchTargetId: 4 };
    vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => setTimeout(() => run(0), 16));
    const { result } = await renderChatSessionState({ session, store });
    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    await act(async () => {});
    expect(store.fetchFromServer).toHaveBeenCalledWith(SESSION_A, expect.objectContaining({ limit: null }));
    await act(async () => { finishSearch(slot); });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(container.writes).toContain(5000);
  });

  it('requires a complete history read before permitting transcript export', async () => {
    const messages = new Map([[SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]]]);
    const store = createStore(messages);
    const pending = { ...store.getSessionSlot(SESSION_A), hasMore: true, _pendingHistoryEdit: { ready: false } };
    const { result } = await renderChatSessionState({ session: { id: SESSION_A } as ProjectSession, store });
    await act(async () => {});
    store.fetchFromServer.mockResolvedValueOnce(pending);
    await expect(result.current.loadFullTranscript()).rejects.toThrow('Complete transcript is not available');
    expect(await result.current.loadFullTranscript()).toHaveLength(1);
  });

  it('keeps a search target pending while an off-page edit blocks a history read', async () => {
    const timestamp = '2026-01-01T00:00:04.000Z';
    const target = buildMessage(4, timestamp);
    const messages = new Map<string, NormalizedMessage[]>();
    const store = createStore(messages);
    const pending = { ...store.getSessionSlot(SESSION_A), _pendingHistoryEdit: { ready: false } };
    store.getSessionSlot.mockReturnValue(pending);
    const session = { id: SESSION_A, __searchTargetSnippet: target.content,
      __searchTargetTimestamp: timestamp, __searchTargetId: 3 };
    const { result, rerender } = await renderChatSessionState({ session, store });
    await act(async () => {});
    expect(store.fetchFromServer.mock.calls.filter(([, options]) => options?.limit === null)).toHaveLength(0);

    const container = createContainer(5000, 500);
    const row = document.createElement('div');
    row.dataset.messageTimestamp = timestamp;
    const projected = normalizedToChatMessages([target], true);
    row.dataset.messageKey = getMessageKeys(projected).get(projected[0])!;
    row.scrollIntoView = vi.fn();
    container.element.appendChild(row);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    messages.set(SESSION_A, [target]);
    store.getSessionSlot.mockReturnValue({ ...pending, total: 1, offset: 1, _pendingHistoryEdit: undefined } as ReturnType<typeof store.getSessionSlot>);
    rerender({ session });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(store.fetchFromServer.mock.calls.filter(([, options]) => options?.limit === null)).toHaveLength(1);
    expect(row.scrollIntoView).toHaveBeenCalledOnce();
  });

  it('resumes search with the real store after a failed off-page history refresh', async () => {
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { useChatSessionState } = await import('@/modules/chat/hooks/useChatSessionState');
    const timestamp = '2026-01-01T00:00:01.000Z';
    const retained = buildMessage(1, timestamp);
    const page = (messages: NormalizedMessage[], hasMore = false) => ({
      ok: true, json: async () => ({ data: { messages, hasMore, total: hasMore ? 3 : messages.length } }),
    });
    sessionMessages.mockResolvedValueOnce(page([buildMessage(2, '2026-01-01T00:00:02.000Z')], true));
    const sendMessage = vi.fn();
    const resetStreamingState = vi.fn();
    const statusCheckSentAtRef = { current: new Map<string, number>() };
    const lastSeqRef = { current: new Map<string, number>() };
    const initialProps = { session: { id: SESSION_A } as ProjectSession };
    const { result, rerender } = renderHook(({ session }: typeof initialProps) => {
      const store = useSessionStore();
      const chat = useChatSessionState({
        isActive: true, selectedProject: project, selectedSession: session, ws: null,
        sendMessage, resetStreamingState, statusCheckSentAtRef, lastSeqRef, sessionStore: store,
      });
      return { chat, store };
    }, { initialProps });
    const container = createContainer(5000, 500);
    const row = document.createElement('div');
    row.dataset.messageTimestamp = timestamp;
    const projected = normalizedToChatMessages([retained], true);
    row.dataset.messageKey = getMessageKeys(projected).get(projected[0])!;
    row.scrollIntoView = vi.fn();
    container.element.appendChild(row);
    (result.current.chat.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    await act(async () => {});
    act(() => result.current.store.truncateAt(SESSION_A, 'uncached-edit'));
    rerender({ session: { id: SESSION_A, __searchTargetSnippet: retained.content,
      __searchTargetTimestamp: timestamp, __searchTargetId: 6 } });
    expect(sessionMessages).toHaveBeenCalledTimes(1);

    sessionMessages.mockResolvedValueOnce({ ok: false, status: 503 }).mockResolvedValueOnce({ ok: false, status: 503 });
    sessionMessages.mockResolvedValue(page([retained]));
    await act(async () => {
      result.current.store.finishHistoryEdit(SESSION_A);
      await result.current.chat.requestLatestMessages(SESSION_A);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(result.current.store.getSessionSlot(SESSION_A)?._pendingHistoryEdit).toBeUndefined();
    expect(row.scrollIntoView).toHaveBeenCalledOnce();
    expect(sessionMessages.mock.calls.slice(1).every(([, options]) => options.limit === null)).toBe(true);
  });

  it('waits for a failed edit to restore a search hit after Load all', async () => {
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { useChatSessionState } = await import('@/modules/chat/hooks/useChatSessionState');
    const timestamp = '2026-01-01T00:00:05.000Z';
    const original = [
      { ...buildMessage(0, '2026-01-01T00:00:02.000Z'), transcriptAnchorId: 'edit-this' },
      { ...buildMessage(1, timestamp), content: 'Restored answer to the original prompt' },
    ];
    const history = { ok: true, json: async () => ({ data: { messages: original, hasMore: false, total: 2 } }) };
    sessionMessages.mockResolvedValue(history);
    const sendMessage = vi.fn();
    const resetStreamingState = vi.fn();
    const statusCheckSentAtRef = { current: new Map<string, number>() };
    const lastSeqRef = { current: new Map<string, number>() };
    const { result, rerender } = renderHook(({ session }: { session: ProjectSession }) => {
      const store = useSessionStore();
      const chat = useChatSessionState({ isActive: true, selectedProject: project, selectedSession: session, ws: null,
        sendMessage, resetStreamingState, statusCheckSentAtRef, lastSeqRef, sessionStore: store });
      return { chat, store };
    }, { initialProps: { session: { id: SESSION_A } as ProjectSession } });
    const container = createContainer(5000, 500);
    const [first, target] = normalizedToChatMessages(original, true);
    const row = document.createElement('div');
    row.dataset.messageKey = getMessageKeys([first, target]).get(target)!;
    row.scrollIntoView = vi.fn();
    container.element.appendChild(row);
    (result.current.chat.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    await act(async () => {});
    await act(async () => { await result.current.chat.loadAllMessages(); });
    expect(result.current.chat.allMessagesLoaded).toBe(true);

    act(() => result.current.store.truncateAt(SESSION_A, 'edit-this'));
    rerender({ session: { id: SESSION_A, __searchTargetSnippet: original[1].content, __searchTargetId: 9 } });
    let restore!: (value: typeof history) => void;
    sessionMessages.mockImplementationOnce(() => new Promise(resolve => { restore = resolve; }));
    await act(async () => { result.current.store.finishHistoryEdit(SESSION_A); });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(row.scrollIntoView).not.toHaveBeenCalled();
    await act(async () => { restore(history); });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(row.scrollIntoView).toHaveBeenCalledOnce();
  });

  it('records the visible response after search and keeps a metadata refresh from repeating the jump', async () => {
    const timestamp = '2026-01-01T00:00:01.000Z';
    const answer = { ...buildMessage(1, timestamp), responsePhase: 'final_answer' } as const;
    const store = createStore(new Map([[SESSION_A, [answer]]]));
    const session = { id: SESSION_A, __searchTargetSnippet: answer.content, __searchTargetTimestamp: timestamp,
      __searchTargetId: 1 };
    startSessionReadTracking(SESSION_A, Date.parse(timestamp) - 1000);
    vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => setTimeout(() => run(0), 16));
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    try {
      const { result, rerender, unmount } = await renderChatSessionState({ session, store });
      const container = createContainer(5000, 500);
      const row = document.createElement('div');
      row.dataset.messageTimestamp = timestamp;
      const projected = normalizedToChatMessages([answer], true);
      row.dataset.messageKey = getMessageKeys(projected).get(projected[0])!;
      const end = document.createElement('span');
      end.dataset.responseEnd = '0';
      row.appendChild(end);
      container.element.appendChild(row);
      (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
      let landed = false;
      row.scrollIntoView = vi.fn(() => { landed = true; });
      container.element.getBoundingClientRect = () => new DOMRect(0, 0, 500, 300);
      row.getBoundingClientRect = () => new DOMRect(0, landed ? 100 : 580, 500, 40);
      end.getBoundingClientRect = () => new DOMRect(0, landed ? 120 : 600, 500, 1);

      // Finish the initial page request and let React start search before
      // advancing the timer that waits for its target row.
      await act(async () => {});
      expect(store.fetchFromServer).toHaveBeenCalledWith(SESSION_A, expect.objectContaining({ limit: null }));
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      act(() => { vi.advanceTimersByTime(32); });
      expect(row.scrollIntoView).toHaveBeenCalledOnce();
      expect(result.current.unreadIndex).toBe(-1);
      expect(getSessionReadPosition(SESSION_A)?.throughTime).toBe(Date.parse(timestamp));

      await act(async () => {
        rerender({ session: { ...session, summary: 'Refreshed metadata' } });
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(row.scrollIntoView).toHaveBeenCalledOnce();

      rerender({ session: { ...session, __searchTargetId: 2 } });
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(row.scrollIntoView).toHaveBeenCalledTimes(2);
      unmount();
    } finally {
      focus.mockRestore();
    }
  });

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
    // Keep a matching row in the DOM after switching sessions to verify the
    // old jump is canceled even when its target remains addressable.
    const sessionBRow = document.createElement('div');
    const projected = normalizedToChatMessages(messages.get(SESSION_A)!, true);
    sessionBRow.dataset.messageKey = getMessageKeys(projected).get(projected[0])!;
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
      container.element.appendChild(sessionBRow);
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

it.each([
  'retained', 'removed', 'partial history', 'another tab',
  'projects a settled divider through a cached edit',
  'keeps an edit-time divider after successful reconciliation',
  'restores the original divider after a failed rewind',
] as const)(
  'shows and advances the unread divider when an edited run is waiting for an answer (%s receipt)',
  async (receipt) => {
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { useChatSessionState } = await import('@/modules/chat/hooks/useChatSessionState');
    const row = (index: number) => buildMessage(index, `2026-01-01T00:00:0${index}.000Z`);
    const retained = { ...row(1), responsePhase: 'final_answer' as const, responseId: 'retained' };
    const oldPrompt = { ...row(2), transcriptAnchorId: 'edit-target' };
    const reply = { ...row(5), responsePhase: 'final_answer' as const, responseId: 'edited-reply' };
    const question = { ...row(6), role: 'assistant' as const, kind: 'tool_use' as const,
      toolName: 'AskUserQuestion', toolId: 'edited-question', toolInput: { questions: [{ question: 'Which file?' }] } };
    const removed = { ...row(3), responsePhase: 'final_answer' as const, responseId: 'removed' };
    const settled = receipt === 'projects a settled divider through a cached edit'
      || receipt === 'restores the original divider after a failed rewind';
    const reconciles = receipt === 'keeps an edit-time divider after successful reconciliation';
    const restores = receipt === 'restores the original divider after a failed rewind';
    const partial = receipt === 'partial history' || settled || reconciles;
    const oldUnread = { ...removed, id: 'm-old-unread', responseId: 'old-unread', content: 'Old unread reply' };
    const history = partial ? [oldPrompt, removed, ...(settled ? [oldUnread] : [])] : [row(0), retained, oldPrompt, removed];
    sessionMessages.mockResolvedValue({
      ok: true, json: async () => ({ data: { messages: history, total: 4, hasMore: partial } }),
    });
    markResponsesRead(SESSION_A, normalizedToChatMessages(history, true), receipt === 'retained' || partial ? 1 : history.length - 1);
    const session = { id: SESSION_A };
    const sendMessage = vi.fn();
    const resetStreamingState = vi.fn();
    const statusCheckSentAtRef = { current: new Map<string, number>() };
    const lastSeqRef = { current: new Map<string, number>() };
    const waiting = new Map([[SESSION_A, { statusText: null, canInterrupt: true, startedAt: Date.now() }]]);
    const { result, rerender } = renderHook(({ active, processing }) => {
      const store = useSessionStore();
      const chat = useChatSessionState({
        isActive: active, selectedProject: project, selectedSession: session, ws: null,
        processingSessions: processing ? waiting : undefined,
        sendMessage, resetStreamingState, statusCheckSentAtRef, lastSeqRef, sessionStore: store,
      });
      return { chat, store };
    }, { initialProps: { active: true, processing: false } });
    await act(async () => {});
    const container = createContainer(600, 300).element;
    const divider = document.createElement('div');
    divider.dataset.unreadDivider = '';
    const end = document.createElement('div');
    end.dataset.responseEnd = partial ? '1' : '3';
    container.append(divider, end);
    const bounds = { top: 0, bottom: 300, width: 500, height: 300 } as DOMRect;
    container.getBoundingClientRect = () => bounds;
    end.getBoundingClientRect = () => ({ ...bounds, top: 100, bottom: 101, height: 1 });
    (result.current.chat.scrollContainerRef as { current: HTMLDivElement | null }).current = container;
    if (settled) {
      rerender({ active: true, processing: true });
      expect(result.current.chat.chatMessages[result.current.chat.unreadIndex]?.responseId).toBe('old-unread');
    } else {
      rerender({ active: false, processing: true });
    }
    act(() => {
      result.current.store.truncateAt(SESSION_A, 'edit-target', { provider: 'claude', throughId: retained.id });
      if (receipt !== 'retained') expect(getSessionReadPosition(SESSION_A)?.responseId).toBe('removed');
      if (receipt === 'another tab') {
        localStorage.setItem('cloudcli:session-read:v1:' + SESSION_A, JSON.stringify({
          throughTime: Date.parse(row(4).timestamp), responseId: 'unseen-response',
        }));
      }
      result.current.store.appendRealtime(SESSION_A, { ...row(4), transcriptAnchorId: 'replacement-prompt' });
      result.current.store.appendRealtime(SESSION_A, reply);
      result.current.store.appendRealtime(SESSION_A, question);
    });
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => window.setTimeout(() => cb(0), 16));
    vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id));
    try {
      rerender({ active: true, processing: true });
      await act(async () => {});
      expect(result.current.chat.chatMessages[result.current.chat.unreadIndex]?.responseId).toBe('edited-reply');
      expect(result.current.store.getSessionSlot(SESSION_A)?._pendingHistoryEdit?.ready).toBe(false);
      if (!restores) act(() => { window.dispatchEvent(new Event('focus')); });
      await act(async () => { await vi.advanceTimersByTimeAsync(32); });
      expect(getSessionReadPosition(SESSION_A)?.responseId).toBe(
        restores ? 'removed' : receipt === 'another tab' ? 'unseen-response' : 'edited-reply',
      );
      if (settled || reconciles) {
        const persisted = restores ? [row(0), retained, ...history] : [
          row(0), retained, { ...row(4), transcriptAnchorId: 'replacement-prompt' }, reply, question,
        ];
        sessionMessages.mockResolvedValue({
          ok: true, json: async () => ({ data: { messages: persisted, total: persisted.length, hasMore: false } }),
        });
        await act(async () => {
          result.current.store.finishHistoryEdit(SESSION_A);
          await result.current.chat.requestLatestMessages(SESSION_A);
        });
        expect(result.current.store.getSessionSlot(SESSION_A)?._pendingHistoryEdit).toBeUndefined();
        expect(result.current.chat.chatMessages[result.current.chat.unreadIndex]?.responseId)
          .toBe(restores ? 'old-unread' : 'edited-reply');
        return;
      }
      if (receipt === 'another tab') return;
      rerender({ active: false, processing: true });
      rerender({ active: true, processing: true });
      await act(async () => {});
      expect(result.current.chat.chatMessages[result.current.chat.unreadIndex]?.responseId).toBe('edited-question');
      expect(sessionMessages).toHaveBeenCalledTimes(1);
    } finally {
      focus.mockRestore();
    }
  },
);

describe('older-history restore', () => {
  // Issue #1574: the position to restore was captured when the request went
  // out, so the prepend undid whatever the reader scrolled while it loaded.
  it.each([
    { method: 'older page', loadAll: false },
    { method: 'Load all', loadAll: true },
  ])('keeps the scrolling the reader did while the older page was loading ($method)', async ({ loadAll }) => {
    const olderPage = Array.from({ length: 20 }, (_, index) => (
      buildMessage(index, new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString())
    ));
    const latestPage = Array.from({ length: 20 }, (_, index) => (
      buildMessage(20 + index, new Date(Date.UTC(2026, 0, 1, 0, 1, index)).toISOString())
    ));
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, latestPage]]);
    const store = createStore(messages);
    const partialSlot = {
      ...store.getSessionSlot(SESSION_A), total: 40, hasMore: true, offset: 20,
    };
    store.getSessionSlot.mockReturnValue(partialSlot);

    // Delay the response until after the reader has scrolled.
    let deliverHistory: () => void = () => { throw new Error('History was never requested'); };
    const waitForHistory = () => new Promise<typeof partialSlot>((resolve) => {
      deliverHistory = () => {
        const merged = [...olderPage, ...latestPage];
        messages.set(SESSION_A, merged);
        resolve({ ...partialSlot, merged, hasMore: false, offset: 40 });
      };
    });
    store.fetchFromServer.mockImplementation(async (_sessionId, options) => (
      options?.limit === null ? waitForHistory() : partialSlot
    ));
    store.fetchMore.mockImplementation(async () => ({
      slot: await waitForHistory(), prependedCount: 20,
    }));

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

    pane.scrollTop = 90;
    await act(async () => {
      if (loadAll) {
        void result.current.loadAllMessages();
      } else {
        void result.current.handleScroll();
      }
      await vi.advanceTimersByTimeAsync(0);
    });

    // Momentum carries the transcript another 60px while history loads.
    pane.scrollTop = 30;
    const offsetBeforePage = row.getBoundingClientRect().top;

    await act(async () => {
      deliverHistory();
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
