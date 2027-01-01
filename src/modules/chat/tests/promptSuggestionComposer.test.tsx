import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import type { KeyboardEvent } from 'react';
import { beforeEach, test, vi } from 'vitest';

import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { promptSuggestionStore } from '@/modules/chat/hooks/usePromptSuggestion';
import { resetChatDrafts } from '@/shared/chatDrafts';
import type { LLMProvider, PermissionMode, Project, ProjectSession, SessionActivityMap } from '@/shared/types';

/**
 * Claude predicts the next prompt after a turn. The composer offers it above
 * an empty input: → (or a tap) puts it in the input, a send makes it stale,
 * and a dismissal clears it on the server too. These drive the real hook.
 */

const PROJECT: Project = { projectId: 'project-1', displayName: 'Project One', fullPath: '/tmp/project-one' };
const SESSION: ProjectSession = { id: 'session-suggestion' };

const { sessionPromptSuggestion, dismissSessionPromptSuggestion } = vi.hoisted(() => ({
  sessionPromptSuggestion: vi.fn(),
  dismissSessionPromptSuggestion: vi.fn(),
}));

vi.mock('@/shared/api', () => {
  const okJson = (data: unknown) => Promise.resolve({ ok: true, json: async () => data });
  return {
    api: {
      user: {
        drafts: () => okJson({ success: true, drafts: [] }),
        saveDraft: () => okJson({ success: true }),
        deleteDraft: () => okJson({ success: true }),
        preferences: () => okJson({ success: true, preferences: {} }),
        savePreferences: () => okJson({ success: true, preferences: {} }),
      },
      commands: { list: () => okJson({ success: true, commands: [] }) },
      providers: {
        skills: () => okJson({ success: true, skills: [] }),
        sessionPromptSuggestion,
        dismissSessionPromptSuggestion,
      },
      files: { search: () => okJson({ success: true, files: [] }) },
      // useFileMentions reads a bare array of files.
      getFiles: () => okJson([]),
    },
  };
});

const renderComposer = (sendMessage: ReturnType<typeof vi.fn>, provider: LLMProvider = 'claude', routeSessionId: string | null = null) => renderHook(
  ({ activity }: { activity?: SessionActivityMap }) => useChatComposerState({
    processingSessions: activity,
    routeSessionId,
    selectedProject: PROJECT,
    selectedSession: SESSION,
    currentSessionId: SESSION.id,
    provider,
    permissionMode: 'default',
    cyclePermissionMode: () => undefined,
    resolvePermissionModeForProvider: () => 'default' as PermissionMode,
    currentProviderModel: 'test-model',
    currentProviderEffort: 'medium',
    isLoading: false,
    canAbortSession: false,
    tokenBudget: null,
    sendMessage,
    scrollToBottom: () => undefined,
    addMessage: () => undefined,
    setIsUserScrolledUp: () => undefined,
    setPendingPermissionRequests: () => undefined,
  }),
  { initialProps: {} as { activity?: SessionActivityMap } },
);

const keyEvent = (key: string) => {
  let prevented = false;
  return {
    event: {
      key, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false,
      nativeEvent: { isComposing: false },
      preventDefault: () => { prevented = true; },
    } as unknown as KeyboardEvent<HTMLTextAreaElement>,
    prevented: () => prevented,
  };
};

beforeEach(() => {
  localStorage.clear();
  resetChatDrafts();
  promptSuggestionStore.set(SESSION.id, null);
  sessionPromptSuggestion.mockReset();
  dismissSessionPromptSuggestion.mockReset();
  sessionPromptSuggestion.mockResolvedValue({ ok: true, json: async () => ({ success: true, data: { suggestion: 'Run the tests' } }) });
  dismissSessionPromptSuggestion.mockResolvedValue({ ok: true, json: async () => ({ success: true, data: { cleared: true } }) });
});

test('the session\'s suggestion is read from the server when it opens', async () => {
  const view = renderComposer(vi.fn());
  await waitFor(() => assert.equal(view.result.current.promptSuggestion, 'Run the tests'));
  assert.deepEqual(sessionPromptSuggestion.mock.calls, [[SESSION.id]]);
});

test('→ in the empty input takes the suggestion, without sending it', async () => {
  const sendMessage = vi.fn();
  const view = renderComposer(sendMessage);
  await waitFor(() => assert.equal(view.result.current.promptSuggestion, 'Run the tests'));

  const right = keyEvent('ArrowRight');
  await act(async () => { view.result.current.handleKeyDown(right.event); });

  assert.equal(right.prevented(), true);
  assert.equal(view.result.current.input, 'Run the tests');
  assert.equal(sendMessage.mock.calls.length, 0);
});

test('→ with text in the input moves the caret as usual', async () => {
  const view = renderComposer(vi.fn());
  await waitFor(() => assert.equal(view.result.current.promptSuggestion, 'Run the tests'));
  await act(async () => { view.result.current.setInput('my own words'); });

  const right = keyEvent('ArrowRight');
  await act(async () => { view.result.current.handleKeyDown(right.event); });

  assert.equal(right.prevented(), false);
  assert.equal(view.result.current.input, 'my own words');
});

test('→ in an input holding only spaces also takes the suggestion', async () => {
  const view = renderComposer(vi.fn());
  await waitFor(() => assert.equal(view.result.current.promptSuggestion, 'Run the tests'));
  await act(async () => { view.result.current.setInput('  '); });

  const right = keyEvent('ArrowRight');
  await act(async () => { view.result.current.handleKeyDown(right.event); });

  assert.equal(right.prevented(), true);
  assert.equal(view.result.current.input, 'Run the tests');
});

test('→ during an IME composition is left to the input method', async () => {
  const view = renderComposer(vi.fn());
  await waitFor(() => assert.equal(view.result.current.promptSuggestion, 'Run the tests'));
  await act(async () => { view.result.current.setInput(' '); });

  const right = keyEvent('ArrowRight');
  (right.event.nativeEvent as { isComposing: boolean }).isComposing = true;
  await act(async () => { view.result.current.handleKeyDown(right.event); });

  assert.equal(right.prevented(), false);
  assert.equal(view.result.current.input, ' ');
});

test('Tab still cycles the permission mode while a suggestion is offered', async () => {
  const cyclePermissionMode = vi.fn();
  const view = renderHook(() => useChatComposerState({
    selectedProject: PROJECT, selectedSession: SESSION, currentSessionId: SESSION.id, provider: 'claude',
    permissionMode: 'default', cyclePermissionMode, resolvePermissionModeForProvider: () => 'default' as PermissionMode,
    currentProviderModel: 'test-model', currentProviderEffort: 'medium', isLoading: false, canAbortSession: false,
    tokenBudget: null, sendMessage: vi.fn(), scrollToBottom: () => undefined, addMessage: () => undefined,
    setIsUserScrolledUp: () => undefined, setPendingPermissionRequests: () => undefined,
  }));
  await waitFor(() => assert.equal(view.result.current.promptSuggestion, 'Run the tests'));

  await act(async () => { view.result.current.handleKeyDown(keyEvent('Tab').event); });

  assert.equal(cyclePermissionMode.mock.calls.length, 1);
  assert.equal(view.result.current.input, '');
});

test('a send asks for a suggestion and makes the current one stale', async () => {
  const sendMessage = vi.fn();
  const view = renderComposer(sendMessage);
  await waitFor(() => assert.equal(view.result.current.promptSuggestion, 'Run the tests'));

  await act(async () => { view.result.current.setInput('hello'); });
  await act(async () => { view.result.current.handleKeyDown(keyEvent('Enter').event); });
  await waitFor(() => assert.equal(sendMessage.mock.calls.length, 1));

  const frame = sendMessage.mock.calls[0][0] as { type: string; options: { promptSuggestions?: boolean } };
  assert.equal(frame.type, 'chat.send');
  assert.equal(frame.options.promptSuggestions, true);
  assert.equal(view.result.current.promptSuggestion, null);
});

test('dismissing clears the suggestion here and on the server', async () => {
  const view = renderComposer(vi.fn());
  await waitFor(() => assert.equal(view.result.current.promptSuggestion, 'Run the tests'));

  await act(async () => { view.result.current.dismissPromptSuggestion(); });

  assert.equal(view.result.current.promptSuggestion, null);
  assert.deepEqual(dismissSessionPromptSuggestion.mock.calls, [[SESSION.id, 'Run the tests']]);
});

test('other providers get no suggestion and do not ask for one', async () => {
  const sendMessage = vi.fn();
  const view = renderComposer(sendMessage, 'codex');
  await act(async () => { await Promise.resolve(); });
  assert.equal(view.result.current.promptSuggestion, null);
  assert.equal(sessionPromptSuggestion.mock.calls.length, 0);

  await act(async () => { view.result.current.setInput('hello'); });
  await act(async () => { view.result.current.handleKeyDown(keyEvent('Enter').event); });
  await waitFor(() => assert.equal(sendMessage.mock.calls.length, 1));
  assert.equal((sendMessage.mock.calls[0][0] as { options: { promptSuggestions?: boolean } }).options.promptSuggestions, false);
});

test('no suggestion while the route already names another session', async () => {
  const view = renderComposer(vi.fn(), 'claude', 'session-being-opened');
  await act(async () => { await Promise.resolve(); });
  assert.equal(view.result.current.promptSuggestion, null);
  assert.equal(sessionPromptSuggestion.mock.calls.length, 0);
});

test('sending /compact keeps the suggestion: the conversation is where it was', async () => {
  const sendMessage = vi.fn();
  const view = renderComposer(sendMessage);
  await waitFor(() => assert.equal(view.result.current.promptSuggestion, 'Run the tests'));
  const send = async (text: string) => {
    await act(async () => { view.result.current.setInput(text); });
    await act(async () => { view.result.current.handleKeyDown(keyEvent('Enter').event); });
  };

  await send('/compact keep the examples');
  await waitFor(() => assert.equal(sendMessage.mock.calls.length, 1));
  assert.equal(promptSuggestionStore.get(SESSION.id), 'Run the tests');

  await send('go on');
  await waitFor(() => assert.equal(sendMessage.mock.calls.length, 2));
  assert.equal(promptSuggestionStore.get(SESSION.id), null);
});

test('no next prompt is offered while the session still works, background work included', async () => {
  sessionPromptSuggestion.mockResolvedValue({ ok: true, json: async () => ({ data: { suggestion: null } }) });
  const { result, rerender } = renderComposer(vi.fn());
  await act(async () => { promptSuggestionStore.set(SESSION.id, 'Run the tests'); });
  assert.equal(result.current.promptSuggestion, 'Run the tests');

  // The turn ended to wait for a background command, and goes on by itself after it.
  const activity: SessionActivityMap = new Map([
    [SESSION.id, { statusText: null, canInterrupt: false, startedAt: 1, background: true, tasks: [] }],
  ]);
  await act(async () => { rerender({ activity }); });
  assert.equal(result.current.promptSuggestion, null);
  await act(async () => { rerender({}); });
  assert.equal(result.current.promptSuggestion, 'Run the tests');
});
