import assert from 'node:assert/strict';

import { fireEvent, render, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import { Markdown } from '@/modules/chat/transcript/Markdown';
import { MarkdownWorkspaceContext } from '@/modules/chat/context/MarkdownWorkspaceContext';

const readFileBlob = vi.fn();
vi.mock('@/shared/api', () => ({
  api: {
    readFileBlob: (...args: unknown[]) => readFileBlob(...args),
  },
}));

/**
 * Chat markdown that references an image by workspace path has to be fetched
 * through the authenticated files route: a bare <img src="imagenes/x.png">
 * resolves against the web origin and 404s. Web URLs never go through that
 * route; they stay links until the reader asks for a preview.
 */

const OBJECT_URL = 'blob:mock-image';
// jsdom has no object URLs at all, so these are stubbed for the whole file
// rather than restored per test: React's unmount cleanup, which revokes the
// URL, runs from the setup file's afterEach after this file's hooks.
const createObjectURL = vi.fn(() => OBJECT_URL);
const revokeObjectURL = vi.fn();
URL.createObjectURL = createObjectURL;
URL.revokeObjectURL = revokeObjectURL;

beforeEach(() => {
  readFileBlob.mockReset();
  createObjectURL.mockClear();
  revokeObjectURL.mockClear();
});

const renderInProject = (markdown: string, projectId: string | null = 'project-1') =>
  render(
    <MarkdownWorkspaceContext.Provider value={{ projectId }}>
      <Markdown>{markdown}</Markdown>
    </MarkdownWorkspaceContext.Provider>,
  );

test('a workspace image path is fetched through the project files route and shown as a blob', async () => {
  readFileBlob.mockResolvedValue({ ok: true, blob: async () => new Blob(['png']) });

  const { findByRole } = renderInProject('Aquí la tienes:\n\n![gato naranja](imagenes/gato.png)\n');

  const img = (await findByRole('img')) as HTMLImageElement;
  assert.equal(img.getAttribute('src'), OBJECT_URL);
  assert.equal(img.alt, 'gato naranja');
  assert.equal(readFileBlob.mock.calls.length, 1);
  assert.deepEqual(readFileBlob.mock.calls[0].slice(0, 2), ['project-1', 'imagenes/gato.png']);
});

test('a leading ./ is dropped before asking the server', async () => {
  readFileBlob.mockResolvedValue({ ok: true, blob: async () => new Blob(['png']) });

  const { findByRole } = renderInProject('![captura](./out/captura.png)');

  await findByRole('img');
  assert.equal(readFileBlob.mock.calls[0][1], 'out/captura.png');
});

test('web URLs never go through the files route and stay readable as links', () => {
  const { getByRole } = renderInProject('![logo](https://example.com/logo.png)');

  const link = getByRole('link') as HTMLAnchorElement;
  assert.equal(link.getAttribute('href'), 'https://example.com/logo.png');
  assert.equal(readFileBlob.mock.calls.length, 0);
});

test('a missing file falls back to the alt text instead of a broken image', async () => {
  readFileBlob.mockResolvedValue({ ok: false, blob: async () => new Blob() });

  const { findByText, queryByRole } = renderInProject('![gato](imagenes/nada.png)');

  await findByText('gato');
  assert.equal(queryByRole('img'), null);
});

test('without a project the path cannot be resolved and the alt text is shown', async () => {
  const { findByText } = renderInProject('![gato](imagenes/gato.png)', null);

  await findByText('gato');
  assert.equal(readFileBlob.mock.calls.length, 0);
});

test('the image is revoked when the markdown unmounts', async () => {
  readFileBlob.mockResolvedValue({ ok: true, blob: async () => new Blob(['png']) });

  const { findByRole, unmount } = renderInProject('![gato](imagenes/gato.png)');
  await findByRole('img');
  unmount();

  await waitFor(() => assert.equal(revokeObjectURL.mock.calls[0]?.[0], OBJECT_URL));
});

/**
 * A resumed session mounts whole pages of history at once, and the browser
 * starts a request for every <img> in that page. Remote images are therefore
 * links until the reader asks for the preview, so replaying a conversation
 * never fetches the images it mentions.
 */
const REMOTE_HISTORY = Array.from(
  { length: 12 },
  (_, index) =>
    `Generated image ${index + 1}:\n\n![generated image ${index + 1}](https://images.example.com/generated-${index + 1}.png)`,
).join('\n\n');

test('a history of remote image links mounts no image until the reader asks', () => {
  const { container, getAllByRole, getByText } = renderInProject(REMOTE_HISTORY);

  // Any <img>, hidden or not, starts a request in a browser; assert the element
  // is absent rather than merely out of the accessibility tree.
  assert.equal(container.querySelectorAll('img').length, 0);
  const links = getAllByRole('link');
  assert.equal(links.length, 12);
  assert.equal(links[0].getAttribute('href'), 'https://images.example.com/generated-1.png');
  assert.equal(links[11].getAttribute('href'), 'https://images.example.com/generated-12.png');
  assert.equal(readFileBlob.mock.calls.length, 0);
  assert.ok(getByText('generated image 1'));
});

test('a remote image link shows the preview in place when the reader clicks it', async () => {
  const { findByRole, getByRole, queryAllByRole } = renderInProject(
    '![generated gato](https://images.example.com/gato.png)',
  );

  // fireEvent.click returns false only when the default was prevented, which is
  // what keeps the click from opening the image in a new tab.
  assert.equal(fireEvent.click(getByRole('link')), false);

  const img = (await findByRole('img')) as HTMLImageElement;
  assert.equal(img.getAttribute('src'), 'https://images.example.com/gato.png');
  assert.equal(queryAllByRole('link').length, 0);
  assert.equal(readFileBlob.mock.calls.length, 0);
  // The link is gone, so focus has to land on the preview it opened.
  assert.equal(document.activeElement, img.closest('button'));
});
