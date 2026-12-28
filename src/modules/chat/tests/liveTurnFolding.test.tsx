import assert from 'node:assert/strict';

import { createRef } from 'react';
import { render, waitFor } from '@testing-library/react';
import { test, vi } from 'vitest';

import { useLiveTurnStart } from '@/modules/chat/hooks/useLiveTurnStart';
import ChatMessagesPane from '@/modules/chat/transcript/ChatMessagesPane';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { ChatMessage, SessionActivityMap } from '@/shared/types';

/**
 * The run in progress renders as it streams; activity folds once the run is
 * over. A prompt steered into the run is a user row like any other, and must
 * not fold the part of the run before it while the run is still going.
 */

let clock = 0;
const at = () => new Date(Date.UTC(2026, 0, 1, 0, 0, clock++)).toISOString();
const user = (content: string): ChatMessage => ({ type: 'user', content, timestamp: at() });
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

/** The sessions that have a response in flight. */
const running = (...sessionIds: string[]): SessionActivityMap =>
  new Map(sessionIds.map((id) => [id, { statusText: null, canInterrupt: true, startedAt: 0 }]));

type TranscriptProps = {
  chatMessages: ChatMessage[];
  processingSessions: SessionActivityMap;
  sessionId?: string;
  visibleMessageCount?: number;
  onActivityToggled?: (isOpen: boolean) => void;
};

/* eslint-disable @typescript-eslint/no-explicit-any */
/** The pane fed by the hook that tells it where the run started, as the chat interface does. */
function Transcript({ chatMessages, processingSessions, sessionId = 'session-1', visibleMessageCount = 1000, onActivityToggled = noop }: TranscriptProps) {
  const liveTurnStart = useLiveTurnStart({ chatMessages, sessionId, processingSessions });
  const isProcessing = processingSessions.has(sessionId);
  return (
    <ChatMessagesPane
      {...({
        ...stable,
        liveTurnStart,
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
  transcript({ chatMessages, processingSessions: isProcessing ? running('session-1') : running(), visibleMessageCount, onActivityToggled });

const foldedGroups = (container: HTMLElement) => container.querySelectorAll('details.chat-message').length;

test('a steered prompt does not fold the run in progress; the run folds when it ends', { timeout: 30_000 }, () => {
  const finishedTurn = [user('Fix the bug.'), text('Looking.'), tool('Read'), tool('Edit'), text('Fixed.')];
  const inProgress = [...finishedTurn, user('Now add a test.'), text('Adding it.'), tool('Read'), tool('Bash')];

  const view = render(pane(inProgress, true));
  // Only the finished turn is folded; the running one shows its steps.
  assert.equal(foldedGroups(view.container), 1);

  const steered = [...inProgress, user('Also cover the empty case.'), tool('Edit'), tool('Bash')];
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
  const steered = [...inProgress, ...steps(3), user('Also cover the empty case.')];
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

test('looking at another session does not fold the run that goes on in the first', { timeout: 30_000 }, () => {
  const finishedTurn = [user('Fix the bug.'), text('Looking.'), tool('Read'), tool('Edit'), text('Fixed.')];
  const inProgress = [...finishedTurn, user('Now add a test.'), text('Adding it.'), tool('Read'), tool('Bash')];
  const steered = [...inProgress, user('Also cover the empty case.'), tool('Edit')];
  const other = { chatMessages: [user('Hi.'), text('Hello.')], sessionId: 'session-2' };

  const view = render(transcript({ chatMessages: inProgress, processingSessions: running('session-1') }));
  view.rerender(transcript({ chatMessages: steered, processingSessions: running('session-1') }));
  assert.equal(foldedGroups(view.container), 1);

  view.rerender(transcript({ ...other, processingSessions: running('session-1') }));
  assert.equal(foldedGroups(view.container), 0);

  // Back again, with the rows fetched anew and one more step.
  const refetched = [...steered.map((message) => ({ ...message })), tool('Bash')];
  view.rerender(transcript({ chatMessages: refetched, processingSessions: running('session-1') }));
  assert.equal(foldedGroups(view.container), 1);

  // The run ends while the other session is shown, and a new one starts: only
  // the new one is in progress now.
  view.rerender(transcript({ ...other, processingSessions: running() }));
  const nextRun = [...refetched, text('Added both tests.'), user('Thanks, now the docs.'), tool('Read'), tool('Edit')];
  view.rerender(transcript({ chatMessages: nextRun, processingSessions: running('session-1') }));
  assert.equal(foldedGroups(view.container), 3);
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
