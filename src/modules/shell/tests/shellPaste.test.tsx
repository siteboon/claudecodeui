import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import type { MutableRefObject } from 'react';
import type { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import TerminalShortcutsPanel from '@/modules/shell/TerminalShortcutsPanel';
import { useShellTerminal } from '@/modules/shell/hooks/useShellTerminal';
import type { Project } from '@/shared/types';

/**
 * A paste has to reach the program as one paste (#1006). Claude Code, shells
 * and editors ask the terminal to mark pasted text (bracketed paste); text
 * sent as plain input is typed instead, and every line of it is entered on
 * its own. The terminal here is the real xterm, so what the socket is sent is
 * what a program would read.
 */

vi.mock('@/shared/context/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: true }) }));
// No GPU in the test environment; the hook falls back the same way in a browser without one.
vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class {
    constructor() {
      throw new Error('WebGL is not available');
    }
  },
}));

const PASTED = 'first line\nsecond line\r\nthird line';
const AS_ONE_PASTE = '\x1b[200~first line\rsecond line\rthird line\x1b[201~';

class FakeSocket {
  readyState = WebSocket.OPEN;
  sent: Array<{ type: string; data?: string }> = [];

  send(payload: string) {
    this.sent.push(JSON.parse(payload));
  }

  inputs() {
    return this.sent.filter((message) => message.type === 'input').map((message) => message.data);
  }
}

/** The program in the terminal turns bracketed paste on, as Claude Code does when it starts. */
const enableBracketedPaste = (terminal: Terminal) => new Promise<void>((resolve) => {
  terminal.write('\x1b[?2004h', resolve);
});

const setClipboard = (readText: (() => Promise<string>) | null) => {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: readText ? { readText } : undefined,
  });
};

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  setClipboard(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('pasting with the keyboard', () => {
  const openTerminal = async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const socket = new FakeSocket();
    const terminalRef: MutableRefObject<Terminal | null> = { current: null };
    renderHook(() => useShellTerminal({
      terminalContainerRef: { current: container },
      terminalRef,
      fitAddonRef: { current: null } as MutableRefObject<FitAddon | null>,
      wsRef: { current: socket as unknown as WebSocket },
      selectedProject: { projectId: 'p1', displayName: 'repo', fullPath: '/repo', path: '/repo' } as Project,
      minimal: false,
      isRestarting: false,
      closeSocket: () => {},
    }));
    const terminal = terminalRef.current!;
    await enableBracketedPaste(terminal);
    return { terminal, socket };
  };

  const pressPaste = (terminal: Terminal) => {
    const event = new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, bubbles: true, cancelable: true });
    terminal.textarea!.dispatchEvent(event);
    return event;
  };

  it('sends several lines as one paste, not as lines entered one by one', async () => {
    setClipboard(async () => PASTED);
    const { terminal, socket } = await openTerminal();

    await act(async () => {
      pressPaste(terminal);
    });

    expect(socket.inputs()).toEqual([AS_ONE_PASTE]);
  });

  it('leaves the paste to the browser when the page cannot read the clipboard', async () => {
    // A page served over plain HTTP has no navigator.clipboard.
    setClipboard(null);
    const { terminal, socket } = await openTerminal();

    const event = pressPaste(terminal);

    // Cancelling the key would also cancel the paste event the browser sends next.
    expect(event.defaultPrevented).toBe(false);
    // And the key itself is not typed into the program as ^V.
    expect(socket.inputs()).toEqual([]);

    // That paste event, which xterm handles itself.
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: { getData: () => PASTED } });
    terminal.textarea!.dispatchEvent(paste);

    expect(socket.inputs()).toEqual([AS_ONE_PASTE]);
  });
});

describe('the Paste button of the mobile key bar', () => {
  it('sends several lines as one paste too', async () => {
    setClipboard(async () => PASTED);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const terminal = new Terminal({ allowProposedApi: true });
    terminal.open(container);
    await enableBracketedPaste(terminal);
    // What useShellTerminal does with everything the terminal emits.
    const socket = new FakeSocket();
    terminal.onData((data) => socket.send(JSON.stringify({ type: 'input', data })));

    render(
      <TerminalShortcutsPanel
        wsRef={{ current: socket as unknown as WebSocket }}
        terminalRef={{ current: terminal }}
        isConnected
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Paste' }));
    });

    expect(socket.inputs()).toEqual([AS_ONE_PASTE]);
  });
});
