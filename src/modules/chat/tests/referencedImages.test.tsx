import assert from 'node:assert/strict';

import { fireEvent, render, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import ReferencedImages from '@/modules/chat/transcript/ReferencedImages';
import { MarkdownWorkspaceContext } from '@/modules/chat/context/MarkdownWorkspaceContext';
import { findReferencedImages } from '@/modules/chat/utils/referencedImages';

const readFileBlob = vi.fn();
vi.mock('@/shared/api', () => ({
  api: {
    readFileBlob: (...args: unknown[]) => readFileBlob(...args),
  },
}));

let nextUrl = 0;
URL.createObjectURL = vi.fn(() => `blob:image-${nextUrl++}`);
URL.revokeObjectURL = vi.fn();

const ok = { ok: true, blob: async () => new Blob(['png']) };

beforeEach(() => {
  nextUrl = 0;
  readFileBlob.mockReset();
  readFileBlob.mockResolvedValue(ok);
});

const renderReply = (content: string, showImagePreviews = true) => render(
  <MarkdownWorkspaceContext.Provider value={{ projectId: 'project-1', showImagePreviews }}>
    <ReferencedImages content={content} />
  </MarkdownWorkspaceContext.Provider>,
);

test('finds links, code spans, bare paths and paths in a code block, in order and once', () => {
  const reply = [
    'Render: [angle](/home/me/renders/angle.png), again `/home/me/renders/angle.png`.',
    'Also `~/shots/a b.webp` and /tmp/run-1/ov.JPG.',
    '```', './out/last.svg:12', '```',
    '[мапа](docs/%D0%BC%D0%B0%D0%BF%D0%B0.png "title") and file:///tmp/f.gif',
  ].join('\n');
  assert.deepEqual(findReferencedImages(reply), [
    '/home/me/renders/angle.png',
    '~/shots/a b.webp',
    '/tmp/run-1/ov.JPG',
    './out/last.svg',
    'docs/мапа.png',
    '/tmp/f.gif',
  ]);
});

test('leaves out web images, embeds, globs, other files and bare names', () => {
  const reply = 'https://example.com/a.png ![x](shots/in-place.png) `out/*.png` src/app.ts `logo.png` a/b.png.bak .png';
  assert.deepEqual(findReferencedImages(reply), []);
});

test('a command in a code span gives its paths one by one', () => {
  assert.deepEqual(findReferencedImages('`cp out/a.png /srv/b.png`'), ['out/a.png', '/srv/b.png']);
});

test('thumbnails open a viewer that steps through the images', async () => {
  const { findAllByRole, getByRole, queryByRole } = renderReply('`/r/one.png` `/r/two.png`');
  await waitFor(async () => assert.equal((await findAllByRole('img')).length, 2));
  assert.deepEqual(readFileBlob.mock.calls.map((call) => call.slice(0, 2)), [
    ['project-1', '/r/one.png'],
    ['project-1', '/r/two.png'],
  ]);

  fireEvent.click((await findAllByRole('button'))[0]);
  assert.equal(getByRole('dialog').getAttribute('aria-label'), 'one.png');
  fireEvent.keyDown(document, { key: 'ArrowRight' });
  assert.equal(getByRole('dialog').getAttribute('aria-label'), 'two.png');
  // The last image: nowhere further to go.
  fireEvent.keyDown(document, { key: 'ArrowRight' });
  assert.equal(getByRole('dialog').getAttribute('aria-label'), 'two.png');
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(queryByRole('dialog'), null);
});

test('a file that cannot be read leaves nothing behind', async () => {
  readFileBlob.mockResolvedValue({ ok: false });
  const { getByTestId } = renderReply('`/r/gone.png`');
  await waitFor(() => assert.equal(getByTestId('referenced-images').childElementCount, 0));
});

test('many images are folded and only the visible ones are requested', async () => {
  const { findByText, findAllByRole } = renderReply(Array.from({ length: 11 }, (_, i) => `/r/${i}.png`).join(' '));
  const more = await findByText('+3');
  assert.equal(readFileBlob.mock.calls.length, 8);
  fireEvent.click(more);
  await waitFor(async () => assert.equal((await findAllByRole('img')).length, 11));
});

test('the setting turns previews off without requesting anything', () => {
  const { container } = renderReply('`/r/one.png`', false);
  assert.equal(container.childElementCount, 0);
  assert.equal(readFileBlob.mock.calls.length, 0);
});
