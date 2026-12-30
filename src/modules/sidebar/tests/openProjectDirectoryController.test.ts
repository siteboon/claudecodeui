import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { Project } from '@/shared/types';

const openProjectDirectory = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    openProjectDirectory,
    archivedProjects: () => Promise.resolve({ ok: true, json: async () => ({ data: { projects: [] } }) }),
    getArchivedSessions: () => Promise.resolve({ ok: true, json: async () => ({ data: { sessions: [] } }) }),
    recentConversations: () => Promise.resolve({ ok: true, json: async () => ({ data: { conversations: [] } }) }),
  },
}));

const { useSidebarController } = await import('@/modules/sidebar/hooks/useSidebarController');

const t = ((key: string) => key) as unknown as TFunction;

const PROJECTS: Project[] = [{
  projectId: 'project-1',
  path: '/workspace/one',
  fullPath: '/workspace/one',
  displayName: 'Project one',
  isStarred: false,
  sessions: [],
  sessionMeta: { total: 0, hasMore: false },
}];

const alertMock = vi.fn();

const renderController = () => renderHook(() => useSidebarController({
  projects: PROJECTS,
  selectedProject: null,
  selectedSession: null,
  activeSessions: new Set<string>(),
  backgroundSessionIds: new Set<string>(),
  isLoading: false,
  isMobile: false,
  t,
  onRefresh: vi.fn(),
  onProjectSelect: vi.fn(),
  onSessionSelect: vi.fn(),
  onLoadMoreSessions: vi.fn(),
  setCurrentProject: vi.fn(),
  setSidebarVisible: vi.fn(),
  sidebarVisible: true,
}));

const originalLocation = window.location;

const setHostname = (hostname: string) => {
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...originalLocation, hostname },
  });
};

beforeEach(() => {
  localStorage.clear();
  alertMock.mockReset();
  openProjectDirectory.mockReset();
  vi.stubGlobal('alert', alertMock);
});

afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('every click confirms the folder opens on the CloudCLI host, including loopback URLs', async () => {
  for (const hostname of ['localhost', '127.0.0.1', 'remote.example']) {
    setHostname(hostname);
    const confirmMock = vi.fn((_message: string) => false);
    vi.stubGlobal('confirm', confirmMock);
    const { result, unmount } = renderController();

    await act(async () => {
      await result.current.openProjectDirectory('project-1');
    });

    assert.equal(confirmMock.mock.calls.length, 1, `${hostname} must confirm before opening`);
    assert.equal(confirmMock.mock.calls[0][0], 'messages.openProjectDirectoryConfirm');
    assert.equal(openProjectDirectory.mock.calls.length, 0, 'cancelling must not open a window on the server');
    assert.equal(alertMock.mock.calls.length, 0);
    unmount();
  }
});

test('a same-machine LAN address can still open the folder after confirming', async () => {
  setHostname('192.168.1.20');
  const confirmMock = vi.fn((_message: string) => true);
  vi.stubGlobal('confirm', confirmMock);
  openProjectDirectory.mockResolvedValue({
    ok: true,
    json: async () => ({ success: true, path: '/workspace/one', confirmed: true }),
  });
  const { result } = renderController();

  await act(async () => {
    await result.current.openProjectDirectory('project-1');
  });

  assert.equal(confirmMock.mock.calls.length, 1);
  assert.deepEqual(openProjectDirectory.mock.calls, [['project-1']]);
  assert.equal(alertMock.mock.calls.length, 0);
});

test('an unconfirmed launch is reported instead of being dropped', async () => {
  setHostname('localhost');
  vi.stubGlobal('confirm', vi.fn((_message: string) => true));
  openProjectDirectory.mockResolvedValue({
    ok: true,
    json: async () => ({ success: true, path: '/workspace/one', confirmed: false }),
  });
  const { result } = renderController();

  await act(async () => {
    await result.current.openProjectDirectory('project-1');
  });

  assert.deepEqual(openProjectDirectory.mock.calls, [['project-1']]);
  assert.equal(alertMock.mock.calls.length, 1);
  assert.equal(alertMock.mock.calls[0][0], 'messages.openProjectDirectoryUnconfirmed');
});

test('a confirmed local launch stays quiet', async () => {
  setHostname('localhost');
  vi.stubGlobal('confirm', vi.fn((_message: string) => true));
  openProjectDirectory.mockResolvedValue({
    ok: true,
    json: async () => ({ success: true, path: '/workspace/one', confirmed: true }),
  });
  const { result } = renderController();

  await act(async () => {
    await result.current.openProjectDirectory('project-1');
  });

  assert.deepEqual(openProjectDirectory.mock.calls, [['project-1']]);
  assert.equal(alertMock.mock.calls.length, 0);
});

test('a failed launch reports the failure', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  setHostname('localhost');
  vi.stubGlobal('confirm', vi.fn((_message: string) => true));
  openProjectDirectory.mockResolvedValue({ ok: false, status: 500 });
  const { result } = renderController();

  await act(async () => {
    await result.current.openProjectDirectory('project-1');
  });

  assert.equal(alertMock.mock.calls.length, 1);
  assert.equal(alertMock.mock.calls[0][0], 'messages.openProjectDirectoryFailed');
});
