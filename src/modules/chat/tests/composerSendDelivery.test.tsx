import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { useState } from 'react';
import type { KeyboardEvent } from 'react';
import { beforeEach, test, vi } from 'vitest';

import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { confirmSendAck } from '@/modules/chat/utils/sendAcks';
import { readDraftText, resetChatDrafts } from '@/shared/chatDrafts';
import type { PermissionMode, Project, ProjectSession } from '@/shared/types';

/**
 * Sending with no connection used to clear the composer and change nothing
 * else: the text was gone and nothing said why. A socket that is not open now
 * leaves the text where it is with an error, and a send the server never
 * confirms (a phone that lost its network keeps the socket "open") brings the
 * text back with an error.
 */

const PROJECT: Project = { projectId: 'project-1', displayName: 'Project One', fullPath: '/tmp/project-one' };
const SESSION: ProjectSession = { id: 'session-delivery' };

// The real wait is 8 s; the tests wait 50 ms.
vi.mock('@/modules/chat/utils/sendAcks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/modules/chat/utils/sendAcks')>();
  return { ...actual, expectSendAck: (id: string, onTimeout: Parameters<typeof actual.expectSendAck>[1]) => actual.expectSendAck(id, onTimeout, 50) };
});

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

const render = (sendMessage: (frame: unknown) => boolean) => {
  const addMessage = vi.fn();
  const onSessionIdle = vi.fn();
  const removeEcho = vi.fn();
  const view = renderHook(({ session }: { session: ProjectSession }) => useChatComposerState({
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
    isLoading: false,
    canAbortSession: false,
    tokenBudget: null,
    sendMessage,
    onSessionIdle,
    scrollToBottom: () => undefined,
    addMessage,
    removeEcho,
    setIsUserScrolledUp: () => undefined,
    setPendingPermissionRequests: () => undefined,
  }), { initialProps: { session: SESSION } });
  return { view, addMessage, onSessionIdle, removeEcho };
};

const enter = { key: 'Enter', shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, nativeEvent: { isComposing: false }, preventDefault: () => {} } as unknown as KeyboardEvent<HTMLTextAreaElement>;

const send = async (view: ReturnType<typeof render>['view'], text: string) => {
  await act(async () => { view.result.current.setInput(text); });
  await act(async () => { view.result.current.handleKeyDown(enter); });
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
const wait = (ms: number) => act(async () => { await new Promise((resolve) => { setTimeout(resolve, ms); }); });

test('with no open socket the text stays in the composer and an error says why', async () => {
  const sendMessage = vi.fn((_frame: unknown) => false);
  const { view, addMessage } = render(sendMessage);
  await send(view, 'Пункт 1. Проверь сборку');
  await waitFor(() => assert.equal(sendMessage.mock.calls.length, 1));

  assert.equal(view.result.current.input, 'Пункт 1. Проверь сборку');
  const types = addMessage.mock.calls.map(([message]) => message.type);
  assert.deepEqual(types, ['error'], 'no user bubble for a message that was not sent');
});

test('a send the server never confirms puts the text back and says so', async () => {
  const sendMessage = vi.fn((_frame: unknown) => true);
  const { view, addMessage, onSessionIdle } = render(sendMessage);
  await send(view, 'hello');
  await waitFor(() => assert.equal(sendMessage.mock.calls.length, 1));
  assert.equal(view.result.current.input, '');

  await waitFor(() => assert.equal(view.result.current.input, 'hello'));
  assert.ok(addMessage.mock.calls.some(([message]) => message.type === 'error'));
  assert.deepEqual(onSessionIdle.mock.calls[0], [SESSION.id]);
});

test('a confirmed send changes nothing more', async () => {
  const sendMessage = vi.fn((_frame: unknown) => true);
  const { view, addMessage } = render(sendMessage);
  await send(view, 'hello');
  await waitFor(() => assert.equal(sendMessage.mock.calls.length, 1));
  const frame = sendMessage.mock.calls[0][0] as unknown as { clientRequestId: string };
  confirmSendAck(frame.clientRequestId);

  await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 120); }); });
  assert.equal(view.result.current.input, '');
  assert.equal(addMessage.mock.calls.some(([message]) => message.type === 'error'), false);
});

test('Retry replaces the last message in place and sends an earlier one again, leaving the composer alone', async () => {
  const sendMessage = vi.fn((_frame: unknown) => true);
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

test('the first message of a chat stays readable when the chat was created but the socket is closed', async () => {
  const sendMessage = vi.fn((_frame: unknown) => false);
  const view = renderHook(() => {
    const [id, setId] = useState<string | null>(null);
    return useChatComposerState({
      routeSessionId: id,
      selectedProject: PROJECT,
      selectedSession: id ? { id } : null,
      currentSessionId: id,
      provider: 'claude',
      permissionMode: 'default',
      cyclePermissionMode: () => undefined,
      resolvePermissionModeForProvider: () => 'default' as PermissionMode,
      currentProviderModel: 'test-model',
      currentProviderEffort: 'medium',
      isLoading: false,
      canAbortSession: false,
      tokenBudget: null,
      sendMessage,
      onSessionEstablished: setId,
      scrollToBottom: () => undefined,
      addMessage: () => undefined,
      setIsUserScrolledUp: () => undefined,
      setPendingPermissionRequests: () => undefined,
    });
  });
  await act(async () => { view.result.current.setInput('first message'); });
  await act(async () => { view.result.current.handleKeyDown(enter); });
  await waitFor(() => assert.equal(sendMessage.mock.calls.length, 1));

  // Left under the project, the next new chat would have opened with it.
  assert.deepEqual(
    [view.result.current.input, readDraftText('allocated'), readDraftText('project:project-1')],
    ['first message', 'first message', ''],
  );
});

test('an unconfirmed edit comes back as an edit and is repeated under the same id', async () => {
  const sendMessage = vi.fn((_frame: unknown) => true);
  const { view, removeEcho } = render(sendMessage);
  await act(async () => {
    view.result.current.beginEditMessage({ type: 'user', content: 'old', timestamp: new Date(), transcriptAnchorId: 'a1' });
  });
  await send(view, 'replacement');
  await waitFor(() => assert.equal(view.result.current.input, 'replacement'));
  const [first] = frames(sendMessage);
  assert.deepEqual(removeEcho.mock.calls, [[SESSION.id, first.clientRequestId]], 'the text is in one place, not two');

  await act(async () => { view.result.current.handleKeyDown(enter); });
  await waitFor(() => assert.equal(sendMessage.mock.calls.length, 2));
  const [, second] = frames(sendMessage);
  // The first one may have arrived after all; the server tells by the id.
  assert.deepEqual([second.type, second.anchorId, second.clientRequestId], ['chat.edit-send', 'a1', first.clientRequestId]);
  confirmSendAck(second.clientRequestId);
});

test('a changed text after an unconfirmed send is a new message with its own id', async () => {
  const sendMessage = vi.fn((_frame: unknown) => true);
  const { view } = render(sendMessage);
  await send(view, 'hello');
  await waitFor(() => assert.equal(view.result.current.input, 'hello'));
  await send(view, 'hello again');
  await waitFor(() => assert.equal(sendMessage.mock.calls.length, 2));
  const [first, second] = frames(sendMessage);
  assert.notEqual(second.clientRequestId, first.clientRequestId);
  confirmSendAck(second.clientRequestId);
});

test('a confirmation that comes late takes the text back out of the composer', async () => {
  const sendMessage = vi.fn((_frame: unknown) => true);
  const { view, addMessage } = render(sendMessage);
  await send(view, 'hello');
  await waitFor(() => assert.equal(view.result.current.input, 'hello'));
  await act(async () => { confirmSendAck(frames(sendMessage)[0].clientRequestId); });

  assert.equal(view.result.current.input, '');
  const last = addMessage.mock.calls.at(-1)?.[0];
  assert.deepEqual([last.type, last.content], ['user', 'hello'], 'and the message is back in the chat');
});

test('an unconfirmed send leaves a newer draft alone and keeps its own row for Retry', async () => {
  const sendMessage = vi.fn((_frame: unknown) => true);
  const { view, addMessage, removeEcho } = render(sendMessage);
  await send(view, 'first');
  await act(async () => { view.result.current.setInput('typed since'); });
  await waitFor(() => assert.ok(addMessage.mock.calls.some(([message]) => message.type === 'error')));

  assert.equal(view.result.current.input, 'typed since');
  assert.equal(removeEcho.mock.calls.length, 0, 'its row is the only place left with the text');

  const echo = addMessage.mock.calls[0][0];
  await act(async () => { view.result.current.retryMessage(echo, true); });
  await waitFor(() => assert.equal(sendMessage.mock.calls.length, 2));
  const [first, second] = frames(sendMessage);
  assert.deepEqual([second.content, second.clientRequestId], ['first', first.clientRequestId]);
  assert.deepEqual(removeEcho.mock.calls, [[SESSION.id, first.clientRequestId]], 'the repeat takes the place of the first');
  confirmSendAck(second.clientRequestId);
});

test('an edit lost while another chat is open waits in its own chat', async () => {
  const sendMessage = vi.fn((_frame: unknown) => true);
  const { view } = render(sendMessage);
  await act(async () => {
    view.result.current.beginEditMessage({ type: 'user', content: 'old', timestamp: new Date(), transcriptAnchorId: 'a1' });
  });
  await send(view, 'replacement');
  await act(async () => { view.rerender({ session: { id: 'other' } }); });
  await wait(120);
  assert.equal(view.result.current.input, '');
  assert.equal(view.result.current.editingAnchorId, null);

  await act(async () => { view.rerender({ session: SESSION }); });
  assert.deepEqual([view.result.current.input, view.result.current.editingAnchorId], ['replacement', 'a1']);
});

const messageWithEmbeddedImage = {
  type: 'user', content: 'Describe this', timestamp: new Date(), transcriptAnchorId: 'last',
  images: [{ data: 'data:image/png;base64,AA==' }],
} as never;

test('Retry uploads an image the history only embeds, and asks to replace the last message only', async () => {
  uploadFiles.mockResolvedValue(new Response(JSON.stringify({ attachments: [{ name: 'image-1.png', path: '/stored/image-1.png' }] })));
  const sendMessage = vi.fn((_frame: unknown) => true);
  const { view } = render(sendMessage);
  await act(async () => { view.result.current.retryMessage(messageWithEmbeddedImage, true); });
  await waitFor(() => assert.equal(sendMessage.mock.calls.length, 1));
  const [sent] = frames(sendMessage);
  confirmSendAck(sent.clientRequestId);

  assert.deepEqual([sent.type, sent.anchorId, sent.onlyIfLast], ['chat.edit-send', 'last', true]);
  assert.deepEqual(sent.options.attachments.map(({ path }) => path), ['/stored/image-1.png']);
});

test('Retry sends nothing when the image cannot be restored', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  uploadFiles.mockRejectedValue(new TypeError('offline'));
  const sendMessage = vi.fn((_frame: unknown) => true);
  const { view, addMessage } = render(sendMessage);
  await act(async () => { view.result.current.retryMessage(messageWithEmbeddedImage, true); });
  await waitFor(() => assert.ok(addMessage.mock.calls.some(([message]) => message.type === 'error')));
  assert.equal(sendMessage.mock.calls.length, 0);
});

test('a Retry of the echo of a refused Retry still replaces the last message only', async () => {
  const sendMessage = vi.fn((_frame: unknown) => true);
  const { view, addMessage } = render(sendMessage);
  const original = { type: 'user', content: 'first', transcriptAnchorId: 'e-u1', timestamp: new Date(0) } as const;
  await act(async () => { await view.result.current.retryMessage(original, true); });
  const [first] = frames(sendMessage);
  assert.equal(first.onlyIfLast, true);
  confirmSendAck(first.clientRequestId);
  // RUN_IN_PROGRESS leaves this local row in the transcript. A subsequent
  // Retry must not turn it into an unconditional edit of e-u1.
  const echo = addMessage.mock.calls[0][0];
  await act(async () => { await view.result.current.retryMessage(echo, true); });
  const second = frames(sendMessage)[1];
  confirmSendAck(second.clientRequestId);
  assert.ok(second.type === 'chat.send' || second.onlyIfLast, JSON.stringify({
    type: second.type, anchorId: second.anchorId, guarded: second.onlyIfLast === true,
  }));
});

test('Retry of an unconfirmed send with a file goes out under the same id, files included', async () => {
  uploadFiles.mockResolvedValue(new Response(JSON.stringify({ attachments: [{ name: 'a.txt', path: '/stored/a.txt' }] })));
  const sendMessage = vi.fn((_frame: unknown) => true);
  const { view, addMessage } = render(sendMessage);
  await act(async () => { view.result.current.setAttachedFiles([new File(['test'], 'a.txt')]); });
  await send(view, 'process this file');
  await act(async () => { view.result.current.setInput('next draft'); });
  await waitFor(() => assert.ok(addMessage.mock.calls.some(([message]) => message.type === 'error')));
  const echo = addMessage.mock.calls[0][0];
  await act(async () => { await view.result.current.retryMessage(echo, true); });
  const [first, second] = frames(sendMessage);
  confirmSendAck(second.clientRequestId);
  assert.deepEqual(second.options.attachments, first.options.attachments);
  assert.equal(second.clientRequestId, first.clientRequestId);
});

test('a repeated Retry of an embedded image goes out under the same id', async () => {
  for (const name of ['a.png', 'b.png']) {
    uploadFiles.mockResolvedValueOnce(new Response(JSON.stringify({ attachments: [{ name, path: '/stored/' + name }] })));
  }
  const sendMessage = vi.fn((_frame: unknown) => true);
  const { view, addMessage } = render(sendMessage);
  const retry = () => act(async () => { await view.result.current.retryMessage(messageWithEmbeddedImage, true); });
  await retry();
  await waitFor(() => assert.ok(addMessage.mock.calls.some(([message]) => message.type === 'error')));
  await retry();
  const [first, second] = frames(sendMessage);
  confirmSendAck(second.clientRequestId);
  assert.equal(second.clientRequestId, first.clientRequestId);
  assert.deepEqual(second.options.attachments, first.options.attachments);
  assert.equal(uploadFiles.mock.calls.length, 1, 'the image is not uploaded again');
});

test('a restored draft that was changed no longer repeats the lost send, even with the same words again', async () => {
  const sendMessage = vi.fn((_frame: unknown) => true);
  const { view } = render(sendMessage);
  await send(view, 'continue');
  await waitFor(() => assert.equal(view.result.current.input, 'continue'));
  await act(async () => { view.result.current.setInput(''); });
  await send(view, 'continue');
  await waitFor(() => assert.equal(sendMessage.mock.calls.length, 2));
  const [first, second] = frames(sendMessage);
  confirmSendAck(second.clientRequestId);
  assert.notEqual(second.clientRequestId, first.clientRequestId);
});

test('the same words typed anew do not take over the id and files of an unconfirmed Retry', async () => {
  const sendMessage = vi.fn((_frame: unknown) => true);
  const { view, addMessage } = render(sendMessage);
  const earlier = {
    type: 'user', content: 'check', timestamp: new Date(0), transcriptAnchorId: 'earlier',
    files: [{ path: '/stored/old.txt', name: 'old.txt' }],
  } as const;
  await act(async () => { await view.result.current.retryMessage({ ...earlier, files: [...earlier.files] }, false); });
  await waitFor(() => assert.ok(addMessage.mock.calls.some(([message]) => message.type === 'error')));
  assert.equal(view.result.current.attachedFiles.length, 0);
  await send(view, 'check');
  const [first, second] = frames(sendMessage);
  confirmSendAck(second.clientRequestId);
  assert.deepEqual(second.options.attachments, []);
  assert.notEqual(first.clientRequestId, second.clientRequestId);
});
