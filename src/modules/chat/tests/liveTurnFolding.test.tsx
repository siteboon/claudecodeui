import assert from 'node:assert/strict';

import { createRef } from 'react';
import { render, waitFor } from '@testing-library/react';
import { test, vi } from 'vitest';

import { useUnfoldedStart } from '@/modules/chat/hooks/useUnfoldedStart';
import ChatMessagesPane from '@/modules/chat/transcript/ChatMessagesPane';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import { noteServerTime, resetServerClock } from '@/shared/serverClock';
import type { ChatMessage } from '@/shared/types';

/**
 * The run in progress renders as it streams; activity folds once the run is
 * over, or, for a reader who has scrolled up, once they are back at the
 * bottom. A message steered into the run must not fold the part before it.
 */

let clock = 0;
const at = () => new Date(Date.UTC(2026, 0, 1, 0, 0, clock++)).toISOString();
const user = (content: string): ChatMessage => ({ type: 'user', content, timestamp: at() });
const steer = (content: string): ChatMessage => ({ ...user(content), isSteered: true });
const text = (content: string): ChatMessage => ({ type: 'assistant', content, timestamp: at() });
const tool = (toolName: string): ChatMessage => ({
  type: 'tool', content: '', timestamp: at(), isToolUse: true, toolName, toolInput: JSON.stringify({ command: 'true' }),
});

const noop = () => undefined;
const stable = {
  scrollContainerRef: createRef<HTMLDivElement>(),
  textareaRef: createRef<HTMLTextAreaElement>(),
  selectedProject: { projectId: 'project-1', name: 'repo', path: '/repo' },
  providerModels: {},
  providerModelCatalog: {},
  providerModelActions: {},
  createDiff: () => [],
  onGrantToolPermission: () => ({ success: true }),
};

type TranscriptProps = {
  chatMessages: ChatMessage[];
  /** When the run in progress began; undefined when the session is idle. */
  runStartedAt?: number;
  /** Whether that time was read off the browser's clock. */
  isStartEstimated?: boolean;
  isUserScrolledUp?: boolean;
  sessionId?: string;
  visibleMessageCount?: number;
  onActivityToggled?: (isOpen: boolean) => void;
};

/* eslint-disable @typescript-eslint/no-explicit-any */
/** The pane fed by the hook that tells it what stays unfolded, as the chat interface does. */
function Transcript({ chatMessages, runStartedAt, isStartEstimated, isUserScrolledUp = false, sessionId = 'session-1', visibleMessageCount = 1000, onActivityToggled = noop }: TranscriptProps) {
  const isProcessing = runStartedAt !== undefined;
  const activity = isProcessing ? { statusText: null, canInterrupt: true, startedAt: runStartedAt, isStartEstimated } : null;
  const unfoldedStart = useUnfoldedStart({ chatMessages, sessionId, activity, isUserScrolledUp });
  return (
    <ChatMessagesPane
      {...({
        ...stable,
        unfoldedStart,
        selectedSession: { id: sessionId },
        onWheel: noop,
        onTouchMove: noop,
        isLoadingSessionMessages: false,
        isProcessing,
        chatMessages,
        currentSessionId: sessionId,
        provider: 'claude',
        setProvider: noop,
        setProviderModel: noop,
        providerModelsLoading: false,
        tasksEnabled: false,
        isTaskMasterInstalled: false,
        onShowAllTasks: null,
        setInput: noop,
        isLoadingMoreMessages: false,
        hasMoreMessages: false,
        totalMessages: chatMessages.length,
        sessionMessagesCount: chatMessages.length,
        visibleMessageCount,
        visibleMessages: chatMessages.slice(-visibleMessageCount),
        loadEarlierMessages: noop,
        revealMessage: noop,
        onActivityToggled,
        sendMessage: noop,
        loadAllMessages: noop,
        allMessagesLoaded: true,
        isLoadingAllMessages: false,
        loadAllJustFinished: false,
        showLoadAllOverlay: false,
        showRawParameters: false,
        showThinking: true,
      } as any)}
    />
  );
}
/* eslint-enable @typescript-eslint/no-explicit-any */

const transcript = (props: TranscriptProps) => <UiPreferencesProvider><Transcript {...props} /></UiPreferencesProvider>;
const pane = (chatMessages: ChatMessage[], isProcessing: boolean, visibleMessageCount?: number, onActivityToggled?: (isOpen: boolean) => void) =>
  transcript({ chatMessages, runStartedAt: isProcessing ? 0 : undefined, visibleMessageCount, onActivityToggled });

const foldedGroups = (container: HTMLElement) => container.querySelectorAll('details.chat-message').length;

test('a steered prompt does not fold the run in progress; the run folds when it ends', { timeout: 30_000 }, () => {
  const finishedTurn = [user('Fix the bug.'), text('Looking.'), tool('Read'), tool('Edit'), text('Fixed.')];
  const inProgress = [...finishedTurn, user('Now add a test.'), text('Adding it.'), tool('Read'), tool('Bash')];

  const view = render(pane(inProgress, true));
  // Only the finished turn is folded; the running one shows its steps.
  assert.equal(foldedGroups(view.container), 1);

  const steered = [...inProgress, steer('Also cover the empty case.'), tool('Edit'), tool('Bash')];
  view.rerender(pane(steered, true));
  assert.equal(foldedGroups(view.container), 1);

  // Done: each part of the finished run folds behind its latest reply.
  view.rerender(pane([...steered, text('Added both tests.')], false));
  assert.equal(foldedGroups(view.container), 3);
});

test('a run longer than the visible window stays unfolded when its prompt leaves the window', { timeout: 30_000 }, () => {
  const steps = (count: number) => Array.from({ length: count }, (_, index) => tool(index % 2 ? 'Read' : 'Bash'));
  const finishedTurn = [user('Fix the bug.'), text('Looking.'), tool('Read'), tool('Edit'), text('Fixed.')];
  const inProgress = [...finishedTurn, user('Now add a test.'), ...steps(6)];
  const view = render(pane(inProgress, true, 10));
  assert.equal(foldedGroups(view.container), 1);

  // The message steered in is also what pushes the prompt out of the window.
  const steered = [...inProgress, ...steps(3), steer('Also cover the empty case.')];
  view.rerender(pane(steered, true, 10));
  assert.equal(foldedGroups(view.container), 0);

  const longer = [...steered, ...steps(4)];
  view.rerender(pane(longer, true, 10));
  assert.equal(foldedGroups(view.container), 0);

  // Showing earlier rows mid-run folds the finished turn only.
  view.rerender(pane(longer, true, 1000));
  assert.equal(foldedGroups(view.container), 1);

  view.rerender(pane([...longer, text('Added both tests.')], false, 10));
  assert.equal(foldedGroups(view.container), 2);
});

test('opening and closing a folded group is reported once its rows are in place', { timeout: 30_000 }, async () => {
  const finishedTurn = [user('Fix the bug.'), text('Looking.'), tool('Read'), tool('Edit'), text('Fixed.')];
  const rowsShown: boolean[] = [];
  const onActivityToggled = vi.fn(() => { rowsShown.push(document.body.textContent?.includes('Looking.') ?? false); });
  const view = render(pane(finishedTurn, false, 1000, onActivityToggled));
  const group = view.container.querySelector<HTMLDetailsElement>('details.chat-message');
  assert.ok(group);
  assert.equal(onActivityToggled.mock.calls.length, 0);

  group.open = true;
  await waitFor(() => assert.deepEqual(onActivityToggled.mock.calls, [[true]]));
  group.open = false;
  await waitFor(() => assert.deepEqual(onActivityToggled.mock.calls, [[true], [false]]));
  assert.deepEqual(rowsShown, [true, false]);
});

const timeOf = (message: ChatMessage) => new Date(message.timestamp).getTime();

test('a queued message sent when a run ends does not unfold the run before it', { timeout: 30_000 }, () => {
  const first = [user('Fix the bug.'), text('Looking.'), tool('Read'), tool('Edit')];
  const view = render(transcript({ chatMessages: first, runStartedAt: timeOf(first[0]) }));
  assert.equal(foldedGroups(view.container), 0);
  const finished = [...first, text('Fixed.')];
  view.rerender(transcript({ chatMessages: finished }));
  assert.equal(foldedGroups(view.container), 1);

  // The server sent the queued message; its prompt is not in this transcript yet.
  const next = [tool('Read'), tool('Bash')];
  const queuedRun = timeOf(next[0]);
  view.rerender(transcript({ chatMessages: finished, runStartedAt: queuedRun }));
  assert.equal(foldedGroups(view.container), 1);
  view.rerender(transcript({ chatMessages: [...finished, ...next], runStartedAt: queuedRun }));
  assert.equal(foldedGroups(view.container), 1);
  // It ends, and the saved transcript that replaces the stream has the prompt.
  const sent = { ...user('Run the tests.'), timestamp: next[0].timestamp };
  view.rerender(transcript({ chatMessages: [...finished, sent, ...next, text('Tested.')] }));
  assert.equal(foldedGroups(view.container), 2);
});

test('a browser clock that runs ahead moves no run', { timeout: 30_000 }, () => {
  const AHEAD_MS = 60_000;
  const finished = [user('Fix the bug.'), text('Looking.'), tool('Read'), tool('Edit'), text('Fixed.')];
  const run = [user('Now add a test.'), text('Adding it.'), tool('Read'), tool('Bash')];
  const startedAt = timeOf(run[0]);
  noteServerTime(startedAt, startedAt + AHEAD_MS);
  try {
    // Just sent: the browser's reading is a minute late, and none of the run's steps is before it.
    const view = render(transcript({ chatMessages: [...finished, ...run], runStartedAt: startedAt + AHEAD_MS, isStartEstimated: true }));
    assert.equal(foldedGroups(view.container), 1);
    // The server's own time needs no correction: a queued run leaves the turn before it folded.
    view.rerender(transcript({ chatMessages: finished, runStartedAt: startedAt }));
    assert.equal(foldedGroups(view.container), 1);
  } finally {
    resetServerClock();
  }
});

test('a run that ends while the reader is scrolled up folds once they are back at the bottom', { timeout: 30_000 }, () => {
  const finishedTurn = [user('Fix the bug.'), text('Looking.'), tool('Read'), tool('Edit'), text('Fixed.')];
  const run = [user('Now add a test.'), text('Adding it.'), tool('Read'), tool('Bash')];
  const inProgress = [...finishedTurn, ...run];
  const runStartedAt = timeOf(run[0]);
  const view = render(transcript({ chatMessages: inProgress, runStartedAt }));
  view.rerender(transcript({ chatMessages: inProgress, runStartedAt, isUserScrolledUp: true }));
  assert.equal(foldedGroups(view.container), 1);

  const ended = [...inProgress, text('Added the test.')];
  view.rerender(transcript({ chatMessages: ended, isUserScrolledUp: true }));
  assert.equal(foldedGroups(view.container), 1);
  // The saved copies replace the streamed rows; a prompt's is stamped a little later than its echo.
  const saved = ended.map((message) => ({
    ...message, timestamp: new Date(timeOf(message) + (message.type === 'user' ? 200 : 0)).toISOString(),
  }));
  view.rerender(transcript({ chatMessages: saved, isUserScrolledUp: true }));
  assert.equal(foldedGroups(view.container), 1);
  // Nor does the next run take the rows away.
  const next = [...saved, user('Thanks, now the docs.'), tool('Read'), tool('Edit')];
  view.rerender(transcript({ chatMessages: next, runStartedAt: timeOf(next[9]), isUserScrolledUp: true }));
  assert.equal(foldedGroups(view.container), 1);

  view.rerender(transcript({ chatMessages: next, runStartedAt: timeOf(next[9]) }));
  assert.equal(foldedGroups(view.container), 2);
});

test('history loaded by a reader who is scrolled up folds above the run they are reading', { timeout: 30_000 }, () => {
  const earlier = [user('Fix the bug.'), text('Looking.'), tool('Read'), tool('Edit'), text('Fixed.'), user('Now add a test.')];
  const page = [text('Adding it.'), tool('Read'), tool('Bash')];
  const runStartedAt = timeOf(earlier[5]);
  const view = render(transcript({ chatMessages: page, runStartedAt, isUserScrolledUp: true }));
  view.rerender(transcript({ chatMessages: [...earlier, ...page], runStartedAt, isUserScrolledUp: true }));
  assert.equal(foldedGroups(view.container), 1);
  view.rerender(transcript({ chatMessages: [...earlier, ...page, text('Added the test.')], isUserScrolledUp: true }));
  assert.equal(foldedGroups(view.container), 1);
});

test('scrolling up holds nothing open in a finished transcript or in another session', { timeout: 30_000 }, () => {
  const finishedTurn = [user('Fix the bug.'), text('Looking.'), tool('Read'), tool('Edit'), text('Fixed.')];
  const view = render(transcript({ chatMessages: finishedTurn, isUserScrolledUp: true }));
  assert.equal(foldedGroups(view.container), 1);

  const run = [...finishedTurn, user('Now add a test.'), tool('Read'), tool('Bash')];
  view.rerender(transcript({ chatMessages: run, runStartedAt: timeOf(run[5]), isUserScrolledUp: true }));
  assert.equal(foldedGroups(view.container), 1);
  const other = [user('Hi.'), tool('Read'), tool('Bash'), text('Hello.')];
  view.rerender(transcript({ chatMessages: other, sessionId: 'session-2', isUserScrolledUp: true }));
  assert.equal(foldedGroups(view.container), 1);
});

test('an opened group stays open when older history adds steps to it', { timeout: 30_000 }, async () => {
  const page = [tool('Read'), tool('Edit'), tool('Bash'), text('Fixed.')];
  const earlier = [
    { ...user('Fix the bug.'), timestamp: '2025-12-31T23:59:00.000Z' },
    { ...text('Looking.'), timestamp: '2025-12-31T23:59:01.000Z' },
  ];
  const view = render(pane(page, false));
  const group = () => view.container.querySelector<HTMLDetailsElement>('details.chat-message');
  const opened = group();
  assert.ok(opened);
  opened.open = true;
  await waitFor(() => assert.equal(opened.querySelectorAll('[data-activity-anchor]').length, 0));

  view.rerender(pane([...earlier, ...page], false));
  assert.ok(group() === opened, 'the group must not be mounted anew');
  assert.equal(opened.open, true);
  assert.ok(opened.textContent?.includes('Looking.'));
});
