import assert from 'node:assert/strict';

import { render, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import type { ChatMessage } from '@/shared/types';
import StepPreviews from '@/modules/chat/transcript/StepPreviews';
import { MarkdownWorkspaceContext } from '@/modules/chat/context/MarkdownWorkspaceContext';
import { findStepFiles } from '@/modules/chat/utils/referencedImages';

const readFileBlob = vi.fn();
vi.mock('@/shared/api', () => ({
  api: {
    readFileBlob: (...args: unknown[]) => readFileBlob(...args),
  },
}));
vi.mock('@/modules/command-palette', () => ({ usePaletteOps: () => ({ openFileInEditor: vi.fn() }) }));

URL.createObjectURL = vi.fn(() => 'blob:image');
URL.revokeObjectURL = vi.fn();

beforeEach(() => {
  readFileBlob.mockReset();
  readFileBlob.mockResolvedValue({ ok: true, blob: async () => new Blob(['png']) });
});

const timestamp = '2027-01-02T10:00:00Z';
const thinking = (content: string): ChatMessage => ({ type: 'assistant', isThinking: true, content, timestamp });
const call = (toolName: string, input: unknown, content: string | null = 'done', isError = false): ChatMessage => ({
  type: 'assistant',
  isToolUse: true,
  toolName,
  toolInput: JSON.stringify(input),
  toolResult: content === null ? null : { content, isError },
  timestamp,
});

const show = (messages: ChatMessage[], settings: { showImagePreviews?: boolean; showStepPreviews?: boolean }) => render(
  <MarkdownWorkspaceContext.Provider value={{ projectId: 'project-1', ...settings }}>
    <StepPreviews messages={messages} />
  </MarkdownWorkspaceContext.Provider>,
);

test('finds what the steps opened, wrote, returned and named, each once', () => {
  assert.deepEqual(findStepFiles([
    thinking('The edge in `/r/angle.png` is off, as in /r/spin.mp4.'),
    call('Read', { file_path: '/r/angle.png' }),
    call('Read', { file_path: '/r/with space.PNG' }),
    call('Read', { file_path: '/r/manual.pdf' }),
    call('Write', { file_path: '/r/logo.svg', content: '<svg/>' }),
    call('view_image', { path: '/r/codex.webp' }),
    call('mcp__playwright__browser_take_screenshot', { scale: 'css' }, JSON.stringify([
      { type: 'text', text: '### Result\n- [Screenshot of viewport](.playwright-mcp/page.png)' },
      { type: 'text', text: '[Image: source: /s/tool-results/blob-1.png]' },
    ])),
  ]), {
    images: ['/r/angle.png', '/r/with space.PNG', '/r/logo.svg', '/r/codex.webp', '/s/tool-results/blob-1.png'],
    media: [{ path: '/r/spin.mp4', kind: 'video' }, { path: '/r/manual.pdf', kind: 'pdf' }],
  });
});

test('leaves out source files, shell commands and calls that failed or still run', () => {
  assert.deepEqual(findStepFiles([
    call('Read', { file_path: '/r/app.ts' }),
    call('Bash', { command: 'cp /r/a.png /r/b.png' }, '/r/b.png'),
    call('Read', { file_path: '/r/gone.png' }, 'File does not exist.', true),
    call('Write', { file_path: '/r/soon.svg' }, null),
    { type: 'assistant', content: 'An answer with /r/answer.png', timestamp },
  ]), { images: [], media: [] });
});

test('shows small thumbnails only when its own setting is on', async () => {
  const messages = [call('Read', { file_path: '/r/angle.png' })];
  assert.equal(show(messages, { showImagePreviews: true }).container.innerHTML, '');
  assert.equal(readFileBlob.mock.calls.length, 0);

  const { findByRole } = show(messages, { showStepPreviews: true });
  const button = await findByRole('button', { name: /angle\.png|expandImage/ });
  await waitFor(() => assert.ok(button.querySelector('img')));
  assert.match(button.className, /h-20 w-20/);
});
