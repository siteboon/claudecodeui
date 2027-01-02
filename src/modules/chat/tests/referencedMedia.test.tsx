import assert from 'node:assert/strict';

import { fireEvent, render, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import ReferencedMedia from '@/modules/chat/transcript/ReferencedMedia';
import { MarkdownWorkspaceContext } from '@/modules/chat/context/MarkdownWorkspaceContext';
import { findReferencedImages, findReferencedMedia } from '@/modules/chat/utils/referencedImages';

const readFileBlob = vi.fn();
vi.mock('@/shared/api', () => ({
  api: { readFileBlob: (...args: unknown[]) => readFileBlob(...args) },
}));
const openFileInEditor = vi.fn();
vi.mock('@/modules/command-palette', () => ({ usePaletteOps: () => ({ openFileInEditor }) }));

URL.createObjectURL = vi.fn(() => 'blob:media');
URL.revokeObjectURL = vi.fn();

beforeEach(() => {
  openFileInEditor.mockReset();
  readFileBlob.mockReset();
  readFileBlob.mockResolvedValue({ ok: true, blob: async () => new Blob(['media']) });
});

const renderReply = (content: string, showImagePreviews = true) => render(
  <MarkdownWorkspaceContext.Provider value={{ projectId: 'project-1', showImagePreviews }}>
    <ReferencedMedia content={content} />
  </MarkdownWorkspaceContext.Provider>,
);

test('tells videos, recordings and documents apart from images', () => {
  const reply = '`/r/clip.MP4` [talk](notes/talk.mp3) ~/docs/manual.pdf `/r/a.png` notes.pdf';
  assert.deepEqual(findReferencedMedia(reply), [
    { path: '/r/clip.MP4', kind: 'video' },
    { path: 'notes/talk.mp3', kind: 'audio' },
    { path: '~/docs/manual.pdf', kind: 'pdf' },
  ]);
  assert.deepEqual(findReferencedImages(reply), ['/r/a.png']);
});

test('a video is downloaded only when tapped, and the first look is hung up on', async () => {
  const { findByRole, container } = renderReply('`/r/clip.mp4`');
  const card = await findByRole('button');
  assert.equal(readFileBlob.mock.calls.length, 1);
  assert.equal(readFileBlob.mock.calls[0][2].signal.aborted, true);

  fireEvent.click(card);
  await waitFor(() => assert.equal(container.querySelector('video')?.getAttribute('src'), 'blob:media'));
  assert.equal(readFileBlob.mock.calls.length, 2);
});

test('a PDF opens in the file viewer', async () => {
  const { findByRole } = renderReply('`~/docs/manual.pdf`');
  fireEvent.click(await findByRole('button'));
  assert.deepEqual(openFileInEditor.mock.calls, [['~/docs/manual.pdf']]);
});

test('a failed download says so and can be tried again', async () => {
  const { findByRole, container } = renderReply('`/r/talk.mp3`');
  const card = await findByRole('button');
  readFileBlob.mockRejectedValueOnce(new Error('offline'));
  fireEvent.click(card);
  await waitFor(() => assert.match(card.textContent ?? '', /mediaLoadFailed|Could not load/));
  fireEvent.click(card);
  await waitFor(() => assert.ok(container.querySelector('audio')));
});

test('a missing file leaves nothing, and the setting turns the cards off', async () => {
  readFileBlob.mockResolvedValue({ ok: false });
  const { getByTestId } = renderReply('`/r/gone.mp4`');
  await waitFor(() => assert.equal(getByTestId('referenced-media').childElementCount, 0));
  assert.equal(readFileBlob.mock.calls.length, 1);
  assert.equal(renderReply('`/r/clip.mp4`', false).container.childElementCount, 0);
});
