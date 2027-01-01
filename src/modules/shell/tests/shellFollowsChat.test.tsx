import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import Shell from '@/modules/shell/Shell';
import type { Project, ProjectSession } from '@/shared/types';

vi.mock('@/shared/context/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: true }) }));
vi.mock('@/modules/shell/utils/socket', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getShellWebSocketUrl: () => 'ws://localhost/shell',
}));
vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class {
    constructor() {
      throw new Error('WebGL is not available');
    }
  },
}));

type Init = { type: string; forceRestart?: boolean; isReload?: boolean };

const sockets: FakeSocket[] = [];

class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  readyState = FakeSocket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  sent: Init[] = [];

  constructor() {
    sockets.push(this);
    setTimeout(() => this.onopen?.(), 0);
  }

  send(payload: string) {
    this.sent.push(JSON.parse(payload) as Init);
  }

  close() {
    this.readyState = 3;
    this.onclose?.();
  }

  receive(frame: Record<string, unknown>) {
    act(() => this.onmessage?.({ data: JSON.stringify(frame) }));
  }
}

/** The `init` the newest of `count` sockets sent. */
const initOf = async (count: number) => {
  await waitFor(() => {
    expect(sockets).toHaveLength(count);
    expect(sockets[count - 1].sent.some((message) => message.type === 'init')).toBe(true);
  }, { timeout: 3_000 });
  return sockets[count - 1].sent.find((message) => message.type === 'init')!;
};

const openShell = async () => {
  render(
    <Shell
      selectedProject={{ projectId: 'p', displayName: 'demo', fullPath: '/demo', path: '/demo' } as unknown as Project}
      selectedSession={{ id: 's', __provider: 'claude' } as ProjectSession}
      autoConnect
    />,
  );
  await initOf(1);
};

beforeEach(() => {
  sockets.length = 0;
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('a reload the server asked for restarts the terminal and says so', async () => {
  await openShell();
  sockets[0].receive({ type: 'conversation_moved_on' });

  expect(await initOf(2)).toMatchObject({ forceRestart: true, isReload: true });
});

test('the Restart button is no reload, also after one', async () => {
  await openShell();
  sockets[0].receive({ type: 'conversation_moved_on' });
  await initOf(2);
  await waitFor(() => expect(screen.getByTitle('Restart Shell')).toHaveProperty('disabled', false));
  fireEvent.click(screen.getByTitle('Restart Shell'));

  expect(await initOf(3)).toMatchObject({ forceRestart: true, isReload: false });
});

test('the notice shows only while Chat works on the conversation', async () => {
  await openShell();
  expect(screen.queryByRole('status')).toBeNull();

  sockets[0].receive({ type: 'chat_working', working: true });
  expect(screen.getByRole('status').textContent).toContain('working on this conversation in Chat');

  sockets[0].receive({ type: 'chat_working', working: false });
  expect(screen.queryByRole('status')).toBeNull();
});
