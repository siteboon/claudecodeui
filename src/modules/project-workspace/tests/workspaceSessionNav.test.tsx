import { useSyncExternalStore } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import type { Project, ProjectSession } from '@/shared/types';

/**
 * The workspace header lists the sessions the user has open as tabs, so going
 * back to one, or starting a new one, is a click in the header and not a search
 * through the sidebar. These drive the real tab strip against a small stand-in
 * for the app's selection state: a tab click selects that session, as a click
 * on its sidebar row would.
 */

type Selection = { selectedProject: Project | null; selectedSession: ProjectSession | null };

const session = (id: string, summary: string, projectId = 'p1'): ProjectSession => (
  { id, summary, __provider: 'claude', __projectId: projectId }
);
const project = (id: string, sessions: ProjectSession[]): Project => ({
  projectId: id, path: `/${id}`, fullPath: `/${id}`, displayName: id, isStarred: false,
  sessions, sessionMeta: { hasMore: false, total: sessions.length },
});

const login = session('s1', 'Fix login bug');
const docs = session('s2', 'Write the docs');
const tests = session('s3', 'Add tests');
const billing = session('s4', 'Billing page', 'p2');
const projects = [project('p1', [login, docs, tests]), project('p2', [billing])];

// The stand-in for the app's selection: what useProjectsState would hold.
let selection: Selection = { selectedProject: projects[0], selectedSession: null };
const selectionListeners = new Set<() => void>();
const setSelection = (next: Selection) => {
  selection = next;
  selectionListeners.forEach((listener) => listener());
};

// An older session of p2 that is not on its loaded page: the app has no object for it, only what
// the server answers when it is asked about the id.
const archive = session('s9', 'Old billing export', 'p2');
const sessionsOnTheServer = new Map([[archive.id, archive]]);

// As in the app: selecting a session selects that object, and the route sync then brings the
// project into view that has the session on its loaded page. A session on no loaded page keeps
// the project that was in view.
const handleSessionSelect = vi.fn((selected: ProjectSession) => {
  setSelection({
    selectedProject: projects.find((candidate) => candidate.sessions?.some((loaded) => loaded.id === selected.id))
      ?? selection.selectedProject,
    selectedSession: selected,
  });
});
// As in the app: the route looks the id up on the server and selects the session with its project.
const handleSessionOpenById = vi.fn((sessionId: string) => {
  const found = sessionsOnTheServer.get(sessionId);
  if (found) {
    setSelection({
      selectedProject: projects.find((candidate) => candidate.projectId === found.__projectId) ?? null,
      selectedSession: found,
    });
  }
});
const handleNewSession = vi.fn((target: Project) => {
  setSelection({ selectedProject: target, selectedSession: null });
});
const renameSession = vi.fn(async () => true);

let busySessionIds = new Set<string>();
let attentionSessionIds = new Set<string>();

vi.mock('@/modules/project-workspace/context/ProjectsStateContext', () => ({
  useProjectSessionTabsState: () => {
    const current = useSyncExternalStore(
      (listener) => {
        selectionListeners.add(listener);
        return () => { selectionListeners.delete(listener); };
      },
      () => selection,
    );
    return {
      projects, ...current, attentionSessionIds, handleSessionSelect, handleSessionOpenById, handleNewSession, renameSession,
    };
  },
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => busySessionIds,
  useBackgroundSessionIdSet: () => new Set<string>(),
}));

vi.mock('@/shared/ui', () => ({
  LLMProviderLogo: () => null,
  Tooltip: ({ children }: { children: unknown }) => children,
}));

const { default: WorkspaceSessionNav } = await import('@/modules/project-workspace/WorkspaceSessionNav');
const { setSessionTabLimit } = await import('@/shared/hooks/useOpenSessionTabs');

/**
 * Makes the app read its storage again, as a newly loaded page does. It is the event a browser
 * sends when another window of the app changed the storage.
 */
const readStorageAgain = () => { window.dispatchEvent(new StorageEvent('storage')); };

const strip = () => screen.getByRole('tablist', { name: 'Open sessions' });
const tabNames = () => within(strip()).getAllByRole('tab').map((tab) => tab.textContent);
// A tab's name is its title, with its status before or after it ("Working", "New activity").
const tab = (name: string) => within(strip()).getByRole('tab', { name: new RegExp(name) });
const selectedTabName = () => within(strip()).getByRole('tab', { selected: true }).textContent;
/** The close button that belongs to a tab: the one described by that tab's title. */
const closeButtonOf = (name: string) => screen.getAllByRole('button', { name: 'Close tab' })
  .find((button) => document.getElementById(button.getAttribute('aria-describedby') ?? '')?.textContent === name);

/** Opens sessions one after the other, the way a user clicks through the sidebar. */
const openFromSidebar = (...sessions: ProjectSession[]) => {
  for (const opened of sessions) {
    act(() => { handleSessionSelect(opened); });
  }
  handleSessionSelect.mockClear();
};

const renderNav = (isMobile = false) => render(<WorkspaceSessionNav isMobile={isMobile} />);

beforeEach(() => {
  localStorage.clear();
  readStorageAgain();
  selectionListeners.clear();
  selection = { selectedProject: projects[0], selectedSession: null };
  busySessionIds = new Set();
  attentionSessionIds = new Set();
  handleSessionSelect.mockClear();
  handleSessionOpenById.mockClear();
  handleNewSession.mockClear();
  renameSession.mockClear();
});

/** Puts tabs in storage as an earlier visit left them, before the page is rendered. */
const tabsFromEarlierVisit = (...sessions: ProjectSession[]) => {
  localStorage.setItem('workspace-open-session-tabs', JSON.stringify(sessions.map((stored, index) => ({
    id: stored.id, title: stored.summary, provider: 'claude', projectId: stored.__projectId, projectName: stored.__projectId,
    lastActiveAt: index + 1,
  }))));
  readStorageAgain();
};

afterEach(() => { vi.unstubAllGlobals(); });

describe('the open session tabs', () => {
  it('shows the unsent new session as the only tab of a project with nothing open, with nothing to close', () => {
    renderNav();

    expect(tabNames()).toEqual(['New Session']);
    expect(selectedTabName()).toBe('New Session');
    expect(screen.queryByRole('button', { name: 'Close tab' })).toBeNull();
  });

  it('gives every session that is opened a tab, in the order they were opened, and selects the one in view', () => {
    renderNav();
    openFromSidebar(login, docs);

    expect(tabNames()).toEqual(['Fix login bug', 'Write the docs']);
    expect(selectedTabName()).toBe('Write the docs');
  });

  it('keeps the tabs after the page is loaded again', () => {
    const { unmount } = renderNav();
    openFromSidebar(login, docs);
    unmount();
    readStorageAgain();

    renderNav();

    expect(tabNames()).toEqual(['Fix login bug', 'Write the docs']);
  });

  it('goes back to an open session when its tab is clicked', () => {
    renderNav();
    openFromSidebar(login, docs);

    fireEvent.click(tab('Fix login bug'));

    expect(handleSessionSelect).toHaveBeenCalledTimes(1);
    expect(handleSessionSelect.mock.calls[0][0]).toMatchObject({ id: 's1', __projectId: 'p1' });
    expect(selectedTabName()).toBe('Fix login bug');
    expect(tabNames()).toEqual(['Fix login bug', 'Write the docs']);
  });

  it('does not select again when the tab in view is clicked', () => {
    renderNav();
    openFromSidebar(login);

    fireEvent.click(tab('Fix login bug'));

    expect(handleSessionSelect).not.toHaveBeenCalled();
  });

  it('names the project on a tab whose session belongs to another project than the one in view', () => {
    renderNav();
    openFromSidebar(billing, login);

    expect(within(tab('Billing page')).getByText('p2')).toBeTruthy();
    expect(within(tab('Fix login bug')).queryByText('p1')).toBeNull();
  });

  it('shows one status at a time: the spinner while a session works, the unread mark once the work has ended', () => {
    busySessionIds = new Set(['s1']);
    attentionSessionIds = new Set(['s1', 's2']);
    const { rerender } = renderNav();
    openFromSidebar(login, docs);

    // Working and unread: the spinner says so, and the mark waits.
    expect(within(tab('Fix login bug')).getByRole('img', { name: 'Working' })).toBeTruthy();
    expect(within(tab('Fix login bug')).queryByRole('img', { name: 'New activity' })).toBeNull();
    // The tab in view is being read, so it carries no mark.
    expect(within(tab('Write the docs')).queryByRole('img', { name: 'New activity' })).toBeNull();
    expect(within(tab('Write the docs')).queryByRole('img', { name: 'Working' })).toBeNull();

    busySessionIds = new Set();
    rerender(<WorkspaceSessionNav isMobile={false} />);

    expect(within(tab('Fix login bug')).queryByRole('img', { name: 'Working' })).toBeNull();
    expect(within(tab('Fix login bug')).getByRole('img', { name: 'New activity' })).toBeTruthy();
  });
});

describe('a tab whose session is not on a loaded page of its project', () => {
  it('is opened by its id, so that the project it belongs to comes into view with it', () => {
    tabsFromEarlierVisit(archive);
    renderNav();
    openFromSidebar(login);
    expect(within(tab('Old billing export')).getByText('p2')).toBeTruthy();

    fireEvent.click(tab('Old billing export'));

    expect(handleSessionOpenById).toHaveBeenCalledWith('s9');
    // No made-up session object is selected: that would keep project p1 in view.
    expect(handleSessionSelect).not.toHaveBeenCalled();
    expect(selection.selectedProject?.projectId).toBe('p2');
    expect(selectedTabName()).toBe('Old billing export');
    // Now p2 is in view, so the other tab is the one that names its project.
    expect(within(tab('Fix login bug')).getByText('p1')).toBeTruthy();
    expect(within(tab('Old billing export')).queryByText('p2')).toBeNull();
  });

  it('is opened by its id when it is the neighbour of the closed tab in view', () => {
    tabsFromEarlierVisit(archive);
    renderNav();
    openFromSidebar(login);
    fireEvent.click(tab('Old billing export'));
    act(() => { handleSessionSelect(login); });
    handleSessionOpenById.mockClear();
    // Strip order: the archive tab from the earlier visit, then "Fix login bug", which is in view.

    fireEvent.click(closeButtonOf('Fix login bug')!);

    expect(handleSessionOpenById).toHaveBeenCalledWith('s9');
    expect(tabNames()).toEqual(['Old billing export']);
    expect(selection.selectedProject?.projectId).toBe('p2');
  });

  it('keeps the title and project it was stored with while the session is looked up', () => {
    tabsFromEarlierVisit(archive);
    // The route has the id but the server has not answered yet: no title, no project.
    selection = { selectedProject: projects[0], selectedSession: { id: 's9', summary: '', __provider: 'claude' } };

    renderNav();

    expect(tabNames()).toEqual(['Old billing exportp2']);
  });
});

describe('closing a tab', () => {
  it('closes a tab that is not in view without changing the session in view', () => {
    renderNav();
    openFromSidebar(login, docs, tests);

    fireEvent.click(closeButtonOf('Fix login bug')!);

    expect(tabNames()).toEqual(['Write the docs', 'Add tests']);
    expect(selectedTabName()).toBe('Add tests');
    expect(handleSessionSelect).not.toHaveBeenCalled();
  });

  it('moves to the tab on the right when the tab in view is closed', () => {
    renderNav();
    openFromSidebar(login, docs, tests);
    fireEvent.click(tab('Write the docs'));

    fireEvent.click(closeButtonOf('Write the docs')!);

    expect(tabNames()).toEqual(['Fix login bug', 'Add tests']);
    expect(selectedTabName()).toBe('Add tests');
  });

  it('moves to the tab on the left when the last tab is the one closed', () => {
    renderNav();
    openFromSidebar(login, docs, tests);

    fireEvent.click(closeButtonOf('Add tests')!);

    expect(tabNames()).toEqual(['Fix login bug', 'Write the docs']);
    expect(selectedTabName()).toBe('Write the docs');
  });

  it('leaves the new session of the project when the only tab is closed', () => {
    renderNav();
    openFromSidebar(login);

    fireEvent.click(closeButtonOf('Fix login bug')!);

    expect(handleNewSession).toHaveBeenCalledWith(projects[0]);
    expect(tabNames()).toEqual(['New Session']);
  });

  it('goes back to the neighbour when the unsent new session is closed', () => {
    renderNav();
    openFromSidebar(login);
    fireEvent.click(screen.getByRole('button', { name: 'New tab' }));
    expect(tabNames()).toEqual(['Fix login bug', 'New Session']);

    fireEvent.click(closeButtonOf('New Session')!);

    expect(tabNames()).toEqual(['Fix login bug']);
    expect(selectedTabName()).toBe('Fix login bug');
  });

  it('closes the focused tab with Delete, and moves the focus with the arrow keys without opening sessions', () => {
    renderNav();
    openFromSidebar(login, docs, tests);
    tab('Add tests').focus();

    fireEvent.keyDown(tab('Add tests'), { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(tab('Write the docs'));
    fireEvent.keyDown(tab('Write the docs'), { key: 'Home' });
    expect(document.activeElement).toBe(tab('Fix login bug'));
    expect(handleSessionSelect).not.toHaveBeenCalled();
    expect(selectedTabName()).toBe('Add tests');

    fireEvent.keyDown(tab('Fix login bug'), { key: 'Delete' });

    expect(tabNames()).toEqual(['Write the docs', 'Add tests']);
    expect(selectedTabName()).toBe('Add tests');
    // The focus stays in the strip, on the tab that took the closed one's place.
    expect(document.activeElement).toBe(tab('Write the docs'));
  });

  it('closes the tab used longest ago when one more than the limit is opened, but never a working one', () => {
    vi.useFakeTimers();
    try {
      setSessionTabLimit(2);
      busySessionIds = new Set(['s1']);
      renderNav();
      for (const opened of [login, docs, tests]) {
        vi.advanceTimersByTime(1_000);
        act(() => { handleSessionSelect(opened); });
      }

      // "Fix login bug" is the oldest but working, so "Write the docs" made room.
      expect(tabNames()).toEqual(['Fix login bug', 'Add tests']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('starting a new session from the header', () => {
  it('starts one in the project in view with the plus button, and keeps the open tabs', () => {
    renderNav();
    openFromSidebar(login);

    fireEvent.click(screen.getByRole('button', { name: 'New tab' }));

    expect(handleNewSession).toHaveBeenCalledWith(projects[0]);
    expect(tabNames()).toEqual(['Fix login bug', 'New Session']);
    expect(selectedTabName()).toBe('New Session');
  });

  it('starts one in another project chosen from the project list', () => {
    renderNav();
    openFromSidebar(login);

    fireEvent.click(screen.getByRole('button', { name: 'Start in another project' }));
    const picker = screen.getByRole('dialog', { name: 'Start in another project' });
    expect(within(picker).getAllByRole('button').map((button) => button.textContent)).toEqual(['p1', 'p2']);
    fireEvent.click(within(picker).getByRole('button', { name: 'p2' }));

    expect(handleNewSession).toHaveBeenCalledWith(projects[1]);
    expect(screen.queryByRole('dialog')).toBeNull();
    // The open tab now belongs to another project than the one in view, so it names its project.
    expect(within(tab('Fix login bug')).getByText('p1')).toBeTruthy();
  });

  it('closes the project list with Escape and returns the focus to its button', () => {
    renderNav();
    const pickerButton = screen.getByRole('button', { name: 'Start in another project' });
    fireEvent.click(pickerButton);
    expect(screen.getByRole('dialog')).toBeTruthy();

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(pickerButton);
    expect(handleNewSession).not.toHaveBeenCalled();
  });

  it('never names one of its buttons "New Session", which is the sidebar button of that name', () => {
    renderNav();
    openFromSidebar(login);
    fireEvent.click(screen.getByRole('button', { name: 'New tab' }));

    expect(screen.queryAllByRole('button', { name: /new session/i })).toEqual([]);
  });
});

describe('renaming from a tab', () => {
  it('renames the session in view when its tab is double-clicked and a new title is entered', async () => {
    renderNav();
    openFromSidebar(login, docs);

    fireEvent.doubleClick(tab('Write the docs'));
    const field = screen.getByRole('textbox', { name: 'Session title' });
    fireEvent.change(field, { target: { value: 'Write the manual' } });
    await act(async () => { fireEvent.keyDown(field, { key: 'Enter' }); });

    expect(renameSession).toHaveBeenCalledWith('s2', 'Write the manual');
  });

  it('does not open the rename field on a tab that is not in view', () => {
    renderNav();
    openFromSidebar(login, docs);

    fireEvent.doubleClick(tab('Fix login bug'));

    expect(screen.queryByRole('textbox', { name: 'Session title' })).toBeNull();
  });
});

describe('more tabs than the header has room for', () => {
  /** Makes the strip report a width, which jsdom never lays out. */
  const giveStripWidth = (width: number) => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width);
  };

  it('moves the tabs that do not fit into a menu, and always keeps the tab in view in the strip', () => {
    giveStripWidth(360); // room for two tabs beside the strip's buttons
    renderNav();
    openFromSidebar(login, docs, tests);

    expect(tabNames()).toEqual(['Fix login bug', 'Add tests']);
    expect(selectedTabName()).toBe('Add tests');

    fireEvent.click(screen.getByRole('button', { name: '1 more open session' }));
    const menu = screen.getByRole('dialog', { name: '1 more open session' });
    fireEvent.click(within(menu).getByRole('button', { name: /^Write the docs/ }));

    expect(selectedTabName()).toBe('Write the docs');
    expect(tabNames()).toEqual(['Fix login bug', 'Write the docs']);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('does not open the menu by itself for the next tab that does not fit, after its last row was closed', () => {
    giveStripWidth(360);
    renderNav();
    openFromSidebar(login, docs, tests);
    fireEvent.click(screen.getByRole('button', { name: '1 more open session' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close tab' }));
    expect(tabNames()).toEqual(['Fix login bug', 'Add tests']);
    expect(screen.queryByRole('dialog')).toBeNull();

    openFromSidebar(billing);

    expect(screen.getByRole('button', { name: '1 more open session' })).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows every tab while the strip has not been measured', () => {
    renderNav();
    openFromSidebar(login, docs, tests, billing);

    expect(tabNames()).toHaveLength(4);
    expect(screen.queryByRole('button', { name: /more open session/ })).toBeNull();
  });
});

describe('on a phone', () => {
  it('lists the open sessions behind one button, and opens the one that is chosen', () => {
    renderNav(true);
    openFromSidebar(login, docs);
    expect(screen.queryByRole('tablist')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '2 open sessions' }));
    const list = screen.getByRole('dialog', { name: 'Open sessions' });
    expect(within(list).getByRole('button', { name: /^Write the docs/ }).getAttribute('aria-current')).toBe('true');
    fireEvent.click(within(list).getByRole('button', { name: /^Fix login bug/ }));

    expect(handleSessionSelect.mock.calls[0][0]).toMatchObject({ id: 's1' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('does not list the unsent new session as a row: the New Session row stands for it', () => {
    renderNav(true);
    openFromSidebar(login);
    act(() => { handleNewSession(projects[0]); });

    fireEvent.click(screen.getByRole('button', { name: '1 open session' }));
    const list = screen.getByRole('dialog', { name: 'Open sessions' });

    const newSessionRows = within(list).getAllByRole('button', { name: 'New Session' });
    expect(newSessionRows).toHaveLength(1);
    expect(newSessionRows[0].getAttribute('aria-current')).toBe('true');
    expect(within(list).getByRole('button', { name: /^Fix login bug/ }).getAttribute('aria-current')).toBeNull();
  });

  it('starts a new session in the project in view from the list', () => {
    renderNav(true);
    openFromSidebar(login);

    fireEvent.click(screen.getByRole('button', { name: '1 open session' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'New Session' }));

    expect(handleNewSession).toHaveBeenCalledWith(projects[0]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
