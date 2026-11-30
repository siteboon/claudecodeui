import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { resetChatDrafts } from '@/shared/chatDrafts';
import type { ChatAttachment, ChatMessage, Project, ProjectSession } from '@/shared/types';

const PROJECT: Project = { projectId: 'edit-project', displayName: 'Test', fullPath: '/test' };
const SESSION: ProjectSession = { id: 'edit-session' };
const OTHER_SESSION: ProjectSession = { id: 'other-session' };
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const MESSAGE: ChatMessage = {
  type: 'user', content: 'Look at this', timestamp: 1, transcriptAnchorId: 'original-anchor',
  images: [{ data: PNG }],
};
type Frame = { type: string; anchorId?: string; sessionId?: string; options?: { attachments: ChatAttachment[] } };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
});
let fetchMock: ReturnType<typeof vi.fn>;

const composer = (acceptSend = true, background = false) => {
  const sent: Frame[] = [];
  const messages: ChatMessage[] = [];
  // 参数保持稳定，避免 hook 的订阅 effect 因测试本身反复换对象。
  const args = {
    selectedProject: PROJECT, provider: 'claude' as const, permissionMode: 'default',
    cyclePermissionMode: () => undefined, resolvePermissionModeForProvider: () => 'default' as const,
    currentProviderModel: 'test-model', currentProviderEffort: 'medium', isLoading: false,
    processingSessions: background ? new Map([[SESSION.id, { background: true, tasks: [], statusText: null, canInterrupt: false, startedAt: 1 }]]) : new Map(),
    supportsSideQuestions: true, canAbortSession: false, tokenBudget: null, isConnected: true,
    sendMessage: (frame: unknown) => { if (acceptSend) sent.push(frame as Frame); return acceptSend; },
    scrollToBottom: () => undefined, addMessage: (message: ChatMessage) => { messages.push(message); },
    setIsUserScrolledUp: () => undefined, setPendingPermissionRequests: () => undefined,
  };
  const view = renderHook(({ session }: { session: ProjectSession }) => useChatComposerState({
    ...args, selectedSession: session, currentSessionId: session.id,
  }), { initialProps: { session: SESSION } });
  return { view, messages, sent, editSends: () => sent.filter((frame) => frame.type === 'chat.edit-send') };
};
type View = ReturnType<typeof composer>['view'];
const edit = async (view: View, message = MESSAGE) => {
  await act(async () => { view.result.current.beginEditMessage(message); });
  await waitFor(() => assert.equal(view.result.current.editAttachmentsBlocked, false));
};
const submit = async (view: View) => {
  await act(async () => { await view.result.current.handleSubmit({ preventDefault() {} } as never); });
};
const uploadFiles = () => fetchMock.mock.calls
  .filter(([url]) => String(url) === '/api/assets/files')
  .map(([, init]) => ((init as RequestInit).body as FormData).getAll('files') as File[]);
const readBytes = (file: File) => new Promise<Uint8Array>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
  reader.onerror = reject;
  reader.readAsArrayBuffer(file);
});

beforeEach(() => {
  resetChatDrafts();
  localStorage.clear();
  fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url) === '/api/assets/files' && init?.method === 'POST') {
      const files = (init.body as FormData).getAll('files') as File[];
      return json({ attachments: files.map((file, index) => ({
        path: `/assets/${index}-${file.name}`, name: file.name, mimeType: file.type, size: file.size,
      })) });
    }
    return json([]);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { resetChatDrafts(); vi.unstubAllGlobals(); localStorage.clear(); });

test('内嵌原图恢复成可预览的 File，重发请求及新消息都带图', async () => {
  const { view, editSends, messages } = composer();
  await edit(view);
  const restored = view.result.current.attachedFiles[0];
  assert.equal(restored.type, 'image/png');
  assert.deepEqual(Array.from((await readBytes(restored)).slice(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10]);
  await act(async () => { view.result.current.setInput('Edited text'); });
  await submit(view);
  assert.equal(uploadFiles()[0].length, 1);
  assert.equal(editSends()[0].anchorId, MESSAGE.transcriptAnchorId);
  assert.equal(editSends()[0].options?.attachments.length, 1);
  assert.equal(messages.find((message) => message.type === 'user')?.images?.length, 1);
  assert.equal(MESSAGE.images?.length, 1, '原消息未被改写');
  assert.equal(view.result.current.editingAnchorId, null);
});

test('历史路径图片和普通文件从认证接口读取，重发走原上传链路', async () => {
  fetchMock.mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url).startsWith('/api/assets/files/')) return new Response(new Uint8Array([1, 2, 3]), {
      headers: { 'Content-Type': String(url).endsWith('.png') ? 'image/png' : 'application/pdf' },
    });
    if (init?.method === 'POST') return json({ attachments: (init.body as FormData).getAll('files').map((file) => ({
      path: `/assets/${(file as File).name}`, mimeType: (file as File).type,
    })) });
    return json([]);
  });
  const { view, editSends, messages } = composer();
  await edit(view, { ...MESSAGE, images: [{ path: 'C:/assets/original.png' }], files: [{ path: '/assets/report.pdf' }] });
  assert.deepEqual(view.result.current.attachedFiles.map((file) => file.name), ['original.png', 'report.pdf']);
  assert.deepEqual(Array.from(await readBytes(view.result.current.attachedFiles[0])), [1, 2, 3]);
  await submit(view);
  assert.equal(editSends()[0].options?.attachments.length, 2);
  assert.equal(messages.find((message) => message.type === 'user')?.files?.length, 1);
});

test('旧项目图片可在全局接口失败后从项目文件接口恢复', async () => {
  fetchMock.mockImplementation(async (url: RequestInfo | URL) => String(url).startsWith('/api/assets/files/')
    ? json({}, 404) : new Response(new Uint8Array([9]), { headers: { 'Content-Type': 'image/png' } }));
  const { view } = composer();
  await edit(view, { ...MESSAGE, images: [{ path: '.cloudcli/assets/old.png' }] });
  assert.equal(view.result.current.attachedFiles[0].name, 'old.png');
  assert.ok(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/file-tree/projects/')));
});

test('原图可删除并添加新图，不会把原普通草稿图片混入重发', async () => {
  const { view, editSends } = composer();
  const draft = new File(['draft'], 'unrelated.png', { type: 'image/png' });
  await act(async () => { view.result.current.setAttachedFiles([draft]); });
  await edit(view, { ...MESSAGE, images: [{ data: PNG }, { data: PNG }] });
  const newImage = new File(['new'], 'new.png', { type: 'image/png' });
  await act(async () => { view.result.current.setAttachedFiles((files) => [files[1], newImage]); });
  await submit(view);
  assert.deepEqual(uploadFiles()[0].map((file) => file.name), ['attachment-2.png', 'new.png']);
  assert.equal(editSends()[0].options?.attachments.length, 2);
  assert.deepEqual(view.result.current.attachedFiles, [draft], '发送完成后普通草稿附件仍保留');
});

test('取消编辑恢复原普通草稿附件，纯文字编辑也不误带草稿图', async () => {
  const { view } = composer();
  const draft = new File(['draft'], 'draft.png', { type: 'image/png' });
  await act(async () => { view.result.current.setAttachedFiles([draft]); });
  await edit(view, { ...MESSAGE, images: undefined });
  assert.equal(view.result.current.attachedFiles.length, 0);
  await act(async () => { view.result.current.cancelEditMessage(); });
  assert.deepEqual(view.result.current.attachedFiles, [draft]);
});

test('附件读取中禁止重发，切到其他会话不串图，返回后恢复编辑图片', async () => {
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>((done) => { resolve = done; });
  fetchMock.mockImplementation((url: RequestInfo | URL) => String(url).startsWith('/api/assets/files/') ? pending : Promise.resolve(json([])));
  const { view, editSends } = composer();
  await act(async () => { view.result.current.beginEditMessage({ ...MESSAGE, images: [{ path: '/assets/slow.png' }] }); });
  assert.equal(view.result.current.editAttachmentsBlocked, true);
  await submit(view);
  assert.equal(editSends().length, 0);
  await act(async () => { view.rerender({ session: OTHER_SESSION }); });
  await act(async () => { resolve(new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'image/png' } })); });
  assert.equal(view.result.current.attachedFiles.length, 0);
  await act(async () => { view.rerender({ session: SESSION }); });
  await waitFor(() => assert.equal(view.result.current.attachedFiles[0]?.name, 'slow.png'));
});

test('取消后晚到的历史图片不覆盖草稿或新的编辑', async () => {
  let resolve!: (response: Response) => void;
  fetchMock.mockImplementation((url: RequestInfo | URL) => String(url).startsWith('/api/assets/files/')
    ? new Promise<Response>((done) => { resolve = done; }) : Promise.resolve(json([])));
  const { view } = composer();
  await act(async () => { view.result.current.beginEditMessage({ ...MESSAGE, images: [{ path: '/assets/slow.png' }] }); });
  await act(async () => { view.result.current.cancelEditMessage(); });
  await edit(view, { ...MESSAGE, transcriptAnchorId: 'another-anchor' });
  await act(async () => { resolve(new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'image/png' } })); });
  assert.equal(view.result.current.editingAnchorId, 'another-anchor');
  assert.deepEqual(view.result.current.attachedFiles.map((file) => file.name), ['attachment-1.png']);
});

test('读取失败不发送纯文字替换，重新点编辑可重试', async () => {
  fetchMock.mockImplementation(async () => json({}, 404));
  const { view, editSends, messages } = composer();
  const pathMessage = { ...MESSAGE, images: [{ path: '/assets/missing.png' }] };
  await act(async () => { view.result.current.beginEditMessage(pathMessage); });
  await waitFor(() => assert.ok(messages.some((message) => message.type === 'error')));
  await act(async () => { view.result.current.setInput('Keep my edited text'); });
  await submit(view);
  assert.equal(editSends().length, 0);
  assert.equal(view.result.current.input, 'Keep my edited text');
  const added = new File(['new'], 'new.png', { type: 'image/png' });
  await act(async () => { view.result.current.setAttachedFiles([added]); });
  fetchMock.mockImplementation(async () => new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'image/png' } }));
  await edit(view, pathMessage);
  assert.equal(view.result.current.attachedFiles[0].name, 'missing.png');
  assert.equal(view.result.current.input, 'Keep my edited text');
  assert.equal(view.result.current.attachedFiles[1], added);
});

test('慢速恢复原附件时预留名额，超出上限的新图片明确拒绝', async () => {
  let resolve!: () => void;
  const pending = new Promise<void>((done) => { resolve = done; });
  fetchMock.mockImplementation(async (url: RequestInfo | URL) => {
    if (String(url).startsWith('/api/assets/files/')) {
      await pending;
      return new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'image/png' } });
    }
    return json([]);
  });
  const { view } = composer();
  await act(async () => { view.result.current.beginEditMessage({ ...MESSAGE,
    images: Array.from({ length: 10 }, (_, index) => ({ path: `/assets/${index}.png` })),
  }); });
  const extra = new File(['extra'], 'extra.png', { type: 'image/png' });
  await act(async () => { view.result.current.handlePaste({ clipboardData: {
    items: [{ type: 'image/png', getAsFile: () => extra }], files: [],
  } } as never); });
  assert.equal(view.result.current.attachmentRejections[0]?.reason, 'too-many');
  await act(async () => { resolve(); });
  await waitFor(() => assert.equal(view.result.current.attachedFiles.length, 10));
});

test('上传失败及连接拒绝都保留编辑文字与原图', async () => {
  const { view } = composer(false);
  await edit(view);
  fetchMock.mockImplementation(async () => json({}, 500));
  await submit(view);
  assert.equal(view.result.current.attachedFiles.length, 1);
  assert.equal(view.result.current.editingAnchorId, 'original-anchor');
  fetchMock.mockImplementation(async () => json({ attachments: [{ path: '/assets/image.png', mimeType: 'image/png' }] }));
  await submit(view);
  assert.equal(view.result.current.attachedFiles.length, 1);
  assert.equal(view.result.current.input, MESSAGE.content);
  assert.equal(view.result.current.editingAnchorId, 'original-anchor');
});

test('上传期间取消编辑，不再发出已取消的替换请求', async () => {
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>((done) => { resolve = done; });
  const { view, editSends } = composer();
  await edit(view);
  fetchMock.mockImplementation((url: RequestInfo | URL) => String(url) === '/api/assets/files' ? pending : Promise.resolve(json([])));
  let sending!: Promise<void>;
  await act(async () => { sending = view.result.current.handleSubmit({ preventDefault() {} } as never); });
  await act(async () => { view.result.current.cancelEditMessage(); });
  await act(async () => {
    resolve(json({ attachments: [{ path: '/assets/image.png', mimeType: 'image/png' }] }));
    await sending;
  });
  assert.equal(editSends().length, 0);
});

for (const sideQuestion of [false, true]) {
  test(`B 会话${sideQuestion ? '旁问' : '普通发送'}不清除 A 的编辑和原图`, async () => {
    const { view, sent } = composer();
    await edit(view);
    const original = view.result.current.attachedFiles[0];
    await act(async () => { view.rerender({ session: OTHER_SESSION }); });
    await act(async () => { view.result.current.setInput('Other question'); });
    if (sideQuestion) await act(async () => { await view.result.current.handleSendMenuChoice('sideQuestion'); });
    else await submit(view);
    assert.ok(sent.some((frame) => frame.type === (sideQuestion ? 'chat.side_question' : 'chat.send')));
    await act(async () => { view.rerender({ session: SESSION }); });
    assert.equal(view.result.current.editingAnchorId, 'original-anchor');
    assert.deepEqual(view.result.current.attachedFiles, [original]);
    assert.equal(view.result.current.input, MESSAGE.content);
  });
}

for (const cancelDuringUpload of [false, true]) {
  test(`后台编辑${cancelDuringUpload ? '上传中取消' : '等待选择时取消'}后不能进入队列`, async () => {
    const { view } = composer(true, true);
    await edit(view);
    let resolve!: (response: Response) => void;
    if (cancelDuringUpload) fetchMock.mockImplementation((url: RequestInfo | URL) => String(url) === '/api/assets/files'
      ? new Promise<Response>((done) => { resolve = done; }) : Promise.resolve(json([])));
    let sending!: Promise<void>;
    await act(async () => { sending = cancelDuringUpload
      ? view.result.current.handleSendMenuChoice('queue')
      : view.result.current.handleSubmit({ preventDefault() {} } as never); });
    if (!cancelDuringUpload) await waitFor(() => assert.ok(view.result.current.backgroundSendPrompt));
    await act(async () => { view.result.current.cancelEditMessage(); });
    await act(async () => {
      if (cancelDuringUpload) resolve(json({ attachments: [{ path: '/assets/original.png', mimeType: 'image/png' }] }));
      else view.result.current.resolveBackgroundSendPrompt('queue');
      await sending;
    });
    assert.equal(fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith('/drafts/queued-message')
      && (init as RequestInit)?.method === 'POST').length, 0);
  });
}

for (const switched of [false, true]) {
test(`后台编辑排队失败${switched ? '切走再返回' : ''}，重试仍带原图且普通草稿不混入`, async () => {
  const { view } = composer(true, true);
  const draft = new File(['d'], 'draft.png', { type: 'image/png' });
  await act(async () => { view.result.current.setAttachedFiles([draft]); });
  await edit(view);
  const original = view.result.current.attachedFiles[0];
  const upload = fetchMock.getMockImplementation()!;
  let resolve!: (response: Response) => void;
  fetchMock.mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => String(url).endsWith('/drafts/queued-message')
    ? new Promise<Response>((done) => { resolve = done; }) : upload(url, init));
  let sending!: Promise<void>;
  await act(async () => { sending = view.result.current.handleSendMenuChoice('queue'); });
  await waitFor(() => assert.ok(resolve));
  if (switched) await act(async () => { view.rerender({ session: OTHER_SESSION }); });
  await act(async () => { resolve(json({}, 500)); await sending; });
  if (switched) await act(async () => { view.rerender({ session: SESSION }); });
  assert.equal(view.result.current.editingAnchorId, 'original-anchor');
  assert.deepEqual(view.result.current.attachedFiles, [original]);
  await act(async () => { await view.result.current.handleSendMenuChoice('send'); });
  assert.equal(uploadFiles()[1].length, 1);
  assert.deepEqual(view.result.current.attachedFiles, [draft]);
});
}

test('后台排队等待失败时取消，不复活旧编辑的文字和图片', async () => {
  const { view } = composer(true, true);
  await edit(view);
  const upload = fetchMock.getMockImplementation()!;
  let resolve!: (response: Response) => void;
  fetchMock.mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => String(url).endsWith('/drafts/queued-message')
    ? new Promise<Response>((done) => { resolve = done; }) : upload(url, init));
  let sending!: Promise<void>;
  await act(async () => { sending = view.result.current.handleSendMenuChoice('queue'); });
  await waitFor(() => assert.ok(resolve));
  await act(async () => { view.result.current.cancelEditMessage(); view.result.current.setInput('new draft'); });
  await act(async () => { resolve(json({}, 500)); await sending; });
  assert.equal(view.result.current.editingAnchorId, null);
  assert.equal(view.result.current.input, 'new draft');
  assert.equal(view.result.current.attachedFiles.length, 0);
});

for (const draftCount of [0, 10]) {
  test(`编辑上传期间新增图片转入普通草稿，已有 ${draftCount} 张时遵守上限并提示`, async () => {
    const { view } = composer();
    const drafts = Array.from({ length: draftCount }, (_, index) => new File(['d'], `draft-${index}.png`, { type: 'image/png' }));
    await act(async () => { view.result.current.setAttachedFiles(drafts); });
    await edit(view);
    let resolve!: (response: Response) => void;
    fetchMock.mockImplementation((url: RequestInfo | URL) => String(url) === '/api/assets/files'
      ? new Promise<Response>((done) => { resolve = done; }) : Promise.resolve(json([])));
    let sending!: Promise<void>;
    await act(async () => { sending = view.result.current.handleSubmit({ preventDefault() {} } as never); });
    const late = new File(['late'], 'late.png', { type: 'image/png' });
    await act(async () => { view.result.current.setAttachedFiles((files) => [...files, late]); });
    await act(async () => { resolve(json({ attachments: [{ path: '/assets/original.png', mimeType: 'image/png' }] })); await sending; });
    assert.equal(view.result.current.attachedFiles.length, draftCount === 10 ? 10 : 1);
    if (draftCount === 10) {
      assert.deepEqual(view.result.current.attachedFiles, drafts);
      assert.deepEqual(view.result.current.attachmentRejections, [{ fileName: 'late.png', reason: 'too-many' }]);
    } else assert.deepEqual(view.result.current.attachedFiles, [late]);
  });
}
