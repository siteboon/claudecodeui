import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import type * as SharedApiModule from '@/shared/api';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { resetChatDrafts } from '@/shared/chatDrafts';
import type { LLMProvider, PermissionMode, Project, ProjectSession } from '@/shared/types';

const PROJECT: Project = { projectId: 'project-1', displayName: 'Project', fullPath: '/tmp/project' };
const SESSION: ProjectSession = { id: 'session-1' };
const queued = vi.hoisted(() => ({ fail: false, messages: [] as string[] }));
const executedCommands = vi.hoisted(() => [] as string[]);

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<typeof SharedApiModule>();
  const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));
  return {
    ...actual,
    api: {
      ...actual.api,
      getFiles: () => json([]),
      providers: { ...actual.api.providers, skills: () => json({ success: true, skills: [] }) },
      user: {
        ...actual.api.user,
        drafts: () => json({ success: true, drafts: [] }),
        saveDraft: () => json({ success: true }),
        preferences: () => json({ success: true, preferences: {} }),
        savePreferences: () => json({ success: true }),
        appendQueuedMessage: (_scope: string, message: { content: string }) => {
          queued.messages.push(message.content);
          return queued.fail
            ? json({ error: { message: 'Queue unavailable' } }, 500)
            : json({ success: true, queuedMessage: message, appended: false });
        },
        clearQueuedMessage: () => json({ success: true }),
      },
      commands: {
        list: () => json({ success: true, commands: [] }),
        execute: ({ commandName }: { commandName: string }) => {
          executedCommands.push(commandName);
          return json({ type: 'builtin', action: 'help', data: {} });
        },
      },
      files: { search: () => json({ success: true, files: [] }) },
    },
  };
});

function renderComposer(provider: LLMProvider, isLoading = false) {
  const messages: Array<{ type: string; content?: string }> = [];
  const view = renderHook(() => useChatComposerState({
    selectedProject: PROJECT,
    selectedSession: SESSION,
    currentSessionId: SESSION.id,
    provider,
    permissionMode: 'default',
    cyclePermissionMode: () => undefined,
    resolvePermissionModeForProvider: () => 'default' as PermissionMode,
    currentProviderModel: 'test-model',
    currentProviderEffort: 'medium',
    isLoading,
    canAbortSession: isLoading,
    tokenBudget: null,
    sendMessage: (message) => messages.push(message as { type: string; content?: string }),
    scrollToBottom: () => undefined,
    addMessage: () => undefined,
    setIsUserScrolledUp: () => undefined,
    setPendingPermissionRequests: () => undefined,
  }));
  return { view, messages };
}

beforeEach(() => {
  resetChatDrafts();
  localStorage.clear();
  queued.fail = false;
  queued.messages.length = 0;
  executedCommands.length = 0;
});

test.each(['claude', 'codex', 'cursor', 'opencode'] as const)(
  'sends the selected text and comment to %s in the ordinary chat message', async (provider) => {
    const { view, messages } = renderComposer(provider);
    act(() => {
      view.result.current.addQuote('The first line\nThe next line');
      view.result.current.setInput('Please check this.');
    });
    const id = view.result.current.annotations[0]!.id;
    act(() => view.result.current.setQuoteComment(id, 'Change this part.'));
    await act(async () => view.result.current.handleSubmit({ preventDefault() {} } as never));

    const sent = messages.find((message) => message.type === 'chat.send');
    expect(sent?.content).toBe('Quote 1:\n> The first line\n> The next line\nComment: Change this part.\n\nPlease check this.');
    expect(view.result.current.annotations).toEqual([]);
    expect(view.result.current.input).toBe('');
  },
);

test('a queued message contains quotes and clears their cards on success', async () => {
  const { view } = renderComposer('claude', true);
  act(() => {
    view.result.current.addQuote('Selected excerpt');
    view.result.current.setInput('Follow up');
  });
  await act(async () => view.result.current.handleSubmit({ preventDefault() {} } as never));
  expect(queued.messages).toEqual(['Quote 1:\n> Selected excerpt\n\nFollow up']);
  expect(view.result.current.annotations).toEqual([]);
});

test('if queueing fails the editable quotes and draft remain available', async () => {
  queued.fail = true;
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const { view } = renderComposer('claude', true);
  act(() => {
    view.result.current.addQuote('Selected excerpt');
    view.result.current.setInput('Follow up');
  });
  await act(async () => view.result.current.handleSubmit({ preventDefault() {} } as never));
  expect(view.result.current.annotations.map((annotation) => annotation.text)).toEqual(['Selected excerpt']);
  expect(view.result.current.input).toBe('Follow up');
  error.mockRestore();
});


test('built-in commands remain available without consuming the selected quotes', async () => {
  const { view, messages } = renderComposer('claude');
  act(() => {
    view.result.current.addQuote('Selected excerpt');
    view.result.current.setInput('/help');
  });
  await act(async () => view.result.current.handleSubmit({ preventDefault() {} } as never));
  expect(executedCommands).toEqual(['/help']);
  expect(messages.some((message) => message.type === 'chat.send')).toBe(false);
  expect(view.result.current.annotations.map((annotation) => annotation.text)).toEqual(['Selected excerpt']);
});

test('a queued provider command retains its leading slash and selected quote', async () => {
  const { view } = renderComposer('claude', true);
  act(() => {
    view.result.current.addQuote('Selected excerpt');
    view.result.current.setInput('/review please');
  });
  await act(async () => view.result.current.handleSubmit({ preventDefault() {} } as never));
  expect(queued.messages).toEqual(['/review please\n\nQuote 1:\n> Selected excerpt']);
});
