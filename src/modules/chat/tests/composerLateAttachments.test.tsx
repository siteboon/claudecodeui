import assert from 'node:assert/strict';

import { useLayoutEffect, useRef, useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { resetChatDrafts } from '@/shared/chatDrafts';
import type { Project, ProjectSession } from '@/shared/types';

const PROJECT: Project = { projectId: 'late-files', displayName: 'Late files', fullPath: '/tmp/late-files' };
let latest: ReturnType<typeof useChatComposerState>;
let creates: Array<(response: Response) => void>;
const response = (body: unknown) => new Response(JSON.stringify(body), {
  status: 200, headers: { 'Content-Type': 'application/json' },
});

/** Drives the real picker/dropzone and the workspace's generation-aware session binding. */
function Harness({ initialSession = null }: { initialSession?: ProjectSession | null }) {
  const [session, setSession] = useState(initialSession);
  const [generation, setGeneration] = useState(0);
  const generationRef = useRef(generation);
  useLayoutEffect(() => { generationRef.current = generation; }, [generation]);
  const composer = useChatComposerState({
    selectedProject: PROJECT, selectedSession: session, currentSessionId: session?.id ?? null,
    newSessionTrigger: generation, provider: 'claude', permissionMode: 'default',
    cyclePermissionMode: () => {}, resolvePermissionModeForProvider: () => 'default',
    currentProviderModel: 'test-model', currentProviderEffort: 'medium',
    isLoading: false, canAbortSession: false, tokenBudget: null,
    sendMessage: () => true, scrollToBottom: () => {}, addMessage: () => {},
    setIsUserScrolledUp: () => {}, setPendingPermissionRequests: () => {},
    onSessionEstablished: (id, context) => {
      if (context.newSessionTrigger === generationRef.current) setSession({ id });
    },
  });
  useLayoutEffect(() => { latest = composer; });
  return <>
    <div data-testid="dropzone" {...composer.getRootProps()}><input {...composer.getInputProps()} /></div>
    <button onClick={() => { setSession(null); setGeneration((value) => value + 1); }}>New chat</button>
    <button onClick={() => setSession({ id: 'allocated' })}>Open allocated</button>
    <button onClick={() => setSession({ id: 'other' })}>Open other</button>
  </>;
}

const names = () => latest.attachedFiles.map((file) => file.name);
const paste = (name: string) => act(() => latest.handlePaste({ clipboardData: {
  items: [{ type: 'image/png', getAsFile: () => new File(['png'], name, { type: 'image/png' }) }], files: [],
} } as never));
const startSend = async () => {
  act(() => latest.setInput('first message'));
  await act(async () => { void latest.handleSubmit({ preventDefault() {} } as never); });
  await waitFor(() => assert.equal(creates.length, 1));
};
const allocate = async () => {
  await act(async () => { creates.shift()!(response({ data: { sessionId: 'allocated', sessionName: 'Files' } })); });
};

/** A real FileSystem directory entry whose asynchronous read is controlled by the test. */
const startDirectoryDrop = async (name: string) => {
  let release: (() => void) | undefined;
  let read = false;
  const file = new File(['png'], name, { type: 'image/png' });
  const entry = { isDirectory: true, fullPath: '/folder', createReader: () => ({
    readEntries: (callback: (entries: unknown[]) => void) => {
      if (read) { callback([]); return; }
      read = true;
      release = () => callback([{ isDirectory: false, isFile: true, fullPath: `/folder/${name}`,
        file: (callback: (file: File) => void) => callback(file) }]);
    },
  }) };
  await act(async () => { fireEvent.drop(screen.getByTestId('dropzone'), { dataTransfer: {
    items: [{ kind: 'file', type: 'image/png', getAsFile: () => file, webkitGetAsEntry: () => entry }],
    files: [file], types: ['Files'],
  } }); });
  await waitFor(() => assert.ok(release));
  return async () => { await act(async () => release!()); };
};

beforeEach(() => {
  creates = [];
  resetChatDrafts();
  vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url).includes('/api/providers/sessions') && init?.method === 'POST') {
      return new Promise<Response>((resolve) => creates.push(resolve));
    }
    if (String(url).includes('/api/assets/files') && init?.method === 'POST') {
      return Promise.resolve(response({ attachments: [{ id: 'asset-1' }] }));
    }
    return Promise.resolve(response([]));
  }));
});
afterEach(() => { vi.unstubAllGlobals(); resetChatDrafts(); });

test('late pasted files remain visible after the first send allocates its session', async () => {
  render(<Harness />);
  paste('sent.png');
  await startSend();
  paste('late.png');
  await allocate();
  assert.deepEqual(names(), ['late.png']);
  fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
  assert.deepEqual(names(), []);
});

test('a directory finishing after session allocation follows the original conversation', async () => {
  render(<Harness />);
  const finishDrop = await startDirectoryDrop('directory.png');
  await startSend();
  await allocate();
  await finishDrop();
  assert.deepEqual(names(), ['directory.png']);
  fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
  assert.deepEqual(names(), []);
});

test('an older allocation cannot take attachments from a newer New chat click', async () => {
  render(<Harness />);
  await startSend();
  fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
  paste('new-draft.png');
  await allocate();
  assert.deepEqual(names(), ['new-draft.png']);
  fireEvent.click(screen.getByRole('button', { name: 'Open allocated' }));
  assert.deepEqual(names(), []);
});

test('overlapping asynchronous drops each keep their own conversation', async () => {
  render(<Harness initialSession={{ id: 'allocated' }} />);
  const finishFirst = await startDirectoryDrop('first.png');
  fireEvent.click(screen.getByRole('button', { name: 'Open other' }));
  const finishSecond = await startDirectoryDrop('second.png');
  await finishFirst();
  await finishSecond();
  assert.deepEqual(names(), ['second.png']);
  fireEvent.click(screen.getByRole('button', { name: 'Open allocated' }));
  assert.deepEqual(names(), ['first.png']);
});
