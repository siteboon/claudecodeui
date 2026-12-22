import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { NormalizedMessage, Project, ProjectSession, SideQuestion } from '@/shared/types';

/**
 * Clicking a quote scrolls to the reply it was taken from. The reply is looked
 * for on the page of history already loaded first, and the rest is fetched
 * only when it is not there — so what counts as "there" decides whether the
 * user lands on the reply they quoted or on one that merely resembles it.
 * These drive the whole jump, from the click to the row that is scrolled to.
 */

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionTokenUsage: () => Promise.resolve({ ok: false, json: async () => ({}) }),
    },
  },
}));

const SESSION = 'session-a';
const QUOTE = 'You can read the installation guide before running the setup script on the server.';

const project: Project = {
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'Repo',
  isStarred: false,
};

const at = (minute: number): string => `2026-01-01T10:${String(minute).padStart(2, '0')}:00.000Z`;

const turn = (role: 'user' | 'assistant', content: string, minute: number): NormalizedMessage => ({
  id: `m-${minute}`,
  kind: 'text',
  role,
  provider: 'claude',
  sessionId: SESSION,
  content,
  timestamp: at(minute),
} as NormalizedMessage);

const sideQuestion = (answer: string, minute: number): SideQuestion => ({
  id: `side-${minute}`,
  sessionId: SESSION,
  question: 'a question asked on the side',
  answer,
  status: 'done',
  error: null,
  model: null,
  createdAt: at(minute),
  finishedAt: at(minute),
});

/**
 * A store that has `loadedPage` until the whole transcript is asked for, the
 * way a long session opens on its last page and keeps the rest on the server.
 */
function createStore(loadedPage: NormalizedMessage[], wholeTranscript: NormalizedMessage[]) {
  let messages = loadedPage;
  const hasOlderPages = () => messages.length < wholeTranscript.length;
  const slot = () => ({
    fetchedAt: 1,
    status: 'idle' as const,
    total: wholeTranscript.length,
    hasMore: hasOlderPages(),
    offset: messages.length,
  });

  return {
    fetchFromServer: vi.fn(async (_sessionId: string, options: { limit: number | null }) => {
      if (options.limit === null) {
        messages = wholeTranscript;
      }
      return slot();
    }),
    fetchMore: vi.fn(async () => ({ slot: slot(), prependedCount: 0 })),
    appendRealtime: vi.fn(),
    refreshLatestFromServer: vi.fn(async () => ({ slot: slot(), applied: true, changed: false, deferred: false })),
    setActiveSession: vi.fn(),
    isStale: vi.fn(() => false),
    updateStreaming: vi.fn(),
    finalizeStreaming: vi.fn(),
    getMessages: vi.fn(() => messages),
    getSessionSlot: vi.fn(() => slot()),
  };
}

/**
 * Opens the session, clicks a quote sent at `quotedAtMinute`, and reports
 * which row was scrolled to (by the minute of its timestamp) and whether the
 * whole transcript had to be fetched for it.
 */
async function jumpToQuoteSource(options: {
  loadedPage: NormalizedMessage[];
  wholeTranscript?: NormalizedMessage[];
  sideQuestions?: SideQuestion[];
  quotedAtMinute: number;
  crossSession?: boolean;
  sidebarTarget?: string;
}) {
  const wholeTranscript = options.wholeTranscript ?? options.loadedPage;
  const store = createStore(options.loadedPage, wholeTranscript);

  const { sideQuestionStore } = await import('@/modules/chat/hooks/useSideQuestions');
  sideQuestionStore.replaceForSession(SESSION, options.sideQuestions ?? []);
  const { useChatSessionState } = await import('@/modules/chat/hooks/useChatSessionState');
  const { normalizedToChatMessages } = await import('@/modules/chat/hooks/useChatMessages');
  const { getMessageKeys } = await import('@/modules/chat/utils/messageKeys');
  const { mergeSideQuestions } = await import('@/modules/chat/utils/sideQuestions');
  if (options.crossSession) {
    const { setPendingQuoteJump } = await import('@/modules/chat/utils/quoteReply');
    setPendingQuoteJump(SESSION, { quote: QUOTE, quotedAt: at(options.quotedAtMinute) });
  }

  const session = {
    id: SESSION,
    __searchTargetId: options.sidebarTarget ? 1 : undefined,
    __searchTargetSnippet: options.sidebarTarget,
  } as ProjectSession;
  const { result, rerender } = renderHook(({ isActive }) => useChatSessionState({
    isActive,
    selectedProject: project,
    selectedSession: session,
    ws: null,
    sendMessage: vi.fn(),
    resetStreamingState: vi.fn(),
    statusCheckSentAtRef: { current: new Map() },
    lastSeqRef: { current: new Map() },
    sessionStore: store as never,
  }), { initialProps: { isActive: true } });

  // Model the DOM contract used by the transcript, including side-question keys.
  const container = document.createElement('div');
  const messages = mergeSideQuestions(normalizedToChatMessages(wholeTranscript), options.sideQuestions ?? []);
  const keys = getMessageKeys(messages);
  for (const message of messages) {
    const row = document.createElement('div');
    row.dataset.messageTimestamp = String(message.timestamp);
    row.dataset.messageKey = keys.get(message);
    container.appendChild(row);
  }
  (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container;

  const scrolledTo: Array<string | null> = [];
  Element.prototype.scrollIntoView = function scrollIntoView(this: Element) {
    scrolledTo.push(this.getAttribute('data-message-timestamp'));
  };

  // The session's first page arrives.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300);
  });

  if (options.sidebarTarget) {
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  }
  if (!options.crossSession) {
    act(() => {
      result.current.revealQuoteSource(QUOTE, at(options.quotedAtMinute));
    });
  }
  // Long enough for the fetch, the render and every retry of the scroll.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(4000);
  });

  if (options.sidebarTarget) {
    rerender({ isActive: false });
    rerender({ isActive: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  }

  return {
    scrolledTo,
    fetchedWholeTranscript: store.fetchFromServer.mock.calls.some(([, fetchOptions]) => fetchOptions.limit === null),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  localStorage.clear();
});

afterEach(() => {
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.resetModules();
});

test('a quote whose reply is on the loaded page scrolls to it without fetching the rest', async () => {
  const older = turn('assistant', 'An unrelated reply from long before.', 0);
  const source = turn('assistant', `Sure. ${QUOTE}`, 4);
  const quoting = turn('user', `> ${QUOTE}\n\nis that still true?`, 5);

  const jump = await jumpToQuoteSource({
    loadedPage: [source, quoting],
    wholeTranscript: [older, source, quoting],
    quotedAtMinute: 5,
  });

  assert.deepEqual(jump.scrolledTo, [at(4)]);
  assert.equal(jump.fetchedWholeTranscript, false);
});

test('a reply that only shares part of a quote does not stand in for the real one further back', async () => {
  const source = turn('assistant', `Sure. ${QUOTE}`, 0);
  // Enough of the quote to pass for its source when nothing better is known.
  const lookalike = turn('assistant', 'You can read the installation guide', 4);
  const quoting = turn('user', `> ${QUOTE}\n\nis that still true?`, 5);

  const jump = await jumpToQuoteSource({
    loadedPage: [lookalike, quoting],
    wholeTranscript: [source, lookalike, quoting],
    quotedAtMinute: 5,
  });

  assert.equal(jump.fetchedWholeTranscript, true, 'the older pages are looked through first');
  assert.deepEqual(jump.scrolledTo, [at(0)]);
});

test("a side question's answer that says the whole quote wins over a reply that shares part of it", async () => {
  const lookalike = turn('assistant', 'You can read the installation guide', 4);
  const quoting = turn('user', `> ${QUOTE}\n\nis that still true?`, 5);

  const jump = await jumpToQuoteSource({
    loadedPage: [turn('assistant', 'Where the session starts.', 0), lookalike, quoting],
    sideQuestions: [sideQuestion(QUOTE, 2)],
    quotedAtMinute: 5,
  });

  assert.deepEqual(jump.scrolledTo, [at(2)]);
});

test("a quote from a side question older than the loaded page is found once the rest is loaded", async () => {
  // Asked before anything on the loaded page, so the transcript leaves it out
  // until the older pages are in — which this jump is what brings in.
  const recent = turn('assistant', 'A recent reply about something else.', 10);
  const quoting = turn('user', `> ${QUOTE}\n\nis that still true?`, 11);

  const jump = await jumpToQuoteSource({
    loadedPage: [recent, quoting],
    wholeTranscript: [turn('assistant', 'Where the session starts.', 0), recent, quoting],
    sideQuestions: [sideQuestion(QUOTE, 2)],
    quotedAtMinute: 11,
  });

  assert.equal(jump.fetchedWholeTranscript, true);
  assert.deepEqual(jump.scrolledTo, [at(2)]);
});

test('opening another session from a quote jumps to the source in that session', async () => {
  const source = turn('assistant', QUOTE, 0);
  const recent = turn('assistant', 'An unrelated reply.', 4);

  const jump = await jumpToQuoteSource({
    loadedPage: [recent],
    wholeTranscript: [source, recent],
    quotedAtMinute: 5,
    crossSession: true,
  });

  assert.equal(jump.fetchedWholeTranscript, true);
  assert.deepEqual(jump.scrolledTo, [at(0)]);
});

test('returning to the chat after a quote jump does not replay a settled sidebar search', async () => {
  const source = turn('assistant', QUOTE, 0);
  const sidebarHit = turn('assistant', 'A specific result selected in the sidebar.', 4);
  const quoting = turn('user', `> ${QUOTE}\n\nis that still true?`, 5);

  const jump = await jumpToQuoteSource({
    loadedPage: [source, sidebarHit, quoting],
    sidebarTarget: sidebarHit.content,
    quotedAtMinute: 5,
  });

  assert.deepEqual(jump.scrolledTo, [at(4), at(0)]);
});
