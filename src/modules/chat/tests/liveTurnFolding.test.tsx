import assert from 'node:assert/strict';

import { createRef } from 'react';
import { render } from '@testing-library/react';
import { test } from 'vitest';

import ChatMessagesPane from '@/modules/chat/transcript/ChatMessagesPane';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { ChatMessage } from '@/shared/types';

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
  selectedSession: { id: 'session-1' },
  selectedProject: { projectId: 'project-1', name: 'repo', path: '/repo' },
  providerModels: {},
  providerModelCatalog: {},
  providerModelActions: {},
  createDiff: () => [],
  onGrantToolPermission: () => ({ success: true }),
};

/* eslint-disable @typescript-eslint/no-explicit-any */
const pane = (chatMessages: ChatMessage[], isProcessing: boolean, visibleMessageCount = 1000) => (
  <UiPreferencesProvider>
    <ChatMessagesPane
      {...({
        ...stable,
        onWheel: noop,
        onTouchMove: noop,
        isLoadingSessionMessages: false,
        isProcessing,
        chatMessages,
        currentSessionId: 'session-1',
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
  </UiPreferencesProvider>
);
/* eslint-enable @typescript-eslint/no-explicit-any */

const foldedGroups = (container: HTMLElement) => container.querySelectorAll('details.chat-message').length;

test('a steered prompt does not fold the run in progress; the run folds when it ends', { timeout: 30_000 }, () => {
  const finishedTurn = [user('Fix the bug.'), text('Looking.'), tool('Read'), tool('Edit'), text('Fixed.')];
  const running = [...finishedTurn, user('Now add a test.'), text('Adding it.'), tool('Read'), tool('Bash')];

  const view = render(pane(running, true));
  // Only the finished turn is folded; the running one shows its steps.
  assert.equal(foldedGroups(view.container), 1);

  const steered = [...running, user('Also cover the empty case.'), tool('Edit'), tool('Bash')];
  view.rerender(pane(steered, true));
  assert.equal(foldedGroups(view.container), 1);

  // Done: each part of the finished run folds behind its latest reply.
  view.rerender(pane([...steered, text('Added both tests.')], false));
  assert.equal(foldedGroups(view.container), 3);
});

test('a run longer than the visible window stays unfolded when its prompt leaves the window', { timeout: 30_000 }, () => {
  const steps = (count: number) => Array.from({ length: count }, (_, index) => tool(index % 2 ? 'Read' : 'Bash'));
  const finishedTurn = [user('Fix the bug.'), text('Looking.'), tool('Read'), tool('Edit'), text('Fixed.')];
  const running = [...finishedTurn, user('Now add a test.'), ...steps(6)];
  const view = render(pane(running, true, 10));
  assert.equal(foldedGroups(view.container), 1);

  // The message steered in is also what pushes the prompt out of the window.
  const steered = [...running, ...steps(3), user('Also cover the empty case.')];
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
