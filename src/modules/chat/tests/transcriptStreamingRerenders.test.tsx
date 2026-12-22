import assert from 'node:assert/strict';

import { createRef } from 'react';
import { act, fireEvent, render } from '@testing-library/react';
import { test, vi } from 'vitest';

import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import ChatMessagesPane from '@/modules/chat/transcript/ChatMessagesPane';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { ChatMessage, NormalizedMessage } from '@/shared/types';

/**
 * A provider run flushes roughly ten times a second, and every flush re-renders
 * the transcript with a fresh array. Only the row that grew should cost a
 * render; the collapsed tool-call groups above it must bail out of their memo.
 *
 * Counted through the render-context hook every transcript row calls at the top
 * of its body, which is the cheapest place to observe "this component's body
 * ran" without wrapping the components under test.
 */
let rowRenders = 0;
vi.mock('@/modules/chat/context/TranscriptRenderContext', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useIsExportingTranscript: () => {
      rowRenders += 1;
      return false;
    },
  };
});

const TOOL_RUN_LENGTH = 3;
const TOOL_GROUP_COUNT = 4;

const toolRow = (index: number, call: number): ChatMessage => ({
  type: 'tool',
  content: '',
  timestamp: new Date(Date.UTC(2026, 0, 1, 0, index, call)).toISOString(),
  isToolUse: true,
  toolName: 'Read',
  toolInput: JSON.stringify({ file_path: `/src/file-${index}-${call}.ts` }),
});

const assistantRow = (index: number): ChatMessage => ({
  type: 'assistant',
  content: `Reviewed batch ${index}.`,
  timestamp: new Date(Date.UTC(2026, 0, 1, 0, index, 59)).toISOString(),
});

/** Runs of same-tool calls, each long enough to collapse into one group row. */
function buildHistory(): ChatMessage[] {
  const rows: ChatMessage[] = [];
  for (let index = 0; index < TOOL_GROUP_COUNT; index += 1) {
    for (let call = 0; call < TOOL_RUN_LENGTH; call += 1) {
      rows.push(toolRow(index, call));
    }
    rows.push(assistantRow(index));
  }
  return rows;
}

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

function paneProps(chatMessages: ChatMessage[], visibleMessageCount = 1000, sessionId = 'session-1') {
  return {
    ...stable,
    selectedSession: { id: sessionId },
    onWheel: noop,
    onTouchMove: noop,
    isLoadingSessionMessages: false,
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
    sendMessage: noop,
    loadAllMessages: noop,
    allMessagesLoaded: true,
    isLoadingAllMessages: false,
    loadAllJustFinished: false,
    showLoadAllOverlay: false,
    showRawParameters: false,
    showThinking: true,
  };
}

/* eslint-disable @typescript-eslint/no-explicit-any */
const pane = (chatMessages: ChatMessage[], visibleMessageCount?: number, unreadIndex?: number, sessionId?: string, onLoadFullTranscript?: () => Promise<ChatMessage[]>) => (
  <UiPreferencesProvider>
    <ChatMessagesPane {...(paneProps(chatMessages, visibleMessageCount, sessionId) as any)} unreadIndex={unreadIndex} onLoadFullTranscript={onLoadFullTranscript} />
  </UiPreferencesProvider>
);
/* eslint-enable @typescript-eslint/no-explicit-any */

test('a stream tick re-renders the growing row, not the collapsed tool groups above it', { timeout: 30_000 }, () => {
  const history = buildHistory();
  let streaming: ChatMessage = {
    type: 'assistant',
    content: 'Here',
    timestamp: '2026-01-01T00:10:00.000Z',
  };

  const view = render(pane([...history, streaming]));
  assert.equal(
    view.container.querySelectorAll('.chat-message.tool > button[aria-expanded]').length,
    TOOL_GROUP_COUNT,
    'the fixture must actually collapse its tool runs into groups',
  );

  const perFlush: number[] = [];
  for (let flush = 1; flush <= 3; flush += 1) {
    streaming = { ...streaming, content: `${streaming.content} token${flush}` };
    const before = rowRenders;
    view.rerender(pane([...history, streaming]));
    perFlush.push(rowRenders - before);
  }

  assert.deepEqual(
    perFlush,
    [1, 1, 1],
    `only the streaming row may re-render per flush; got ${JSON.stringify(perFlush)}`,
  );
});

test('a 100-row transcript window emits full indices for the visible response endpoints', () => {
  const messages = Array.from({ length: 150 }, (_, index): ChatMessage => ({
    ...assistantRow(index),
    responseKind: index === 50 || index === 149 ? 'answer' : undefined,
  }));
  vi.stubGlobal('IntersectionObserver', undefined);
  try {
    const view = render(pane(messages, 100));
    assert.deepEqual(
      [...view.container.querySelectorAll<HTMLElement>('[data-response-end]')].map(row => row.dataset.responseEnd),
      ['50', '149'],
    );
    view.unmount();
  } finally {
    vi.unstubAllGlobals();
  }
});

test.each(['AskUserQuestion', 'ExitPlanMode'])(
  'an active %s question adjacent to a tool group owns its divider and endpoint',
  (toolName) => {
  const messages = Array.from({ length: 150 }, (_, index) => assistantRow(index));
  for (let index = 17; index <= 20; index++) {
    messages[index] = { ...toolRow(index, 0), toolName,
      responseKind: index === 20 ? 'question' : undefined };
  }
  vi.stubGlobal('IntersectionObserver', undefined);
  try {
    const view = render(pane(messages, 100, 20));
    assert.equal(view.container.querySelector('[data-unread-divider]'), null);
    view.rerender(pane(messages, 135, 20));
    assert.ok(view.container.querySelector('.chat-message.tool > button[aria-expanded]'));
    const divider = view.container.querySelector('[data-unread-divider]');
    assert.equal(divider?.parentElement?.dataset.responseIndex, '20');
    assert.ok(divider?.parentElement?.querySelector('[data-response-end="20"]'));
    view.unmount();
  } finally {
    vi.unstubAllGlobals();
  }
});

test('keeps a visible Claude row mounted when a matching earlier row stays hidden', () => {
  const common = { sessionId: 'session-1', provider: 'claude', kind: 'text', role: 'assistant',
    timestamp: '2026-01-01T00:00:00.000Z', responsePhase: 'final_answer' } as const;
  const prefix = 'These two answers have the same long opening text: ';
  const visibleText = prefix + 'visible';
  const visible: NormalizedMessage = { ...common, id: 'visible', responseId: 'visible', content: visibleText };
  const hidden: NormalizedMessage = { ...common, id: 'hidden', responseId: 'hidden', content: prefix + 'hidden' };
  vi.stubGlobal('IntersectionObserver', undefined);
  try {
    const view = render(pane(normalizedToChatMessages([visible], true), 1));
    const row = view.getByText(visibleText).closest('[data-message-key]');
    assert.ok(row);
    view.rerender(pane(normalizedToChatMessages([hidden, visible], true), 1));
    assert.ok(view.getByText(visibleText).closest('[data-message-key]') === row);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('keeps an export failure on the session that started it', async () => {
  const messages = [assistantRow(1)];
  let reject!: (error: Error) => void;
  const load = () => new Promise<ChatMessage[]>((_resolve, fail) => { reject = fail; });
  const view = render(pane(messages, 1, undefined, 'session-1', load));
  const startExport = () => {
    fireEvent.click(view.getByRole('button', { name: 'Export conversation' }));
    fireEvent.click(view.getByText('Markdown (.md)'));
  };
  startExport();
  await act(async () => { reject(new Error('session 1 export failed')); });
  assert.ok(view.getByRole('alert'));
  startExport();
  view.rerender(pane(messages, 1, undefined, 'session-2', load));
  await act(async () => { reject(new Error('session 1 export failed late')); });
  assert.ok(view.queryByRole('alert') === null);
});
