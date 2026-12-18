import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { CodeEditorFile } from '@/shared/types';

/**
 * A binary file opened from a chat link has nothing to render. The viewer now
 * asks the server host's file manager to select it, so the user can open it in
 * its native application instead of downloading a second copy.
 */

type RevealResponse = {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
};

const revealFile = vi.fn<(projectId: string, filePath: string) => Promise<RevealResponse>>(
  async () => ({
    ok: true,
    status: 200,
    json: async () => ({ success: true, path: '/repo/out/报告.docx', confirmed: true }),
  }),
);

vi.mock('@/shared/api', () => ({
  api: {
    readFile: vi.fn(),
    saveFile: vi.fn(),
    readFileBlob: vi.fn(),
    revealFile,
  },
  // Mirrors the real helper's contract: a failed envelope throws, which is the
  // path the viewer turns into its inline error.
  readApiJson: async (response: { ok: boolean; status: number; json: () => Promise<unknown> }) => {
    const data = await response.json() as { success?: boolean };
    if (!response.ok || data.success === false) {
      throw new Error('Request failed');
    }
    return data;
  },
}));

vi.mock('@/shared/context/ThemeContext', () => ({
  useTheme: () => ({ isDarkMode: false, toggleDarkMode: () => undefined }),
}));

const { default: CodeEditor } = await import('@/modules/code-editor/CodeEditor');

const file: CodeEditorFile = {
  name: '报告.docx',
  path: '/repo/out/报告.docx',
  projectId: 'p1',
};

const renderViewer = () => render(<CodeEditor file={file} onClose={vi.fn()} />);

// The header icon comes first in the DOM; the labelled button in the body last.
const findRevealButtons = () => screen.findAllByRole('button', { name: 'Show in file explorer' });
const findBodyRevealButton = async () => (await findRevealButtons()).at(-1)!;

beforeEach(() => {
  revealFile.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

test('the binary viewer reveals the file in the host file manager', async () => {
  renderViewer();

  await act(async () => {
    fireEvent.click(await findBodyRevealButton());
  });

  await waitFor(() => assert.deepEqual(revealFile.mock.calls, [['p1', file.path]]));
});

test('the header offers the same reveal action', async () => {
  renderViewer();

  const buttons = await findRevealButtons();
  assert.equal(buttons.length, 2);
  await act(async () => {
    fireEvent.click(buttons[0]);
  });

  await waitFor(() => assert.deepEqual(revealFile.mock.calls, [['p1', file.path]]));
});

test('a failed reveal is reported and can be retried', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  revealFile.mockResolvedValueOnce({
    ok: false,
    status: 500,
    json: async () => ({ error: 'Could not open the file manager on the CloudCLI host' }),
  });
  renderViewer();

  await act(async () => {
    fireEvent.click(await findBodyRevealButton());
  });

  assert.match((await screen.findByRole('alert')).textContent ?? '', /Could not open the file manager/);

  await act(async () => {
    fireEvent.click(await findBodyRevealButton());
  });

  await waitFor(() => assert.equal(revealFile.mock.calls.length, 2));
  assert.equal(screen.queryByRole('alert'), null);
});

test('a launch that never reported back is shown as unconfirmed, not success', async () => {
  revealFile.mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: async () => ({ success: true, path: file.path, confirmed: false }),
  });
  renderViewer();

  await act(async () => {
    fireEvent.click(await findBodyRevealButton());
  });

  // The launcher may still be opening the file manager, so the viewer must not
  // stay silent and imply that the reveal was confirmed.
  assert.match((await screen.findByRole('alert')).textContent ?? '', /did not report back/);
});
