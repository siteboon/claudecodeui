import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { beforeEach, test, vi } from 'vitest';

import type { Project, RecentConversationListItem, ServerEvent, SubscribeToWorkspaceTitleRenames } from '@/shared/types';

const recentConversationsResponse = vi.fn();
const deleteSession = vi.fn();
const renameSession = vi.fn();
const refreshProjects = vi.fn();
const sessionEventListeners = new Set<(event: ServerEvent) => void>();

const subscribeToSessionEvents = (listener: (event: ServerEvent) => void) => {
  sessionEventListeners.add(listener);
  return () => { sessionEventListeners.delete(listener); };
};

const sendSessionEvent = (event: ServerEvent) => {
  act(() => sessionEventListeners.forEach((listener) => listener(event)));
};

function recentResponse(rows: RecentConversationListItem[], limit = rows.length, offset = 0, revision: number | null = 1) {
  return {
    ok: true,
    json: async () => ({
      data: {
        conversations: rows.slice(offset, offset + limit),
        total: rows.length,
        hasMore: offset + limit < rows.length,
        ...(revision === null ? {} : { revision }),
      },
    }),
  };
}

vi.mock('@/shared/api', () => ({
  api: {
    renameSession: (sessionId: string, title: string, options?: Pick<RequestInit, 'signal'>) => renameSession(sessionId, title, options),
    deleteSession: (sessionId: string, hardDelete?: boolean) => deleteSession(sessionId, hardDelete),
    recentConversations: (page: { limit: number; offset: number }) => recentConversationsResponse(page),
    archivedProjects: () => Promise.resolve({ ok: true, json: async () => ({ data: { projects: [] } }) }),
    getArchivedSessions: () => Promise.resolve({ ok: true, json: async () => ({ data: { sessions: [] } }) }),
    searchConversationsUrl: (query: string) => `/search?q=${encodeURIComponent(query)}`,
  },
}));

const { useSidebarController } = await import('@/modules/sidebar/hooks/useSidebarController');

const t = ((key: string) => key) as unknown as TFunction;

const conversation = (sessionId: string, sessionTitle: string): RecentConversationListItem => ({
  sessionId,
  provider: 'claude',
  projectId: 'project-1',
  projectDisplayName: 'repo',
  sessionTitle,
  lastActivity: '2026-09-22T09:30:00.000Z',
});

const buildProject = (summaries: Record<string, string>): Project => ({
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'repo',
  isStarred: false,
  sessions: Object.entries(summaries).map(([id, summary]) => ({ id, summary, __provider: 'claude' as const })),
  sessionMeta: { hasMore: false, total: Object.keys(summaries).length },
});

type ControllerProps = { projects: Project[]; sidebarVisible?: boolean };

const renderController = (initialProjects: Project[], subscribeToWorkspaceTitleRenames?: SubscribeToWorkspaceTitleRenames) => renderHook(
  ({ projects, sidebarVisible = true }: ControllerProps) => useSidebarController({
    projects,
    selectedProject: null,
    selectedSession: null,
    activeSessions: new Set<string>(),
    backgroundSessionIds: new Set<string>(),
    isLoading: false,
    isMobile: false,
    t,
    onRefresh: refreshProjects,
    onProjectSelect: vi.fn(),
    onSessionSelect: vi.fn(),
    setCurrentProject: vi.fn(),
    setSidebarVisible: vi.fn(),
    sidebarVisible,
    subscribeToSessionEvents,
    subscribeToWorkspaceTitleRenames,
  }),
  { initialProps: { projects: initialProjects } as ControllerProps },
);

const openConversationsTab = async (
  initialProjects: Project[],
  subscribeToWorkspaceTitleRenames?: SubscribeToWorkspaceTitleRenames,
) => {
  const rendered = renderController(initialProjects, subscribeToWorkspaceTitleRenames);
  act(() => {
    rendered.result.current.setSearchMode('conversations');
  });
  await waitFor(() => {
    assert.equal(rendered.result.current.recentConversations.length, 2);
  });
  return rendered;
};

beforeEach(() => {
  localStorage.clear();
  refreshProjects.mockReset();
  renameSession.mockReset();
  renameSession.mockResolvedValue({ ok: true });
  deleteSession.mockReset();
  deleteSession.mockResolvedValue({ ok: true });
  recentConversationsResponse.mockReset();
  recentConversationsResponse.mockResolvedValue({
    ok: true,
    json: async () => ({
      data: {
        conversations: [conversation('session-1', 'Original title'), conversation('session-2', 'session-2')],
        total: 2,
        hasMore: false,
        revision: 1,
      },
    }),
  });
});

test('a title renamed in the workspace header lands immediately on the conversation row', async () => {
  const callbacks = new Set<Parameters<SubscribeToWorkspaceTitleRenames>[0]>();
  const subscribe: SubscribeToWorkspaceTitleRenames = (begin) => {
    callbacks.add(begin);
    return () => { callbacks.delete(begin); };
  };
  const staleProjects = [buildProject({ 'session-1': 'Original title', 'session-2': '' })];
  const { result, rerender } = await openConversationsTab(staleProjects, subscribe);
  const confirmations = Array.from(callbacks, (begin) => begin('session-1', 'Renamed from header'));
  assert.equal(confirmations.length, 1);
  assert.equal(result.current.recentConversations[0].sessionTitle, 'Original title');
  act(() => confirmations.forEach((confirm) => confirm()));

  assert.deepEqual(
    result.current.recentConversations.map((row) => row.sessionTitle),
    ['Renamed from header', 'session-2'],
  );
  assert.equal(recentConversationsResponse.mock.calls.length, 1);

  const [first, second] = result.current.recentConversations;
  const updated = { ...first, sessionTitle: 'Renamed elsewhere' };
  recentConversationsResponse.mockResolvedValueOnce(recentResponse([updated, second], 2, 0, 3));
  await act(async () => result.current.reloadRecentConversations());
  rerender({ projects: [buildProject({ 'session-1': 'Renamed from header' })] });
  assert.equal(result.current.recentConversations[0].sessionTitle, updated.sessionTitle);
});

test('a fresh feed title replaces a stale project summary', async () => {
  const staleProjects = [buildProject({ 'session-1': 'Original title' })];
  const { result, rerender } = await openConversationsTab(staleProjects);
  const [first, second] = result.current.recentConversations;
  const updated = { ...first, sessionTitle: 'Title from live feed' };
  recentConversationsResponse.mockResolvedValueOnce(recentResponse([updated, second], 2, 0, 2));

  sendSessionEvent({ kind: 'session_upserted', sessionId: 'session-1' });
  await waitFor(() => assert.equal(result.current.recentConversations[0].sessionTitle, updated.sessionTitle));
  rerender({ projects: [buildProject({ 'session-1': 'Another stale summary' })] });
  assert.equal(result.current.recentConversations[0].sessionTitle, updated.sessionTitle);
});

test('a confirmed sidebar rename stays visible when the project refresh fails', async () => {
  const { result } = await openConversationsTab([buildProject({ 'session-1': 'Original title' })]);
  renameSession.mockResolvedValueOnce({ ok: true, json: async () => ({ data: { revision: 2 } }) });
  refreshProjects.mockRejectedValueOnce(new Error('Project refresh failed'));
  const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
  try {
    await act(async () => {
      await result.current.updateSessionSummary('project-1', 'session-1', 'Confirmed title', 'claude');
    });
    assert.equal(result.current.recentConversations[0].sessionTitle, 'Confirmed title');
    assert.equal(alert.mock.calls.length, 0);
  } finally {
    alert.mockRestore();
  }
});

for (const newerTitle of [undefined, 'Authoritative title']) {
  test(`a second unversioned confirmation ${newerTitle ? 'preserves a newer feed title' : 'replaces the earlier local patch'}`, async () => {
    const { result } = await openConversationsTab([]);
    const [original, other] = result.current.recentConversations;
    const acknowledgements: (() => void)[] = [];
    renameSession.mockImplementation(() => new Promise((resolve) => {
      acknowledgements.push(() => resolve({ ok: true, json: async () => ({ data: {} }) }));
    }));
    recentConversationsResponse.mockResolvedValue({ ok: false, status: 503 });

    act(() => {
      void result.current.updateSessionSummary('project-1', 'session-1', 'Title B', 'claude');
      void result.current.updateSessionSummary('project-1', 'session-1', 'Title C', 'claude');
    });
    assert.equal(acknowledgements.length, 2);
    assert.equal(result.current.recentConversations[0].sessionTitle, original.sessionTitle);
    await act(async () => acknowledgements[0]());
    await waitFor(() => assert.equal(result.current.recentConversationsError, true));
    const titleAfterFirstConfirmation = result.current.recentConversations[0].sessionTitle;

    if (newerTitle) {
      recentConversationsResponse.mockResolvedValueOnce(
        recentResponse([{ ...original, sessionTitle: newerTitle }, other], 2, 0, 3),
      );
      await act(async () => result.current.reloadRecentConversations());
      await waitFor(() => assert.equal(result.current.isRecentConversationsLoading, false));
    }

    await act(async () => acknowledgements[1]());
    await waitFor(() => assert.equal(result.current.recentConversationsError, true));
    assert.equal(result.current.recentConversations[0].sessionTitle, newerTitle ?? 'Title C');
    assert.equal(titleAfterFirstConfirmation, 'Title B');
    assert.equal(recentConversationsResponse.mock.calls.length, newerTitle ? 4 : 3);
  });
}

test('rows keep their identity, and an unnamed session keeps its id, when nothing was renamed', async () => {
  const { result, rerender } = await openConversationsTab([buildProject({ 'session-1': 'Original title', 'session-2': '' })]);
  const rowsBefore = result.current.recentConversations;

  rerender({ projects: [buildProject({ 'session-1': 'Original title', 'session-2': '' })] });

  assert.equal(result.current.recentConversations, rowsBefore);
});

test('an external turn brings a previously unloaded conversation to the top while the tab stays open', async () => {
  const rows = Array.from({ length: 45 }, (_, index) => conversation(`session-${index}`, `Title ${index}`));
  let orderedRows = rows;
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(orderedRows, limit, offset));

  const { result } = renderController([]);
  act(() => result.current.setSearchMode('conversations'));
  await waitFor(() => assert.equal(result.current.recentConversations.length, 40));

  // The native activity arrives through the watcher. The global feed has the
  // newer timestamp even when the owning project was never loaded in the UI.
  const resumed = {
    ...rows[44],
    provider: 'codex' as const,
    projectId: null,
    lastActivity: '2026-09-22T10:00:00.000Z',
  };
  orderedRows = [resumed, ...rows.slice(0, 44)];
  sendSessionEvent({ kind: 'session_upserted', sessionId: resumed.sessionId, project: null });
  sendSessionEvent({ kind: 'session_upserted', sessionId: resumed.sessionId, project: null });

  await waitFor(() => assert.deepEqual(result.current.recentConversations[0], resumed));
  assert.equal(recentConversationsResponse.mock.calls.length, 2, 'a burst of updates uses one request');
  assert.equal(result.current.recentConversationsTotal, 45);
  assert.equal(result.current.recentConversationsHasMore, true);
});

test('live reordering preserves loaded pages and keeps the next scroll page in sequence', async () => {
  const rows = Array.from({ length: 137 }, (_, index) => conversation(`session-${index}`, `Title ${index}`));
  let orderedRows = rows;
  let revision = 1;
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(orderedRows, limit, offset, revision));
  const { result } = renderController([]);
  act(() => result.current.setSearchMode('conversations'));
  await waitFor(() => assert.equal(result.current.recentConversations.length, 40));
  act(() => result.current.loadMoreRecentConversations());
  await waitFor(() => assert.equal(result.current.recentConversations.length, 80));
  act(() => result.current.loadMoreRecentConversations());
  await waitFor(() => assert.equal(result.current.recentConversations.length, 120));

  const resumed = { ...rows[105], lastActivity: '2026-09-22T10:00:00.000Z' };
  orderedRows = [resumed, ...rows.slice(0, 105), ...rows.slice(106)];
  revision += 1;
  sendSessionEvent({ kind: 'session_upserted', sessionId: resumed.sessionId });
  await waitFor(() => assert.deepEqual(result.current.recentConversations, orderedRows.slice(0, 120)));
  assert.deepEqual(recentConversationsResponse.mock.calls.slice(3), [[{ limit: 100, offset: 0 }], [{ limit: 20, offset: 100 }]]);

  act(() => result.current.loadMoreRecentConversations());
  await waitFor(() => assert.deepEqual(result.current.recentConversations, orderedRows));
  assert.equal(result.current.recentConversationsHasMore, false);
});

test('load more reconciles a same-total reorder without skipping the next conversation', async () => {
  const rows = Array.from({ length: 90 }, (_, index) => conversation(`session-${index}`, `Title ${index}`));
  recentConversationsResponse.mockImplementationOnce(async ({ limit, offset }) => recentResponse(rows, limit, offset, 1));
  const { result } = renderController([]);
  act(() => result.current.setSearchMode('conversations'));
  await waitFor(() => assert.equal(result.current.recentConversations.length, 40));

  const reordered = [...rows.slice(1), rows[0]];
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(reordered, limit, offset, 2));
  act(() => result.current.loadMoreRecentConversations());
  await waitFor(() => assert.deepEqual(result.current.recentConversations, reordered.slice(0, 80)));
  assert.deepEqual(recentConversationsResponse.mock.calls.slice(1), [[{ limit: 40, offset: 40 }], [{ limit: 80, offset: 0 }]]);
  assert.equal(result.current.recentConversationsTotal, 90);
  assert.equal(result.current.recentConversationsHasMore, true);

  act(() => result.current.loadMoreRecentConversations());
  await waitFor(() => assert.deepEqual(result.current.recentConversations, reordered));
  assert.deepEqual(recentConversationsResponse.mock.calls.at(-1), [{ limit: 40, offset: 80 }]);
  assert.equal(result.current.recentConversationsHasMore, false);
});

test('an unversioned server can load and refresh beyond its single-page limit', async () => {
  const initial = Array.from({ length: 120 }, (_, i) => conversation(`session-${i}`, `Title ${i}`));
  const changed = [...initial.slice(1), conversation('replacement', 'Replacement')];
  const { result } = renderController([]);
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(initial, limit, offset, null));
  act(() => result.current.setSearchMode('conversations'));
  await waitFor(() => assert.equal(result.current.recentConversations.length, 40));

  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(changed, limit, offset, null));
  act(() => result.current.loadMoreRecentConversations());
  await waitFor(() => assert.deepEqual(result.current.recentConversations, changed.slice(0, 80)));
  act(() => result.current.loadMoreRecentConversations());
  await waitFor(() => assert.deepEqual(result.current.recentConversations, changed));
  assert.equal(result.current.recentConversationsError, false);
  assert.equal(result.current.recentConversationsTotal, 120);
  assert.equal(result.current.recentConversationsHasMore, false);

  const updated = [{ ...changed[0], sessionTitle: 'Externally renamed' }, ...changed.slice(1)];
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(updated, limit, offset, null));
  sendSessionEvent({ kind: 'websocket_reconnected' });
  await waitFor(() => assert.deepEqual(result.current.recentConversations, updated));
});

test('an unversioned server must confirm a multi-page prefix after a same-total title change', async () => {
  const rows = Array.from({ length: 120 }, (_, i) => conversation(`session-${i}`, `Title ${i}`));
  const updated = [{ ...rows[0], sessionTitle: 'New head title' }, ...rows.slice(1, 119), {
    ...rows[119], sessionTitle: 'New tail title',
  }];
  const { result } = renderController([]);
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(rows, limit, offset, null));
  act(() => result.current.setSearchMode('conversations'));
  await waitFor(() => assert.equal(result.current.recentConversations.length, 40));
  act(() => result.current.loadMoreRecentConversations());
  await waitFor(() => assert.equal(result.current.recentConversations.length, 80));

  let readOldPrefix = false;
  vi.useFakeTimers();
  try {
    recentConversationsResponse.mockImplementation(async ({ limit, offset }) => {
      const firstPrefixPage = !readOldPrefix && offset === 0;
      if (firstPrefixPage) readOldPrefix = true;
      if (offset !== 80) await new Promise((resolve) => setTimeout(resolve, 21_000));
      return recentResponse(firstPrefixPage ? rows : updated, limit, offset, null);
    });
    act(() => result.current.loadMoreRecentConversations());
    await act(async () => vi.advanceTimersByTimeAsync(126_000));
    assert.deepEqual(result.current.recentConversations, updated);
    assert.equal(result.current.recentConversationsError, false);
    assert.deepEqual(recentConversationsResponse.mock.calls.slice(-6), [1, 2, 3].flatMap(() => [
      [{ limit: 100, offset: 0 }],
      [{ limit: 20, offset: 100 }],
    ]));
  } finally {
    vi.useRealTimers();
  }
});

test('events received during a live read trigger a follow-up, and leaving the tab cancels the subscription', async () => {
  const { result } = await openConversationsTab([]);
  const initialRows = result.current.recentConversations;
  let releaseRead!: (response: ReturnType<typeof recentResponse>) => void;
  recentConversationsResponse.mockImplementationOnce(
    () => new Promise<ReturnType<typeof recentResponse>>((resolve) => { releaseRead = resolve; }),
  );

  sendSessionEvent({ kind: 'websocket_reconnected' });
  await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 2));
  assert.equal(result.current.recentConversations, initialRows, 'existing rows stay visible during a live read');

  const updated = { ...initialRows[1], lastActivity: '2026-09-22T10:00:00.000Z' };
  const updatedRows = [updated, initialRows[0]];
  recentConversationsResponse.mockResolvedValue(recentResponse(updatedRows));
  sendSessionEvent({ kind: 'session_upserted', sessionId: updated.sessionId });
  await act(async () => releaseRead(recentResponse(initialRows)));

  await waitFor(() => assert.deepEqual(result.current.recentConversations, updatedRows));
  assert.equal(recentConversationsResponse.mock.calls.length, 3);

  sendSessionEvent({ kind: 'session_upserted', sessionId: updated.sessionId });
  act(() => result.current.setSearchMode('projects'));
  assert.equal(sessionEventListeners.size, 0);
  sendSessionEvent({ kind: 'session_upserted', sessionId: updated.sessionId });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(recentConversationsResponse.mock.calls.length, 3);
});

for (const bulk of [false, true]) {
  for (const hardDelete of [false, true]) {
    test(`${bulk ? 'bulk' : 'single'} ${hardDelete ? 'delete' : 'archive'} waits for load-more and refreshes the expanded depth`, async () => {
      const rows = Array.from({ length: 90 }, (_, index) => conversation(`session-${index}`, `Title ${index}`));
      let orderedRows = rows;
      recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(orderedRows, limit, offset));
      const { result } = renderController([]);
      act(() => result.current.setSearchMode('conversations'));
      await waitFor(() => assert.equal(result.current.recentConversations.length, 40));

      let releaseAppend!: (response: ReturnType<typeof recentResponse>) => void;
      recentConversationsResponse.mockImplementationOnce(
        () => new Promise<ReturnType<typeof recentResponse>>((resolve) => { releaseAppend = resolve; }),
      );
      act(() => result.current.loadMoreRecentConversations());
      await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 2));
      const staleAppendResponse = recentResponse(rows, 40, 40);
      const deletedIds = bulk ? ['session-0', 'session-45'] : ['session-0'];
      orderedRows = rows.filter((row) => !deletedIds.includes(row.sessionId));

      if (bulk) {
        act(() => result.current.showDeleteSelectedSessionsConfirmation(deletedIds));
        await act(async () => { await result.current.confirmDeleteSessions(hardDelete); });
      } else if (hardDelete) {
        act(() => result.current.showDeleteSessionConfirmation('session-0', 'Title 0'));
        await act(async () => { await result.current.confirmDeleteSession(); });
      } else {
        await act(async () => { result.current.archiveSession('session-0'); });
      }
      assert.deepEqual(deleteSession.mock.calls, deletedIds.map((id) => [id, hardDelete]));
      const callsBeforeAppendSettles = recentConversationsResponse.mock.calls.length;
      // Always settle the controlled request, including on the pre-fix failure.
      await act(async () => releaseAppend(staleAppendResponse));
      assert.equal(callsBeforeAppendSettles, 2, 'deletion must not supersede the pending append');
      await waitFor(() => assert.deepEqual(result.current.recentConversations, orderedRows.slice(0, 80)));
      assert.deepEqual(recentConversationsResponse.mock.calls[2], [{ limit: 80, offset: 0 }]);
      assert.equal(result.current.recentConversationsTotal, orderedRows.length);
      assert.equal(result.current.isLoadingMoreRecentConversations, false);
      assert.equal(result.current.recentConversationsHasMore, true);
    });
  }
}

for (const bulk of [false, true]) {
  for (const hardDelete of [false, true]) {
    test(`${bulk ? 'bulk' : 'single'} ${hardDelete ? 'delete' : 'archive'} survives a stale live read and failed reconciliation`, async () => {
      const { result } = await openConversationsTab([]);
      const staleRows = result.current.recentConversations;
      let releaseRead!: (response: ReturnType<typeof recentResponse>) => void;
      recentConversationsResponse.mockImplementationOnce(
        () => new Promise<ReturnType<typeof recentResponse>>((resolve) => { releaseRead = resolve; }),
      );
      sendSessionEvent({ kind: 'session_upserted', sessionId: 'session-1' });
      await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 2));
      if (bulk) {
        act(() => result.current.showDeleteSelectedSessionsConfirmation(['session-1']));
        await act(async () => { await result.current.confirmDeleteSessions(hardDelete); });
      } else if (hardDelete) {
        act(() => result.current.showDeleteSessionConfirmation('session-1', 'Original title'));
        await act(async () => { await result.current.confirmDeleteSession(); });
      } else {
        await act(async () => { result.current.archiveSession('session-1'); });
      }
      recentConversationsResponse.mockResolvedValue({ ok: false, status: 503 });
      await act(async () => releaseRead(recentResponse(staleRows)));
      await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 3));
      await waitFor(() => assert.equal(result.current.isRecentConversationsLoading, false));
      assert.deepEqual(result.current.recentConversations.map((row) => row.sessionId), ['session-2']);
      assert.equal(result.current.recentConversationsTotal, null);
      // A later post-mutation response remains authoritative, including restore.
      recentConversationsResponse.mockResolvedValue(recentResponse(staleRows));
      act(() => result.current.reloadRecentConversations());
      await waitFor(() => assert.equal(result.current.recentConversations.length, 2));
      assert.equal(result.current.recentConversationsTotal, 2);
    });
  }
}

test('a confirmed rename outside loaded projects survives an older live read', async () => {
  const { result } = await openConversationsTab([]);
  const staleRows = result.current.recentConversations;
  renameSession.mockResolvedValueOnce({ ok: true, json: async () => ({ data: { revision: 2 } }) });
  let releaseRead!: (response: ReturnType<typeof recentResponse>) => void;
  recentConversationsResponse.mockImplementationOnce(
    () => new Promise<ReturnType<typeof recentResponse>>((resolve) => { releaseRead = resolve; }),
  );
  sendSessionEvent({ kind: 'websocket_reconnected' });
  await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 2));
  await act(async () => { await result.current.updateSessionSummary('project-1', 'session-1', 'Renamed', 'claude'); });
  recentConversationsResponse.mockResolvedValueOnce(recentResponse([
    { ...staleRows[0], sessionTitle: 'Renamed' }, staleRows[1],
  ], 2, 0, 2));
  await act(async () => releaseRead(recentResponse(staleRows)));
  await waitFor(() => assert.equal(result.current.isRecentConversationsLoading, false));
  assert.equal(result.current.recentConversations[0].sessionTitle, 'Renamed');
  recentConversationsResponse.mockResolvedValue(recentResponse(staleRows, 2, 0, 3));
  act(() => result.current.reloadRecentConversations());
  await waitFor(() => assert.equal(result.current.recentConversations[0].sessionTitle, 'Original title'));
});

test('a delayed rename acknowledgement reconciles against a newer server title', async () => {
  const { result } = await openConversationsTab([]);
  const rows = result.current.recentConversations;
  const newer = [{ ...rows[0], sessionTitle: 'Renamed elsewhere' }, rows[1]];
  let acknowledge!: (value: { ok: boolean; json: () => Promise<unknown> }) => void;
  renameSession.mockImplementationOnce(() => new Promise((resolve) => { acknowledge = resolve; }));
  let releaseLiveRead!: (value: ReturnType<typeof recentResponse>) => void;
  recentConversationsResponse.mockImplementationOnce(() => new Promise((resolve) => { releaseLiveRead = resolve; }));

  act(() => { void result.current.updateSessionSummary('project-1', 'session-1', 'My rename', 'claude'); });
  sendSessionEvent({ kind: 'websocket_reconnected' });
  await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 2));
  await act(async () => acknowledge({ ok: true, json: async () => ({ data: { revision: 2 } }) }));
  assert.equal(result.current.recentConversations[0].sessionTitle, 'My rename');

  recentConversationsResponse.mockResolvedValue(recentResponse(newer, 2, 0, 3));
  await act(async () => releaseLiveRead(recentResponse(newer, 2, 0, 3)));
  await waitFor(() => assert.deepEqual(result.current.recentConversations, newer));
  assert.equal(recentConversationsResponse.mock.calls.length, 3);
});

test('a repeated title read after rename confirmation survives a stalled acknowledgement body', async () => {
  const { result } = await openConversationsTab([]);
  const rows = result.current.recentConversations;
  const stalledBody = vi.fn(() => new Promise(() => {}));
  renameSession.mockResolvedValueOnce({ ok: true, json: stalledBody });
  vi.useFakeTimers();
  try {
    await act(async () => {
      void result.current.updateSessionSummary('project-1', 'session-1', 'Local rename', 'claude');
    });
    assert.equal(stalledBody.mock.calls.length, 1);
    recentConversationsResponse.mockResolvedValueOnce(recentResponse(rows, 2, 0, 3));
    await act(async () => result.current.reloadRecentConversations());
    assert.equal(result.current.recentConversations[0].sessionTitle, 'Original title');
    recentConversationsResponse.mockResolvedValueOnce({ ok: false, status: 503 });

    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    assert.equal(result.current.recentConversationsError, true);
    assert.equal(result.current.recentConversations[0].sessionTitle, 'Original title');
  } finally {
    vi.useRealTimers();
  }
});

test('a stalled rename response body cannot keep the editor open or block reconciliation', async () => {
  const { result } = await openConversationsTab([]);
  const serverRows = [conversation('session-1', 'Title from the server'), result.current.recentConversations[1]];
  let releaseRenameBody!: () => void;
  const readRenameBody = vi.fn(() => new Promise((resolve) => {
    releaseRenameBody = () => resolve({ data: { revision: 2 } });
  }));
  renameSession.mockResolvedValueOnce({ ok: true, json: readRenameBody });
  recentConversationsResponse.mockResolvedValueOnce(recentResponse(serverRows, 2, 0, 2));

  vi.useFakeTimers();
  try {
    act(() => result.current.startEditingSession('project-1', 'session-1', 'Original title'));
    assert.equal(result.current.activeRename?.target, 'session');
    await act(async () => {
      void result.current.updateSessionSummary('project-1', 'session-1', 'My rename', 'claude');
    });
    assert.equal(readRenameBody.mock.calls.length, 1);
    await act(async () => vi.advanceTimersByTimeAsync(3_000));

    assert.equal(result.current.activeRename, null);
    assert.equal(renameSession.mock.calls[0][2].signal.aborted, true);
    assert.deepEqual(result.current.recentConversations, serverRows);
    await act(async () => releaseRenameBody());
    assert.deepEqual(result.current.recentConversations, serverRows);
    assert.equal(recentConversationsResponse.mock.calls.length, 2);
  } finally {
    vi.useRealTimers();
  }
});

test('out-of-order rename acknowledgements preserve the newer title and loaded feed revision', async () => {
  const rows = Array.from({ length: 45 }, (_, index) => conversation(`session-${index}`, `Title ${index}`));
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(rows, limit, offset));
  const { result } = renderController([]);
  act(() => result.current.setSearchMode('conversations'));
  await waitFor(() => assert.equal(result.current.recentConversations.length, 40));

  const acknowledgement = (revision: number) => ({ ok: true, json: async () => ({ data: { revision } }) });
  let acknowledgeOlder!: () => void;
  renameSession.mockImplementationOnce(() => new Promise((resolve) => {
    acknowledgeOlder = () => resolve(acknowledgement(2));
  })).mockResolvedValueOnce(acknowledgement(3));

  act(() => result.current.startEditingSession('project-1', 'session-0', 'Title 0'));
  await act(async () => { void result.current.updateSessionSummary('project-1', 'session-0', 'Older title', 'claude'); });
  act(() => result.current.startEditingSession('project-1', 'session-0', 'Older title'));
  await act(async () => { await result.current.updateSessionSummary('project-1', 'session-0', 'Newer title', 'claude'); });
  assert.equal(result.current.recentConversations[0].sessionTitle, 'Newer title');
  await act(async () => acknowledgeOlder());
  assert.equal(result.current.recentConversations[0].sessionTitle, 'Newer title');
  assert.equal(recentConversationsResponse.mock.calls.length, 1);

  // A page from the original feed revision can still append at its original offset.
  await act(async () => result.current.loadMoreRecentConversations());
  assert.deepEqual(recentConversationsResponse.mock.calls.slice(1), [[{ limit: 40, offset: 40 }]]);
  assert.equal(result.current.recentConversations.length, 45);
  assert.equal(result.current.recentConversations[0].sessionTitle, 'Newer title');
});

test('pruning another row preserves a newer fetched title after a late rename acknowledgement', async () => {
  const { result } = await openConversationsTab([]);
  const [original, other] = result.current.recentConversations;
  let acknowledge!: () => void;
  renameSession.mockImplementationOnce(() => new Promise((resolve) => {
    acknowledge = () => resolve({ ok: true, json: async () => ({ data: { revision: 2 } }) });
  }));
  await act(async () => { void result.current.updateSessionSummary('project-1', 'session-1', 'Older title', 'claude'); });
  const updated = { ...original, sessionTitle: 'Newer server title' };
  recentConversationsResponse.mockResolvedValueOnce(recentResponse([updated, other], 2, 0, 3));
  await act(async () => result.current.reloadRecentConversations());
  await act(async () => result.current.archiveSession(other.sessionId));
  recentConversationsResponse.mockResolvedValueOnce({ ok: false, status: 503 });
  await act(async () => acknowledge());
  assert.equal(result.current.recentConversationsError, true);
  assert.deepEqual(result.current.recentConversations, [updated]);
});

test('a confirmed unversioned rename keeps its title when reconciliation fails', async () => {
  const { result } = await openConversationsTab([]);
  renameSession.mockResolvedValueOnce({ ok: true, json: async () => ({ data: {} }) });
  recentConversationsResponse.mockResolvedValueOnce({ ok: false, status: 503 });
  await act(async () => result.current.updateSessionSummary('project-1', 'session-1', 'Confirmed title', 'claude'));
  assert.equal(result.current.recentConversationsError, true);
  assert.equal(result.current.recentConversations[0].sessionTitle, 'Confirmed title');
});

for (const newerSnapshot of [false, true]) {
  test(`an unversioned rename after an overlapping read ${newerSnapshot ? 'preserves the newer server title' : 'retains the confirmed title if the read repeated its snapshot'}`, async () => {
    const { result } = await openConversationsTab([]);
    const rows = result.current.recentConversations;
    let acknowledge!: () => void;
    renameSession.mockImplementationOnce(() => new Promise((resolve) => {
      acknowledge = () => resolve({ ok: true, json: async () => ({ data: {} }) });
    }));
    await act(async () => { void result.current.updateSessionSummary('project-1', 'session-1', 'Confirmed title', 'claude'); });
    const serverRows = newerSnapshot ? [{ ...rows[0], sessionTitle: 'Newer server title' }, rows[1]] : rows;
    recentConversationsResponse.mockResolvedValueOnce(recentResponse(serverRows, 2, 0, newerSnapshot ? 3 : 1));
    await act(async () => result.current.reloadRecentConversations());
    recentConversationsResponse.mockResolvedValueOnce({ ok: false, status: 503 });
    await act(async () => acknowledge());
    assert.equal(result.current.recentConversationsError, true);
    assert.equal(result.current.recentConversations[0].sessionTitle, newerSnapshot ? 'Newer server title' : 'Confirmed title');
  });
}

for (const overlappingRead of ['failed', 'stale', 'newer'] as const) {
  test(`a confirmed rename waits for an active recents read (${overlappingRead})`, async () => {
    const { result } = await openConversationsTab([]);
    const [original, other] = result.current.recentConversations;
    const failure = { ok: false, status: 503 };
    let releaseRead!: (value: ReturnType<typeof recentResponse> | typeof failure) => void;
    recentConversationsResponse.mockImplementationOnce(() => new Promise((resolve) => { releaseRead = resolve; }));
    recentConversationsResponse.mockResolvedValueOnce(failure);

    await act(async () => { void result.current.reloadRecentConversations(); });
    assert.equal(recentConversationsResponse.mock.calls.length, 2);
    renameSession.mockResolvedValueOnce({ ok: true, json: async () => ({ data: {} }) });
    await act(async () => { void result.current.updateSessionSummary('project-1', 'session-1', 'Confirmed title', 'claude'); });
    assert.equal(recentConversationsResponse.mock.calls.length, 2);

    const updated = { ...original, sessionTitle: 'Newer server title' };
    const rows = [overlappingRead === 'newer' ? updated : original, other];
    // Even an advanced feed revision may contain the original title after unrelated activity.
    await act(async () => releaseRead(overlappingRead === 'failed' ? failure : recentResponse(rows, 2, 0, 3)));
    await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 3));
    await waitFor(() => assert.equal(result.current.recentConversationsError, true));
    assert.equal(result.current.recentConversations[0].sessionTitle,
      overlappingRead === 'newer' ? updated.sessionTitle : 'Confirmed title');
  });
}

test('a delayed versioned acknowledgement cannot replace a later rename with a stalled body', async () => {
  const { result } = await openConversationsTab([]);
  const failure = { ok: false, status: 503 };
  recentConversationsResponse.mockResolvedValue(failure);
  let acknowledgeOlder!: () => void;
  const stalledBody = vi.fn(() => new Promise(() => {}));
  renameSession.mockImplementationOnce(() => new Promise((resolve) => {
    acknowledgeOlder = () => resolve({ ok: true, json: async () => ({ data: { revision: 2 } }) });
  })).mockResolvedValueOnce({ ok: true, json: stalledBody });

  vi.useFakeTimers();
  try {
    await act(async () => { void result.current.updateSessionSummary('project-1', 'session-1', 'Older title', 'claude'); });
    await act(async () => { void result.current.updateSessionSummary('project-1', 'session-1', 'Later title', 'claude'); });
    assert.equal(stalledBody.mock.calls.length, 1);
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    assert.equal(result.current.recentConversations[0].sessionTitle, 'Later title');
    assert.equal(recentConversationsResponse.mock.calls.length, 2);

    await act(async () => acknowledgeOlder());
    assert.equal(result.current.recentConversationsError, true);
    assert.equal(result.current.recentConversations[0].sessionTitle, 'Later title');
    assert.equal(recentConversationsResponse.mock.calls.length, 3);
  } finally {
    vi.useRealTimers();
  }
});

test('a newer fetched title survives a failed reconciliation after an older rename acknowledgement', async () => {
  const { result } = await openConversationsTab([]);
  const rows = result.current.recentConversations;
  const newer = [{ ...rows[0], sessionTitle: 'Renamed elsewhere' }, rows[1]];
  let acknowledge!: (value: { ok: boolean; json: () => Promise<unknown> }) => void;
  renameSession.mockImplementationOnce(() => new Promise((resolve) => { acknowledge = resolve; }));
  let releaseLiveRead!: (value: ReturnType<typeof recentResponse>) => void;
  recentConversationsResponse.mockImplementationOnce(() => new Promise((resolve) => { releaseLiveRead = resolve; }));

  act(() => { void result.current.updateSessionSummary('project-1', 'session-1', 'My rename', 'claude'); });
  sendSessionEvent({ kind: 'websocket_reconnected' });
  await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 2));
  await act(async () => acknowledge({ ok: true, json: async () => ({ data: { revision: 2 } }) }));
  assert.equal(result.current.recentConversations[0].sessionTitle, 'My rename');

  recentConversationsResponse.mockResolvedValueOnce({ ok: false, status: 503 });
  await act(async () => releaseLiveRead(recentResponse(newer, 2, 0, 3)));
  await waitFor(() => assert.equal(result.current.recentConversationsError, true));
  assert.deepEqual(result.current.recentConversations, newer);
});

for (const deletion of [false, true]) {
  test(`${deletion ? 'deletion' : 'event'} waiter follows replacement without waiting for a superseded append`, async () => {
    const rows = Array.from({ length: 90 }, (_, index) => conversation(`session-${index}`, `Title ${index}`));
    recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(rows, limit, offset));
    const { result } = renderController([]);
    act(() => result.current.setSearchMode('conversations'));
    await waitFor(() => assert.equal(result.current.recentConversations.length, 40));
    let releaseAppend!: (response: ReturnType<typeof recentResponse>) => void;
    recentConversationsResponse.mockImplementationOnce(
      () => new Promise<ReturnType<typeof recentResponse>>((resolve) => { releaseAppend = resolve; }),
    );
    act(() => result.current.loadMoreRecentConversations());
    await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 2));
    const updatedRows = rows.slice(1);
    recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(updatedRows, limit, offset));
    if (deletion) {
      await act(async () => { result.current.archiveSession('session-0'); });
    } else {
      sendSessionEvent({ kind: 'session_upserted', sessionId: 'session-1' });
      // Let the event batching timer enter the wait before manual reload.
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
    }
    try {
      act(() => result.current.reloadRecentConversations());
      await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 4));
      assert.deepEqual(result.current.recentConversations, updatedRows.slice(0, 40));
    } finally {
      await act(async () => releaseAppend(recentResponse(rows, 40, 40)));
    }
    assert.deepEqual(result.current.recentConversations, updatedRows.slice(0, 40));
  });
}

test('collapsed desktop sidebar stops live reads and expansion preserves loaded depth', async () => {
  const rows = Array.from({ length: 137 }, (_, index) => conversation(`session-${index}`, `Title ${index}`));
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(rows, limit, offset));
  const { result, rerender } = renderController([]);
  act(() => result.current.setSearchMode('conversations'));
  await waitFor(() => assert.equal(result.current.recentConversations.length, 40));
  act(() => result.current.loadMoreRecentConversations());
  await waitFor(() => assert.equal(result.current.recentConversations.length, 80));
  act(() => result.current.loadMoreRecentConversations());
  await waitFor(() => assert.equal(result.current.recentConversations.length, 120));
  rerender({ projects: [], sidebarVisible: false });
  assert.equal(sessionEventListeners.size, 0);
  sendSessionEvent({ kind: 'session_upserted', sessionId: 'session-136' });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
  assert.equal(recentConversationsResponse.mock.calls.length, 3);
  const updatedRows = [rows[136], ...rows.slice(0, 136)];
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(updatedRows, limit, offset));
  rerender({ projects: [], sidebarVisible: true });
  await waitFor(() => assert.deepEqual(result.current.recentConversations, updatedRows.slice(0, 120)));
  assert.deepEqual(recentConversationsResponse.mock.calls.slice(3), [[{ limit: 100, offset: 0 }], [{ limit: 20, offset: 100 }]]);
});


test('the event pump recovers when its own live read is superseded before settling', async () => {
  const { result } = await openConversationsTab([]);
  const initialRows = result.current.recentConversations;
  let releaseRead!: (response: ReturnType<typeof recentResponse>) => void;
  recentConversationsResponse.mockImplementationOnce(
    () => new Promise<ReturnType<typeof recentResponse>>((resolve) => { releaseRead = resolve; }),
  );
  sendSessionEvent({ kind: 'websocket_reconnected' });
  await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 2));
  const updatedRows = [...initialRows].reverse();
  recentConversationsResponse.mockResolvedValue(recentResponse(updatedRows));
  sendSessionEvent({ kind: 'session_upserted', sessionId: 'session-2' });
  try {
    act(() => result.current.reloadRecentConversations());
    await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 4));
    assert.deepEqual(result.current.recentConversations, updatedRows);
  } finally {
    await act(async () => releaseRead(recentResponse(initialRows)));
  }
  assert.deepEqual(result.current.recentConversations, updatedRows);
});


test('a shifted append is not published when deletion reconciliation fails', async () => {
  const rows = Array.from({ length: 90 }, (_, i) => conversation(`session-${i}`, `Title ${i}`));
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(rows, limit, offset));
  const { result } = renderController([]);
  act(() => result.current.setSearchMode('conversations'));
  await waitFor(() => assert.equal(result.current.recentConversations.length, 40));
  let releaseAppend!: (response: ReturnType<typeof recentResponse>) => void;
  recentConversationsResponse.mockImplementationOnce(() => new Promise<ReturnType<typeof recentResponse>>((resolve) => { releaseAppend = resolve; }));
  act(() => result.current.loadMoreRecentConversations());
  await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 2));
  await act(async () => { result.current.archiveSession('session-0'); });
  recentConversationsResponse.mockResolvedValue({ ok: false, status: 503 });
  await act(async () => releaseAppend(recentResponse(rows.slice(1), 40, 40)));
  await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 3));
  await waitFor(() => assert.equal(result.current.isRecentConversationsLoading, false));
  assert.deepEqual(result.current.recentConversations, rows.slice(1, 40));
  assert.equal(result.current.recentConversationsError, true);
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(rows.slice(1), limit, offset));
  sendSessionEvent({ kind: 'websocket_reconnected' });
  await waitFor(() => assert.deepEqual(result.current.recentConversations, rows.slice(1, 81)));
});

test('incompatible prefix pages are retried without publishing their gap', async () => {
  const rows = Array.from({ length: 120 }, (_, i) => conversation(`session-${i}`, `Title ${i}`));
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(rows, limit, offset));
  const { result } = renderController([]);
  act(() => result.current.setSearchMode('conversations'));
  await waitFor(() => assert.equal(result.current.recentConversations.length, 40));
  act(() => result.current.loadMoreRecentConversations());
  await waitFor(() => assert.equal(result.current.recentConversations.length, 80));
  act(() => result.current.loadMoreRecentConversations());
  await waitFor(() => assert.equal(result.current.recentConversations.length, 120));
  const reordered = [rows[110], ...rows.slice(0, 110), ...rows.slice(111)];
  recentConversationsResponse.mockImplementationOnce(async ({ limit, offset }) => recentResponse(rows, limit, offset));
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(reordered, limit, offset));
  sendSessionEvent({ kind: 'websocket_reconnected' });
  await waitFor(() => assert.deepEqual(result.current.recentConversations, reordered));
  assert.equal(recentConversationsResponse.mock.calls.length, 7);
  assert.equal(result.current.recentConversationsHasMore, false);
});

test('an equal-total change between chunks restarts the refresh without publishing mixed rows', async () => {
  const rows = Array.from({ length: 120 }, (_, i) => conversation(`session-${i}`, `Title ${i}`));
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(rows, limit, offset, 1));
  const { result } = renderController([]);
  act(() => result.current.setSearchMode('conversations'));
  for (const length of [40, 80, 120]) {
    await waitFor(() => assert.equal(result.current.recentConversations.length, length));
    if (length < 120) act(() => result.current.loadMoreRecentConversations());
  }
  const displayed = result.current.recentConversations;
  const firstSnapshot = [rows[1], rows[0], ...rows.slice(2)];
  const nextSnapshot = [conversation('new-first', 'New conversation'), ...firstSnapshot.slice(1)];
  assert.deepEqual(firstSnapshot.slice(100), nextSnapshot.slice(100));

  let releaseRetry!: () => void;
  const retryReady = new Promise<void>((resolve) => { releaseRetry = resolve; });
  recentConversationsResponse
    .mockImplementationOnce(async ({ limit, offset }) => recentResponse(firstSnapshot, limit, offset, 2))
    .mockImplementationOnce(async ({ limit, offset }) => recentResponse(nextSnapshot, limit, offset, 3))
    .mockImplementation(async ({ limit, offset }) => {
      await retryReady;
      return recentResponse(nextSnapshot, limit, offset, 3);
    });

  sendSessionEvent({ kind: 'websocket_reconnected' });
  try {
    await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 6));
    assert.equal(result.current.recentConversations, displayed);
    assert.equal(result.current.recentConversationsTotal, 120);
    assert.equal(result.current.recentConversationsHasMore, false);
  } finally {
    await act(async () => releaseRetry());
  }
  await waitFor(() => assert.deepEqual(result.current.recentConversations, nextSnapshot));
  assert.deepEqual(recentConversationsResponse.mock.calls.slice(3), [
    [{ limit: 100, offset: 0 }], [{ limit: 20, offset: 100 }],
    [{ limit: 100, offset: 0 }], [{ limit: 20, offset: 100 }],
  ]);
});

test('a failed live refresh exposes recovery while retaining existing rows', async () => {
  const { result } = await openConversationsTab([]);
  const rows = result.current.recentConversations;
  recentConversationsResponse.mockResolvedValue({ ok: false, status: 503 });
  sendSessionEvent({ kind: 'websocket_reconnected' });
  await waitFor(() => assert.equal(result.current.recentConversationsError, true));
  assert.deepEqual(result.current.recentConversations, rows);
  recentConversationsResponse.mockResolvedValue(recentResponse([...rows].reverse()));
  act(() => result.current.reloadRecentConversations());
  await waitFor(() => assert.deepEqual(result.current.recentConversations, [...rows].reverse()));
  assert.equal(result.current.recentConversationsError, false);
});

test('bulk deletion reconciles a row added by a live refresh during deletion', async () => {
  const { result } = await openConversationsTab([]);
  const rows = result.current.recentConversations;
  let releaseDelete!: (response: { ok: boolean }) => void;
  deleteSession.mockImplementationOnce(() => new Promise<{ ok: boolean }>((resolve) => { releaseDelete = resolve; }));
  act(() => result.current.showDeleteSelectedSessionsConfirmation(['session-3']));
  let deletion!: Promise<void>;
  act(() => { deletion = result.current.confirmDeleteSessions(false); });
  recentConversationsResponse.mockResolvedValue(recentResponse([...rows, conversation('session-3', 'Three')]));
  sendSessionEvent({ kind: 'websocket_reconnected' });
  await waitFor(() => assert.equal(result.current.recentConversationsTotal, 3));
  recentConversationsResponse.mockResolvedValue(recentResponse(rows));
  await act(async () => { releaseDelete({ ok: true }); await deletion; });
  await waitFor(() => assert.equal(result.current.recentConversationsTotal, 2));
  assert.deepEqual(result.current.recentConversations, rows);
});

test('unmount cancels deferred deletion reconciliation', async () => {
  const { result, unmount } = await openConversationsTab([]);
  let releaseRead!: (response: ReturnType<typeof recentResponse>) => void;
  recentConversationsResponse.mockImplementationOnce(() => new Promise<ReturnType<typeof recentResponse>>((resolve) => { releaseRead = resolve; }));
  sendSessionEvent({ kind: 'websocket_reconnected' });
  await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 2));
  await act(async () => { result.current.archiveSession('session-1'); });
  unmount();
  await act(async () => releaseRead(recentResponse([])));
  assert.equal(recentConversationsResponse.mock.calls.length, 2);
});


test('retry preserves the 120-row depth after a failed live refresh', async () => {
  const rows = Array.from({ length: 137 }, (_, i) => conversation(`session-${i}`, `Title ${i}`));
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(rows, limit, offset));
  const { result } = renderController([]);
  act(() => result.current.setSearchMode('conversations'));
  for (const length of [40, 80, 120]) {
    await waitFor(() => assert.equal(result.current.recentConversations.length, length));
    if (length < 120) act(() => result.current.loadMoreRecentConversations());
  }
  recentConversationsResponse.mockResolvedValue({ ok: false, status: 503 });
  sendSessionEvent({ kind: 'websocket_reconnected' });
  await waitFor(() => assert.equal(result.current.recentConversationsError, true));
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(rows, limit, offset));
  // The production error action must preserve depth; manual reload still resets.
  act(() => result.current.retryRecentConversations());
  await waitFor(() => assert.equal(result.current.recentConversationsError, false));
  assert.equal(result.current.recentConversations.length, 120);
  assert.deepEqual(recentConversationsResponse.mock.calls.slice(-2), [[{ limit: 100, offset: 0 }], [{ limit: 20, offset: 100 }]]);
  act(() => result.current.reloadRecentConversations());
  await waitFor(() => assert.equal(result.current.recentConversations.length, 40));
});

test('multiple deletions share a waiting reconciliation and a later deletion gets one follow-up', async () => {
  const { result } = await openConversationsTab([]);
  const rows = result.current.recentConversations;
  let releaseRead!: (response: ReturnType<typeof recentResponse>) => void;
  recentConversationsResponse.mockImplementationOnce(() => new Promise<ReturnType<typeof recentResponse>>((resolve) => { releaseRead = resolve; }));
  act(() => result.current.reloadRecentConversations());
  await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 2));
  await act(async () => { result.current.archiveSession('session-1'); result.current.archiveSession('session-2'); });
  let releaseReconciliation!: (response: ReturnType<typeof recentResponse>) => void;
  recentConversationsResponse.mockImplementationOnce(() => new Promise<ReturnType<typeof recentResponse>>((resolve) => { releaseReconciliation = resolve; }));
  await act(async () => releaseRead(recentResponse(rows)));
  await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 3));
  await act(async () => releaseReconciliation(recentResponse([])));
  assert.equal(recentConversationsResponse.mock.calls.length, 3);

  let releaseNext!: (response: ReturnType<typeof recentResponse>) => void;
  recentConversationsResponse.mockImplementationOnce(() => new Promise<ReturnType<typeof recentResponse>>((resolve) => { releaseNext = resolve; }));
  act(() => result.current.reloadRecentConversations());
  await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 4));
  await act(async () => { result.current.archiveSession('session-1'); });
  let releaseDuring!: (response: ReturnType<typeof recentResponse>) => void;
  recentConversationsResponse.mockImplementationOnce(() => new Promise<ReturnType<typeof recentResponse>>((resolve) => { releaseDuring = resolve; }));
  await act(async () => releaseNext(recentResponse(rows)));
  await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 5));
  await act(async () => { result.current.archiveSession('session-2'); });
  recentConversationsResponse.mockResolvedValue(recentResponse([]));
  await act(async () => releaseDuring(recentResponse([rows[1]])));
  assert.equal(recentConversationsResponse.mock.calls.length, 6);
  assert.deepEqual(result.current.recentConversations, []);
});

test('collapsing again cancels an expansion waiting on an append', async () => {
  const rows = Array.from({ length: 90 }, (_, i) => conversation(`session-${i}`, `Title ${i}`));
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(rows, limit, offset));
  const { result, rerender } = renderController([]);
  act(() => result.current.setSearchMode('conversations'));
  await waitFor(() => assert.equal(result.current.recentConversations.length, 40));
  let releaseAppend!: (response: ReturnType<typeof recentResponse>) => void;
  recentConversationsResponse.mockImplementationOnce(() => new Promise<ReturnType<typeof recentResponse>>((resolve) => { releaseAppend = resolve; }));
  act(() => result.current.loadMoreRecentConversations());
  await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 2));
  rerender({ projects: [], sidebarVisible: false });
  rerender({ projects: [], sidebarVisible: true });
  rerender({ projects: [], sidebarVisible: false });
  await act(async () => releaseAppend(recentResponse(rows, 40, 40)));
  assert.equal(recentConversationsResponse.mock.calls.length, 2);
});

test('deletion during the initial read leaves the count unknown if reconciliation fails', async () => {
  const rows = Array.from({ length: 45 }, (_, i) => conversation(`session-${i}`, `Title ${i}`));
  let releaseInitial!: (response: ReturnType<typeof recentResponse>) => void;
  recentConversationsResponse.mockImplementationOnce(() => new Promise<ReturnType<typeof recentResponse>>((resolve) => { releaseInitial = resolve; }));
  const { result } = renderController([]);
  act(() => result.current.setSearchMode('conversations'));
  await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 1));
  await act(async () => { result.current.archiveSession('session-0'); });
  recentConversationsResponse.mockResolvedValue({ ok: false, status: 503 });
  await act(async () => releaseInitial(recentResponse(rows, 40)));
  await waitFor(() => assert.equal(result.current.recentConversationsError, true));
  assert.equal(result.current.recentConversations.length, 39);
  assert.equal(result.current.recentConversationsTotal, null);
});

test('unmount invalidates a multi-page refresh before it can fetch the second page', async () => {
  const rows = Array.from({ length: 137 }, (_, i) => conversation(`session-${i}`, `Title ${i}`));
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(rows, limit, offset));
  const { result, unmount } = renderController([]);
  act(() => result.current.setSearchMode('conversations'));
  for (const length of [40, 80, 120]) {
    await waitFor(() => assert.equal(result.current.recentConversations.length, length));
    if (length < 120) act(() => result.current.loadMoreRecentConversations());
  }
  let releaseRead!: (response: ReturnType<typeof recentResponse>) => void;
  recentConversationsResponse.mockImplementationOnce(() => new Promise<ReturnType<typeof recentResponse>>((resolve) => { releaseRead = resolve; }));
  sendSessionEvent({ kind: 'websocket_reconnected' });
  await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 4));
  unmount();
  await act(async () => releaseRead(recentResponse(rows, 100)));
  assert.equal(recentConversationsResponse.mock.calls.length, 4);
});


test('an overlapping append reconciles its expanded prefix and cannot hide a failed reconciliation', async () => {
  const rows = Array.from({ length: 137 }, (_, i) => conversation(`session-${i}`, `Title ${i}`));
  let ordered = rows;
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(ordered, limit, offset));
  const { result } = renderController([]);
  act(() => result.current.setSearchMode('conversations'));
  await waitFor(() => assert.equal(result.current.recentConversations.length, 40));
  act(() => result.current.loadMoreRecentConversations());
  await waitFor(() => assert.equal(result.current.recentConversations.length, 80));
  const prefix = result.current.recentConversations;
  ordered = [rows[130], ...rows.slice(0, 130), ...rows.slice(131)];
  recentConversationsResponse.mockImplementationOnce(async ({ limit, offset }) => recentResponse(ordered, limit, offset));
  recentConversationsResponse.mockResolvedValue({ ok: false, status: 503 });
  act(() => result.current.loadMoreRecentConversations());
  await waitFor(() => assert.equal(result.current.isLoadingMoreRecentConversations, false));
  assert.deepEqual(result.current.recentConversations, prefix);
  assert.equal(result.current.recentConversationsError, true);
  // A later load-more must repair the prefix before reporting more progress.
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(ordered, limit, offset));
  act(() => result.current.loadMoreRecentConversations());
  await waitFor(() => assert.deepEqual(result.current.recentConversations, ordered.slice(0, 120)));
  assert.equal(result.current.recentConversationsError, false);
  assert.deepEqual(recentConversationsResponse.mock.calls.slice(-2), [[{ limit: 100, offset: 0 }], [{ limit: 20, offset: 100 }]]);
});

test('retry after a failed append restores the prefix through the requested older page', async () => {
  const rows = Array.from({ length: 137 }, (_, i) => conversation(`session-${i}`, `Title ${i}`));
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(rows, limit, offset));
  const { result } = renderController([]);
  act(() => result.current.setSearchMode('conversations'));
  await waitFor(() => assert.equal(result.current.recentConversations.length, 40));
  act(() => result.current.loadMoreRecentConversations());
  await waitFor(() => assert.equal(result.current.recentConversations.length, 80));
  recentConversationsResponse.mockResolvedValue({ ok: false, status: 503 });
  act(() => result.current.loadMoreRecentConversations());
  await waitFor(() => assert.equal(result.current.recentConversationsError, true));
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(rows, limit, offset));
  act(() => result.current.retryRecentConversations());
  await waitFor(() => assert.equal(result.current.recentConversationsError, false));
  assert.deepEqual(result.current.recentConversations, rows.slice(0, 120));
});

for (const bulk of [false, true]) {
  test(`${bulk ? 'bulk' : 'single'} deletion reconciles an append that settled before the mutation acknowledgement`, async () => {
    const rows = Array.from({ length: 90 }, (_, i) => conversation(`session-${i}`, `Title ${i}`));
    let ordered = rows;
    recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(ordered, limit, offset));
    const { result } = renderController([]);
    act(() => result.current.setSearchMode('conversations'));
    await waitFor(() => assert.equal(result.current.recentConversations.length, 40));
    let releaseDelete!: (response: { ok: boolean }) => void;
    deleteSession.mockImplementationOnce(() => new Promise<{ ok: boolean }>((resolve) => { releaseDelete = resolve; }));
    let deletion: Promise<void> | undefined;
    if (bulk) {
      act(() => result.current.showDeleteSelectedSessionsConfirmation(['session-0']));
      act(() => { deletion = result.current.confirmDeleteSessions(false); });
    } else {
      act(() => result.current.archiveSession('session-0'));
    }
    ordered = rows.slice(1); // The server commits before its acknowledgement arrives.
    act(() => result.current.loadMoreRecentConversations());
    await waitFor(() => {
      assert.deepEqual(result.current.recentConversations, ordered.slice(0, 80));
      assert.equal(result.current.isLoadingMoreRecentConversations, false);
      assert.equal(result.current.isRecentConversationsLoading, false);
    });
    const readsBeforeAcknowledgement = recentConversationsResponse.mock.calls.length;
    await act(async () => { releaseDelete({ ok: true }); await deletion; });
    await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, readsBeforeAcknowledgement + 1));
    assert.deepEqual(result.current.recentConversations, ordered.slice(0, 80));
    assert.equal(result.current.recentConversationsTotal, 89);
    assert.deepEqual(recentConversationsResponse.mock.calls.at(-1), [{ limit: 80, offset: 0 }]);
  });
}

test('repeated retry clicks share one recovery and later errors can retry again', async () => {
  const { result } = await openConversationsTab([]);
  const rows = result.current.recentConversations;
  recentConversationsResponse.mockResolvedValue({ ok: false, status: 503 });
  sendSessionEvent({ kind: 'websocket_reconnected' });
  await waitFor(() => assert.equal(result.current.recentConversationsError, true));
  let releaseRetry!: (response: ReturnType<typeof recentResponse>) => void;
  recentConversationsResponse.mockImplementationOnce(() => new Promise<ReturnType<typeof recentResponse>>((resolve) => { releaseRetry = resolve; }));
  act(() => result.current.retryRecentConversations());
  await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 3));
  act(() => result.current.retryRecentConversations());
  await act(async () => releaseRetry(recentResponse(rows)));
  assert.equal(recentConversationsResponse.mock.calls.length, 3);
  assert.equal(result.current.recentConversationsError, false);
  sendSessionEvent({ kind: 'websocket_reconnected' });
  await waitFor(() => assert.equal(result.current.recentConversationsError, true));
  recentConversationsResponse.mockResolvedValue(recentResponse(rows));
  act(() => result.current.retryRecentConversations());
  await waitFor(() => assert.equal(result.current.recentConversationsError, false));
});

test('collapsing during a live prefix read cancels further pages', async () => {
  const rows = Array.from({ length: 137 }, (_, i) => conversation(`session-${i}`, `Title ${i}`));
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(rows, limit, offset));
  const { result, rerender } = renderController([]);
  act(() => result.current.setSearchMode('conversations'));
  for (const length of [40, 80, 120]) {
    await waitFor(() => assert.equal(result.current.recentConversations.length, length));
    if (length < 120) act(() => result.current.loadMoreRecentConversations());
  }
  let releaseRead!: (response: ReturnType<typeof recentResponse>) => void;
  recentConversationsResponse.mockImplementationOnce(() => new Promise<ReturnType<typeof recentResponse>>((resolve) => { releaseRead = resolve; }));
  sendSessionEvent({ kind: 'websocket_reconnected' });
  await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 4));
  rerender({ projects: [], sidebarVisible: false });
  await act(async () => releaseRead(recentResponse(rows, 100)));
  assert.equal(recentConversationsResponse.mock.calls.length, 4);
  assert.equal(result.current.isRecentConversationsLoading, false);
  assert.equal(result.current.recentConversations.length, 120);
});

test('reopening the sidebar refreshes the retained depth even if the previous read never settles', async () => {
  const rows = Array.from({ length: 100 }, (_, i) => conversation(`session-${i}`, `Title ${i}`));
  const { result, rerender } = await openConversationsTab([]);
  recentConversationsResponse.mockResolvedValue(recentResponse(rows, 40));
  act(() => result.current.reloadRecentConversations());
  await waitFor(() => assert.equal(result.current.recentConversations.length, 40));
  recentConversationsResponse.mockResolvedValueOnce(recentResponse(rows, 40, 40));
  act(() => result.current.loadMoreRecentConversations());
  await waitFor(() => assert.equal(result.current.recentConversations.length, 80));

  recentConversationsResponse.mockImplementationOnce(() => new Promise(() => {}));
  sendSessionEvent({ kind: 'websocket_reconnected' });
  await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 4));
  const reordered = [...rows].reverse();
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(reordered, limit, offset));
  rerender({ projects: [], sidebarVisible: false });
  rerender({ projects: [], sidebarVisible: true });
  await waitFor(() => assert.deepEqual(result.current.recentConversations, reordered.slice(0, 80)));

  act(() => result.current.loadMoreRecentConversations());
  await waitFor(() => assert.deepEqual(result.current.recentConversations, reordered));
  assert.equal(result.current.recentConversationsError, false);
});

test('leaving Conversations before the first answer does not count its recent list as answered', async () => {
  recentConversationsResponse.mockImplementationOnce(() => new Promise(() => {}));
  const { result } = renderController([]);

  act(() => result.current.setSearchMode('conversations'));
  await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 1));
  await act(async () => result.current.setSearchMode('projects'));
  assert.equal(result.current.isRecentConversationsLoading, false);
  // "New Session" names a project from this list once it is answered. The
  // cancelled read said nothing about which project was used last.
  assert.equal(result.current.hasRecentConversationsSettled, false);

  act(() => result.current.setSearchMode('conversations'));
  await waitFor(() => assert.equal(result.current.recentConversations.length, 2));
  assert.equal(result.current.hasRecentConversationsSettled, true);
});

test('a fetch rejection after hiding the live sidebar is silent', async () => {
  const { result, rerender } = await openConversationsTab([]);
  let failRead!: (error: Error) => void;
  recentConversationsResponse.mockImplementationOnce(() => new Promise((_resolve, reject) => { failRead = reject; }));
  sendSessionEvent({ kind: 'websocket_reconnected' });
  await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 2));

  rerender({ projects: [], sidebarVisible: false });
  await act(async () => failRead(new Error('connection closed')));
  assert.equal(result.current.recentConversationsError, false);
  assert.equal(result.current.isRecentConversationsLoading, false);
});

test('a deep refresh completes when every chunk responds within its deadline', async () => {
  const rows = Array.from({ length: 120 }, (_, i) => conversation(`session-${i}`, `Title ${i}`));
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(rows, limit, offset));
  const { result } = renderController([]);
  act(() => result.current.setSearchMode('conversations'));
  for (const length of [40, 80, 120]) {
    await waitFor(() => assert.equal(result.current.recentConversations.length, length));
    if (length < 120) act(() => result.current.loadMoreRecentConversations());
  }

  const reordered = [...rows].reverse();
  vi.useFakeTimers();
  try {
    recentConversationsResponse.mockImplementation(({ limit, offset }) =>
      new Promise((resolve) => setTimeout(() => resolve(recentResponse(reordered, limit, offset, 2)), 20_000)),
    );
    sendSessionEvent({ kind: 'websocket_reconnected' });
    await act(async () => vi.advanceTimersByTimeAsync(31_000));
    assert.equal(result.current.isRecentConversationsLoading, true);
    assert.deepEqual(result.current.recentConversations, rows);
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    assert.deepEqual(result.current.recentConversations, reordered);
    assert.equal(result.current.recentConversationsError, false);
  } finally {
    vi.useRealTimers();
  }
});

test('a stalled append body times out and retry reaches the accepted depth', async () => {
  const rows = Array.from({ length: 90 }, (_, i) => conversation(`session-${i}`, `Title ${i}`));
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(rows, limit, offset));
  const { result } = renderController([]);
  act(() => result.current.setSearchMode('conversations'));
  await waitFor(() => assert.equal(result.current.recentConversations.length, 40));

  vi.useFakeTimers();
  try {
    recentConversationsResponse.mockResolvedValueOnce({ ok: true, json: () => new Promise(() => {}) });
    await act(async () => result.current.loadMoreRecentConversations());
    assert.equal(result.current.isLoadingMoreRecentConversations, true);
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    assert.equal(result.current.isLoadingMoreRecentConversations, false);
    assert.equal(result.current.recentConversationsError, true);
    assert.deepEqual(result.current.recentConversations, rows.slice(0, 40));

    await act(async () => result.current.retryRecentConversations());
    assert.deepEqual(result.current.recentConversations, rows.slice(0, 80));
    assert.equal(result.current.recentConversationsError, false);
  } finally {
    vi.useRealTimers();
  }
});

test('a live read overlapping deletion leaves its new rows with no total until reconciliation succeeds', async () => {
  const rows = Array.from({ length: 50 }, (_, i) => conversation(`session-${i}`, `Title ${i}`));
  recentConversationsResponse.mockResolvedValueOnce(recentResponse(rows, 40));
  const { result } = renderController([]);
  act(() => result.current.setSearchMode('conversations'));
  await waitFor(() => assert.equal(result.current.recentConversations.length, 40));

  let releaseRead!: (response: ReturnType<typeof recentResponse>) => void;
  recentConversationsResponse.mockImplementationOnce(() => new Promise((resolve) => { releaseRead = resolve; }));
  sendSessionEvent({ kind: 'websocket_reconnected' });
  await waitFor(() => assert.equal(recentConversationsResponse.mock.calls.length, 2));
  await act(async () => { result.current.archiveSession(rows[0].sessionId); });

  // The fresh 40-row prefix has a different tail and total. The old total
  // adjusted for this deletion cannot describe the new rows.
  const newTop = conversation('new-top', 'New top');
  const newFeed = [newTop, ...rows.slice(1, 45)];
  recentConversationsResponse.mockResolvedValueOnce({ ok: false, status: 503 });
  await act(async () => releaseRead(recentResponse(newFeed, 40)));
  await waitFor(() => assert.equal(result.current.recentConversationsError, true));
  assert.deepEqual(result.current.recentConversations, newFeed.slice(0, 40));
  assert.equal(result.current.recentConversationsTotal, null);

  recentConversationsResponse.mockResolvedValueOnce(recentResponse(newFeed, 40));
  await act(async () => result.current.retryRecentConversations());
  assert.equal(result.current.recentConversationsTotal, 45);
});

test('starting a search stops live recent reads before the search debounce', async () => {
  const { result } = await openConversationsTab([]);
  vi.useFakeTimers();
  try {
    act(() => result.current.setSearchFilter('  ab  '));
    sendSessionEvent({ kind: 'websocket_reconnected' });
    await act(async () => vi.advanceTimersByTimeAsync(150));
    assert.equal(recentConversationsResponse.mock.calls.length, 1);
  } finally {
    vi.useRealTimers();
  }
});

test('clearing a conversation search refreshes the retained pages and a fresh tab starts on page one', async () => {
  const rows = Array.from({ length: 137 }, (_, i) => conversation(`session-${i}`, `Title ${i}`));
  let ordered = rows;
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(ordered, limit, offset));
  const { result, unmount } = renderController([]);
  act(() => result.current.setSearchMode('conversations'));
  for (const length of [40, 80, 120]) {
    await waitFor(() => assert.equal(result.current.recentConversations.length, length));
    if (length < 120) act(() => result.current.loadMoreRecentConversations());
  }

  vi.stubGlobal('EventSource', class extends EventTarget { close() {} });
  vi.useFakeTimers();
  try {
    act(() => result.current.setSearchFilter('  ab  '));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    assert.equal(result.current.isSearching, true);
    assert.equal(recentConversationsResponse.mock.calls.length, 3);

    ordered = [...rows].reverse();
    act(() => result.current.setSearchFilter(''));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    assert.deepEqual(recentConversationsResponse.mock.calls.slice(3), [
      [{ limit: 100, offset: 0 }], [{ limit: 20, offset: 100 }],
    ]);
    assert.deepEqual(result.current.recentConversations, ordered.slice(0, 120));

    act(() => result.current.setSearchMode('projects'));
    await act(async () => result.current.setSearchMode('conversations'));
    assert.deepEqual(recentConversationsResponse.mock.calls.at(-1), [{ limit: 40, offset: 0 }]);
    assert.deepEqual(result.current.recentConversations, ordered.slice(0, 40));
  } finally {
    unmount();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

test('load older reconciles the prefix when an external removal changes the append total', async () => {
  const rows = Array.from({ length: 80 }, (_, i) => conversation(`session-${i}`, `Title ${i}`));
  let ordered = rows;
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(ordered, limit, offset));
  const { result } = renderController([]);
  act(() => result.current.setSearchMode('conversations'));
  await waitFor(() => assert.equal(result.current.recentConversations.length, 40));

  // Another client archives the first row without a local mutation acknowledgement.
  ordered = rows.slice(1);
  await act(async () => result.current.loadMoreRecentConversations());
  assert.deepEqual(recentConversationsResponse.mock.calls.slice(1), [
    [{ limit: 40, offset: 40 }], [{ limit: 80, offset: 0 }],
  ]);
  assert.deepEqual(result.current.recentConversations, ordered);
  assert.equal(result.current.recentConversationsTotal, 79);
  assert.equal(result.current.recentConversationsHasMore, false);
});

for (const bulk of [false, true]) {
  test(`${bulk ? 'bulk' : 'single'} deletion beyond the loaded prefix hides the count if append recovery fails`, async () => {
    const rows = Array.from({ length: 90 }, (_, i) => conversation(`session-${i}`, `Title ${i}`));
    recentConversationsResponse.mockResolvedValueOnce(recentResponse(rows, 40));
    const { result } = renderController([]);
    act(() => result.current.setSearchMode('conversations'));
    await waitFor(() => assert.equal(result.current.recentConversations.length, 40));

    let releaseAppend!: (response: ReturnType<typeof recentResponse>) => void;
    recentConversationsResponse.mockImplementationOnce(() => new Promise((resolve) => { releaseAppend = resolve; }));
    await act(async () => result.current.loadMoreRecentConversations());
    const removed = rows[45].sessionId;
    if (bulk) {
      act(() => result.current.showDeleteSelectedSessionsConfirmation([removed]));
      await act(async () => { await result.current.confirmDeleteSessions(false); });
    } else {
      await act(async () => result.current.archiveSession(removed));
    }

    const remaining = rows.filter((row) => row.sessionId !== removed);
    recentConversationsResponse.mockResolvedValueOnce({ ok: false, status: 503 });
    await act(async () => releaseAppend(recentResponse(remaining, 40, 40)));
    await waitFor(() => assert.equal(result.current.recentConversationsError, true));
    assert.deepEqual(result.current.recentConversations, rows.slice(0, 40));
    assert.equal(result.current.recentConversationsTotal, null);

    recentConversationsResponse.mockResolvedValueOnce(recentResponse(remaining, 80));
    await act(async () => result.current.retryRecentConversations());
    assert.deepEqual(result.current.recentConversations, remaining.slice(0, 80));
    assert.equal(result.current.recentConversationsTotal, 89);
  });
}

test('retry after the first read on a fresh tab visit only requests page one', async () => {
  const rows = Array.from({ length: 90 }, (_, i) => conversation(`session-${i}`, `Title ${i}`));
  recentConversationsResponse.mockImplementation(async ({ limit, offset }) => recentResponse(rows, limit, offset));
  const { result } = renderController([]);
  act(() => result.current.setSearchMode('conversations'));
  await waitFor(() => assert.equal(result.current.recentConversations.length, 40));
  await act(async () => result.current.loadMoreRecentConversations());
  assert.equal(result.current.recentConversations.length, 80);

  act(() => result.current.setSearchMode('projects'));
  recentConversationsResponse.mockResolvedValueOnce({ ok: false, status: 503 });
  await act(async () => result.current.setSearchMode('conversations'));
  assert.equal(result.current.recentConversationsError, true);
  assert.equal(result.current.recentConversations.length, 80, 'keep existing rows until the retry succeeds');

  await act(async () => result.current.retryRecentConversations());
  assert.deepEqual(recentConversationsResponse.mock.calls.slice(-2), [
    [{ limit: 40, offset: 0 }], [{ limit: 40, offset: 0 }],
  ]);
  assert.deepEqual(result.current.recentConversations, rows.slice(0, 40));
  assert.equal(result.current.recentConversationsError, false);
});

for (const bulk of [false, true]) {
  test(`${bulk ? 'bulk' : 'single'} removal from Projects reconciles a conversation on an unloaded page`, async () => {
    const rows = Array.from({ length: 41 }, (_, i) => conversation(`session-${i}`, `Title ${i}`));
    const oldest = rows[40];
    recentConversationsResponse.mockResolvedValueOnce(recentResponse(rows, 40));
    const { result } = renderController([buildProject({ [oldest.sessionId]: oldest.sessionTitle })]);
    act(() => result.current.setSearchMode('conversations'));
    await waitFor(() => assert.equal(result.current.recentConversations.length, 40));
    assert.equal(result.current.recentConversationsHasMore, true);
    assert.equal(result.current.recentConversationsTotal, 41);
    act(() => result.current.setSearchMode('projects'));

    let releaseRead!: (response: ReturnType<typeof recentResponse>) => void;
    recentConversationsResponse.mockImplementationOnce(() => new Promise((resolve) => { releaseRead = resolve; }));
    if (bulk) {
      act(() => result.current.showDeleteSelectedSessionsConfirmation([oldest.sessionId]));
      await act(async () => { await result.current.confirmDeleteSessions(false); });
    } else {
      await act(async () => result.current.archiveSession(oldest.sessionId));
    }

    assert.deepEqual(recentConversationsResponse.mock.calls.slice(1), [[{ limit: 40, offset: 0 }]]);
    assert.equal(result.current.recentConversationsTotal, null);
    await act(async () => releaseRead(recentResponse(rows.slice(0, 40))));
    assert.equal(result.current.recentConversationsTotal, 40);
    assert.equal(result.current.recentConversationsHasMore, false);
  });
}
