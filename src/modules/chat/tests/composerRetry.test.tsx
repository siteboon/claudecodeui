import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { resetChatDrafts } from '@/shared/chatDrafts';
import type { PermissionMode, Project, ProjectSession, SessionActivityMap } from '@/shared/types';

/**
 * Retry: an already-sent message goes out again, attachments included, and the
 * composer is left as it is.
 */

const PROJECT: Project = { projectId: 'project-1', displayName: 'Project One', fullPath: '/tmp/project-one' };
const SESSION: ProjectSession = { id: 'session-delivery' };

const uploadFiles = vi.fn();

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
      assets: { uploadFiles: (...args: unknown[]) => uploadFiles(...args) },
      providers: {
        createSession: () => okJson({ data: { sessionId: 'allocated' } }),
        skills: () => okJson({ success: true, skills: [] }),
      },
      files: { search: () => okJson({ success: true, files: [] }) },
      getFiles: () => okJson([]),
    },
  };
});

const render = (sendMessage: (frame: unknown) => void) => {
  const addMessage = vi.fn();
  const removeEcho = vi.fn();
  const view = renderHook(({ session, isLoading = false, activity }: {
    session: ProjectSession;
    isLoading?: boolean;
    activity?: SessionActivityMap;
  }) => useChatComposerState({
    routeSessionId: null,
    selectedProject: PROJECT,
    selectedSession: session,
    currentSessionId: session.id,
    provider: 'claude',
    permissionMode: 'default',
    cyclePermissionMode: () => undefined,
    resolvePermissionModeForProvider: () => 'default' as PermissionMode,
    currentProviderModel: 'test-model',
    currentProviderEffort: 'medium',
    isLoading,
    processingSessions: activity,
    canAbortSession: false,
    tokenBudget: null,
    sendMessage,
    scrollToBottom: () => undefined,
    addMessage,
    removeEcho,
    setIsUserScrolledUp: () => undefined,
    setPendingPermissionRequests: () => undefined,
  }), { initialProps: { session: SESSION } as { session: ProjectSession; isLoading?: boolean; activity?: SessionActivityMap } });
  return { view, addMessage, removeEcho };
};

beforeEach(() => { localStorage.clear(); resetChatDrafts(); uploadFiles.mockReset(); });

type SentFrame = {
  type: string;
  clientRequestId: string;
  anchorId?: string;
  onlyIfLast?: boolean;
  content: string;
  options: { attachments: { path?: string }[] };
};
const frames = (sendMessage: { mock: { calls: unknown[][] } }) => (
  sendMessage.mock.calls.map(([frame]) => frame as SentFrame)
);
test('Retry replaces the last message in place and sends an earlier one again, leaving the composer alone', async () => {
  const sendMessage = vi.fn((_frame: unknown) => undefined);
  const { view } = render(sendMessage);
  await act(async () => { view.result.current.setInput('half-typed draft'); });

  const last = { type: 'user', content: 'Проверь лимиты', timestamp: new Date(), transcriptAnchorId: 'anchor-last' } as never;
  await act(async () => { view.result.current.retryMessage(last, true); });
  await waitFor(() => assert.equal(sendMessage.mock.calls.length, 1));
  const replaced = sendMessage.mock.calls[0][0] as { type: string; anchorId?: string; content: string };
  assert.deepEqual([replaced.type, replaced.anchorId, replaced.content], ['chat.edit-send', 'anchor-last', 'Проверь лимиты']);

  const earlier = { type: 'user', content: 'Старый запрос', timestamp: new Date(), transcriptAnchorId: 'anchor-old' } as never;
  await act(async () => { view.result.current.retryMessage(earlier, false); });
  await waitFor(() => assert.equal(sendMessage.mock.calls.length, 2));
  const again = sendMessage.mock.calls[1][0] as { type: string; anchorId?: string; content: string };
  assert.deepEqual([again.type, again.anchorId, again.content], ['chat.send', undefined, 'Старый запрос']);

  assert.equal(view.result.current.input, 'half-typed draft');
});

const messageWithEmbeddedImage = {
  type: 'user', content: 'Describe this', timestamp: new Date(), transcriptAnchorId: 'last',
  images: [{ data: 'data:image/png;base64,AA==' }],
} as never;

test('Retry uploads an image the history only embeds, and asks to replace the last message only', async () => {
  uploadFiles.mockResolvedValue(new Response(JSON.stringify({ attachments: [{ name: 'image-1.png', path: '/stored/image-1.png' }] })));
  const sendMessage = vi.fn((_frame: unknown) => undefined);
  const { view } = render(sendMessage);
  await act(async () => { view.result.current.retryMessage(messageWithEmbeddedImage, true); });
  await waitFor(() => assert.equal(sendMessage.mock.calls.length, 1));
  const [sent] = frames(sendMessage);

  assert.deepEqual([sent.type, sent.anchorId, sent.onlyIfLast], ['chat.edit-send', 'last', true]);
  assert.deepEqual(sent.options.attachments.map(({ path }) => path), ['/stored/image-1.png']);
});

test('Retry sends nothing when the image cannot be restored', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  uploadFiles.mockRejectedValue(new TypeError('offline'));
  const sendMessage = vi.fn((_frame: unknown) => undefined);
  const { view, addMessage } = render(sendMessage);
  await act(async () => { view.result.current.retryMessage(messageWithEmbeddedImage, true); });
  await waitFor(() => assert.ok(addMessage.mock.calls.some(([message]) => message.type === 'error')));
  assert.equal(sendMessage.mock.calls.length, 0);
});

test('a Retry of the echo of a refused Retry still replaces the last message only', async () => {
  const sendMessage = vi.fn((_frame: unknown) => undefined);
  const { view, addMessage } = render(sendMessage);
  const original = { type: 'user', content: 'first', transcriptAnchorId: 'e-u1', timestamp: new Date(0) } as const;
  await act(async () => { await view.result.current.retryMessage(original, true); });
  const [first] = frames(sendMessage);
  assert.equal(first.onlyIfLast, true);
  // RUN_IN_PROGRESS leaves this local row in the transcript. A subsequent
  // Retry must not turn it into an unconditional edit of e-u1.
  const echo = addMessage.mock.calls[0][0];
  await act(async () => { await view.result.current.retryMessage(echo, true); });
  const second = frames(sendMessage)[1];
  assert.ok(second.type === 'chat.send' || second.onlyIfLast, JSON.stringify({
    type: second.type, anchorId: second.anchorId, guarded: second.onlyIfLast === true,
  }));
});

test('a Retry whose attachments were ready only after another turn began says so and sends nothing', async () => {
  let finishUpload: (response: Response) => void = () => undefined;
  uploadFiles.mockReturnValue(new Promise((resolve) => { finishUpload = resolve; }));
  const sendMessage = vi.fn((_frame: unknown) => undefined);
  const { view, addMessage } = render(sendMessage);
  await act(async () => { void view.result.current.retryMessage(messageWithEmbeddedImage, true); });
  await act(async () => { view.rerender({ session: SESSION, isLoading: true }); });
  await act(async () => { finishUpload(new Response(JSON.stringify({ attachments: [{ name: 'a.png', path: '/stored/a.png' }] }))); });
  await waitFor(() => assert.deepEqual(addMessage.mock.calls.map(([message]) => message.type), ['error']));
  assert.equal(sendMessage.mock.calls.length, 0);
  assert.equal(view.result.current.queuedDraft, null);
});

test('a Retry over background work can only be sent or dropped', async () => {
  const activity: SessionActivityMap = new Map([
    [SESSION.id, { statusText: null, canInterrupt: false, startedAt: 1, background: true, tasks: [] }],
  ]);
  const sendMessage = vi.fn((_frame: unknown) => undefined);
  const { view } = render(sendMessage);
  await act(async () => { view.rerender({ session: SESSION, activity }); });
  const last = { type: 'user', content: 'again', timestamp: new Date(), transcriptAnchorId: 'last' } as const;
  await act(async () => { void view.result.current.retryMessage(last, true); });
  assert.equal(view.result.current.backgroundSendPrompt?.sendOrCancel, true);
  await act(async () => { view.result.current.resolveBackgroundSendPrompt('send'); });
  const [sent] = frames(sendMessage);
  assert.deepEqual([sent.type, sent.anchorId], ['chat.edit-send', 'last']);
});

test('Retry of a message that never arrived takes the place of its echo, as the edit it was', async () => {
  const sendMessage = vi.fn((_frame: unknown) => undefined);
  const { view, removeEcho } = render(sendMessage);
  const echo = {
    type: 'user', content: 'replacement', timestamp: new Date(), echoId: 'echo-1', replacesAnchorId: 'a1',
    files: [{ path: '/stored/a.txt', name: 'a.txt' }],
  } as never;
  await act(async () => { await view.result.current.retryMessage(echo, true); });
  const [sent] = frames(sendMessage);
  // The user's own edit may replace an earlier message, so it has no condition.
  assert.deepEqual([sent.type, sent.anchorId, sent.onlyIfLast], ['chat.edit-send', 'a1', undefined]);
  assert.deepEqual(sent.options.attachments.map(({ path }) => path), ['/stored/a.txt']);
  assert.deepEqual(removeEcho.mock.calls, [[SESSION.id, 'echo-1']]);
  assert.notEqual(sent.clientRequestId, 'echo-1', 'a refused send is a new request');
});

test('a send nobody confirmed is made again under its id, as it may have arrived', async () => {
  const sendMessage = vi.fn((_frame: unknown) => undefined);
  const { view, addMessage } = render(sendMessage);
  const firstSentAt = '2026-08-23T10:00:00.000Z';
  const echo = { type: 'user', content: 'hello', timestamp: new Date(firstSentAt), echoId: 'echo-1', isUnconfirmed: true } as never;
  await act(async () => { await view.result.current.retryMessage(echo, true); });
  const [sent] = frames(sendMessage);
  assert.deepEqual([sent.type, sent.clientRequestId, addMessage.mock.calls[0][0].echoId], ['chat.send', 'echo-1', 'echo-1']);
  assert.equal(addMessage.mock.calls[0][0].firstSentAt, firstSentAt);
});
