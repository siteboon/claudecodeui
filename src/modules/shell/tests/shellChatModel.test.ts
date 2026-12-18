import { act, renderHook } from '@testing-library/react';
import type { MutableRefObject } from 'react';
import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useShellConnection } from '@/modules/shell/hooks/useShellConnection';
import { TERMINAL_INIT_DELAY_MS } from '@/shared/constants';
import type { Project, ProjectSession } from '@/shared/types';
import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';

/**
 * The Shell tab starts the Claude CLI on the model picked in the chat composer
 * (#1833). The client sends that model in the init frame; the server decides
 * whether a launch uses it.
 */

// Only the URL builder is stubbed: it reads a stored auth token and would bail
// before a socket is ever constructed.
vi.mock('@/modules/shell/utils/socket', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getShellWebSocketUrl: () => 'ws://localhost/shell',
}));

class FakeSocket {
  static OPEN = 1;
  static last: FakeSocket | null = null;

  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];

  constructor() {
    FakeSocket.last = this;
  }

  send(payload: string) {
    this.sent.push(payload);
  }

  close() {
    this.readyState = 3;
  }
}

const ref = <T,>(value: T): MutableRefObject<T> => ({ current: value });

function sendInit({
  session = null,
  isPlainShell = false,
}: { session?: ProjectSession | null; isPlainShell?: boolean } = {}): Record<string, unknown> {
  const view = renderHook(() =>
    useShellConnection({
      wsRef: ref<WebSocket | null>(null),
      terminalRef: ref({ write: vi.fn(), cols: 80, rows: 24 } as unknown as Terminal | null),
      fitAddonRef: ref({ fit: vi.fn() } as unknown as FitAddon | null),
      selectedProjectRef: ref<Project | null | undefined>({ fullPath: '/work/app', path: '/work/app' } as Project),
      selectedSessionRef: ref<ProjectSession | null | undefined>(session),
      initialCommandRef: ref<string | null | undefined>(null),
      isPlainShellRef: ref(isPlainShell),
      bypassPermissionsRef: ref(false),
      isDarkModeRef: ref(true),
      onProcessCompleteRef: ref<((exitCode: number) => void) | null | undefined>(null),
      isInitialized: true,
      autoConnect: false,
      closeSocket: vi.fn(),
      clearTerminalScreen: vi.fn(),
    }),
  );

  act(() => {
    view.result.current.connectToShell();
  });
  act(() => {
    FakeSocket.last?.onopen?.();
    vi.advanceTimersByTime(TERMINAL_INIT_DELAY_MS);
  });
  view.unmount();

  const initFrame = JSON.parse(FakeSocket.last?.sent[0] ?? '{}') as Record<string, unknown>;
  expect(initFrame.type).toBe('init');
  return initFrame;
}

describe('shell init model', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.last = null;
    vi.stubGlobal('WebSocket', FakeSocket);
    localStorage.setItem('claude-model', 'claude-opus-5-5');
    localStorage.setItem('codex-model', 'gpt-5.6-sol');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    localStorage.clear();
    resetUserPreferences();
  });

  it('sends the composer Claude model with a Claude launch', () => {
    const initFrame = sendInit();

    expect(initFrame.provider).toBe('claude');
    expect(initFrame.model).toBe('claude-opus-5-5');
  });

  it('sends it for a resumed Claude session too, so the server can fall back to it', () => {
    const initFrame = sendInit({ session: { id: 'chat-1', __provider: 'claude' } as ProjectSession });

    expect(initFrame.hasSession).toBe(true);
    expect(initFrame.model).toBe('claude-opus-5-5');
  });

  it('sends no model for other providers or a plain shell', () => {
    writeUserPreference('selectedProvider', 'codex');
    const codexFrame = sendInit();
    expect(codexFrame.provider).toBe('codex');
    expect(codexFrame.model).toBeUndefined();

    const plainFrame = sendInit({ isPlainShell: true });
    expect(plainFrame.provider).toBe('plain-shell');
    expect(plainFrame.model).toBeUndefined();
  });

  it('sends no model when the composer stored none', () => {
    localStorage.removeItem('claude-model');
    const initFrame = sendInit();
    expect(initFrame.provider).toBe('claude');
    expect(initFrame.model).toBeUndefined();
  });
});
