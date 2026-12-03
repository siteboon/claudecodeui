// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Terminal } from '@xterm/xterm';

import ShellImageUploadButton from '@/modules/shell/ShellImageUploadButton';
import { api } from '@/shared/api';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function setup() {
  const terminal = { paste: vi.fn(), focus: vi.fn() };
  const terminalRef = { current: terminal as unknown as Terminal | null };
  const { container } = render(
    <ShellImageUploadButton terminalRef={terminalRef} isConnected className="" iconClassName="" />,
  );
  const pick = () =>
    fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [new File(['x'], 'shot.png', { type: 'image/png' })] },
    });
  return { terminal, terminalRef, pick };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ShellImageUploadButton', () => {
  it('pastes each stored path without submitting', async () => {
    const upload = vi
      .spyOn(api.assets, 'uploadImages')
      .mockResolvedValue(json({ images: [{ path: '/a/1.png' }, { path: '/my home/2.png' }] }));
    const { terminal, pick } = setup();

    pick();

    await waitFor(() => expect(terminal.focus).toHaveBeenCalled());
    expect(terminal.paste.mock.calls.flat()).toEqual(['/a/1.png', ' ', '"/my home/2.png"', ' ']);
    expect((upload.mock.calls[0][0].get('images') as File).name).toBe('shot.png');
  });

  it('shows the server error and types nothing', async () => {
    vi.spyOn(api.assets, 'uploadImages').mockResolvedValue(json({ error: 'too large' }, 413));
    const { terminal, pick } = setup();

    pick();

    expect((await screen.findByRole('alert')).textContent).toContain('too large');
    expect(terminal.paste).not.toHaveBeenCalled();
  });

  it('types nothing into a terminal that was replaced during the upload', async () => {
    let resolve!: (response: Response) => void;
    vi.spyOn(api.assets, 'uploadImages').mockReturnValue(new Promise((done) => (resolve = done)));
    const { terminal, terminalRef, pick } = setup();

    pick();
    terminalRef.current = null;
    resolve(json({ images: [{ path: '/a/1.png' }] }));

    await waitFor(() => expect((screen.getByRole('button') as HTMLButtonElement).disabled).toBe(false));
    expect(terminal.paste).not.toHaveBeenCalled();
  });
});
