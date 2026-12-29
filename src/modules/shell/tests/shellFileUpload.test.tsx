// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Terminal } from '@xterm/xterm';

import ShellFileUploadButton from '@/modules/shell/ShellFileUploadButton';
import { api } from '@/shared/api';
import { TERMINAL_INIT_DELAY_MS } from '@/shared/constants';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const openSocket = () => ({ readyState: WebSocket.OPEN as number }) as WebSocket;

const button = (sessionId: string | null, refs: Pick<Parameters<typeof ShellFileUploadButton>[0], 'wsRef' | 'terminalRef'>) => (
  <ShellFileUploadButton {...refs} sessionId={sessionId} isConnected className="" iconClassName="" />
);

function setup() {
  const terminal = { paste: vi.fn(), focus: vi.fn() };
  const terminalRef = { current: terminal as unknown as Terminal | null };
  const wsRef = { current: openSocket() as WebSocket | null };
  const { container, rerender } = render(button('s1', { wsRef, terminalRef }));
  const pick = (files = [new File(['x'], 'notes.pdf', { type: 'application/pdf' })]) =>
    fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, { target: { files } });
  const switchSession = () => rerender(button('s2', { wsRef, terminalRef }));
  return { terminal, terminalRef, wsRef, pick, switchSession };
}

function deferUpload() {
  let resolve!: (response: Response) => void;
  vi.spyOn(api.assets, 'uploadFilesWithProgress').mockReturnValue(new Promise((done) => (resolve = done)));
  return () => resolve(json({ attachments: [{ path: '/a/1.pdf' }] }));
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('ShellFileUploadButton', () => {
  it('pastes each stored path, escaped and without submitting', async () => {
    const paths = ['/a/1.png', '/my home/$x/2.pdf', 'C:/Users/J Doe/3.txt', "C:/Users/$O'Brien/4.txt", '//server/J Doe/5.txt'];
    const upload = vi
      .spyOn(api.assets, 'uploadFilesWithProgress')
      .mockResolvedValue(json({ attachments: paths.map((path) => ({ path })) }));
    const { terminal, pick } = setup();

    pick();

    await waitFor(() => expect(terminal.focus).toHaveBeenCalled());
    expect(terminal.paste.mock.calls.flat().filter((text) => text !== ' ')).toEqual([
      '/a/1.png',
      '/my\\ home/\\$x/2.pdf',
      "'C:/Users/J Doe/3.txt'",
      "'C:/Users/$O''Brien/4.txt'",
      "'//server/J Doe/5.txt'",
    ]);
    expect((upload.mock.calls[0][0].get('files') as File).name).toBe('notes.pdf');
  });

  it('shows the upload progress and then completion', async () => {
    let report!: (percent: number) => void;
    let resolve!: (response: Response) => void;
    vi.spyOn(api.assets, 'uploadFilesWithProgress').mockImplementation((_data, onProgress) => {
      report = onProgress;
      return new Promise((done) => (resolve = done));
    });
    const { pick } = setup();

    pick();
    act(() => report(40));

    expect(screen.getByRole('progressbar', { name: 'notes.pdf' }).getAttribute('aria-valuenow')).toBe('40');
    const status = screen.getByRole('status');
    expect(status.textContent).toContain('notes.pdf');
    // A live region: each percentage step would be announced.
    expect(within(status).getByText('40%').getAttribute('aria-hidden')).toBe('true');
    // It covers controls on a phone.
    expect(status.className).toContain('pointer-events-none');
    resolve(json({ attachments: [{ path: '/a/1.pdf' }] }));
    await waitFor(() => expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('100'));
    expect(screen.getByRole('status').textContent).toContain('terminalShortcuts.uploadFileDone');
  });

  it('shows the server error and types nothing', async () => {
    vi.spyOn(api.assets, 'uploadFilesWithProgress').mockResolvedValue(json({ error: 'too large' }, 413));
    const { terminal, pick } = setup();

    pick();

    expect((await screen.findByRole('alert')).textContent).toContain('too large');
    expect(terminal.paste).not.toHaveBeenCalled();
  });

  it('shows a path with a line break instead of typing it', async () => {
    // Outside bracketed paste the break would act as Enter.
    vi.spyOn(api.assets, 'uploadFilesWithProgress').mockResolvedValue(json({ attachments: [{ path: '/a\nb/1.pdf' }] }));
    const { terminal, pick } = setup();

    pick();

    expect((await screen.findByRole('alert')).textContent).toContain('terminalShortcuts.uploadFileNotInserted');
    expect(terminal.paste).not.toHaveBeenCalled();
  });

  it('refuses files over the limits without uploading them', async () => {
    const upload = vi.spyOn(api.assets, 'uploadFilesWithProgress');
    const { pick } = setup();
    const large = new File(['x'], 'video.mp4');
    Object.defineProperty(large, 'size', { value: 10 * 1024 * 1024 + 1 });

    pick([new File(['x'], 'notes.pdf'), large]);
    expect((await screen.findByRole('alert')).textContent).toContain('video.mp4 chat:input.attachmentRejected.tooLarge');

    pick(Array.from({ length: 11 }, (_, index) => new File(['x'], `${index}.txt`)));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain('10.txt chat:input.attachmentRejected.tooMany'),
    );
    expect(upload).not.toHaveBeenCalled();
  });

  it('inserts the path after the shell reconnected to the same session during the upload', async () => {
    vi.useFakeTimers();
    const finish = deferUpload();
    const { terminal, wsRef, pick } = setup();

    pick();
    Object.assign(wsRef.current!, { readyState: WebSocket.CLOSED });
    finish();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    wsRef.current = openSocket();
    // The server ignores input until the new socket has sent its `init`.
    await act(() => vi.advanceTimersByTimeAsync(TERMINAL_INIT_DELAY_MS));
    expect(terminal.paste).not.toHaveBeenCalled();

    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(terminal.paste).toHaveBeenCalledWith('/a/1.pdf');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['the terminal was replaced', (s: ReturnType<typeof setup>) => (s.terminalRef.current = null)],
    [
      'the session changed',
      (s: ReturnType<typeof setup>) => {
        s.wsRef.current = openSocket();
        s.switchSession();
      },
    ],
    [
      'the connection closed',
      (s: ReturnType<typeof setup>) => Object.assign(s.wsRef.current!, { readyState: WebSocket.CLOSED }),
    ],
  ])('shows the path instead of typing it when %s during the upload', async (_name, change) => {
    vi.useFakeTimers();
    const finish = deferUpload();
    const shell = setup();

    shell.pick();
    change(shell);
    finish();
    await act(() => vi.advanceTimersByTimeAsync(60_000));

    // Still there after a minute: the path is written nowhere else.
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('terminalShortcuts.uploadFileNotInserted');
    expect(alert.textContent).toContain('/a/1.pdf');
    expect(shell.terminal.paste).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'common:buttons.close' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
