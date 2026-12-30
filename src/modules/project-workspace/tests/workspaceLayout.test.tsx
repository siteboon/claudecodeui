import { useEffect } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import type { CodeEditorDiffInfo, OpenEditorFile, Plugin, Project, ProjectSession } from '@/shared/types';
import type * as CodeEditorModule from '@/modules/code-editor';

/**
 * The workspace under the header. The main area is the open session, as its
 * chat or as its provider's CLI in a shell: one or the other. Files, Source
 * Control, the Browser, Tasks and plugins open in a panel beside it, one at a
 * time, and every open file is a tab of that same panel, with an editor of
 * its own. Where there is no room for both (a phone, a narrow window) an open
 * tool takes the whole width and the file in front floats over the page.
 *
 * Every other module is a stand-in here: what is under test is which of them
 * is on screen, which stays mounted out of sight, and what they are told.
 */

type FileOpen = (filePath: string, diffInfo?: CodeEditorDiffInfo | null) => void;

vi.mock('@/modules/chat', () => ({
  ChatInterface: ({ isActive, onFileOpen }: { isActive: boolean; onFileOpen: FileOpen }) => (
    <div data-testid="chat" data-active={String(isActive)}>
      <button type="button" onClick={() => onFileOpen('/repo/src/app.ts')}>app.ts in the chat</button>
      <button type="button" onClick={() => onFileOpen('/repo/src/app.ts', { old_string: 'a', new_string: 'b' })}>
        the edit of app.ts in the chat
      </button>
    </div>
  ),
}));

// How many times a terminal was mounted, each of which opens a connection to the shell.
let shellMounts = 0;
vi.mock('@/modules/standalone-shell', () => ({
  StandaloneShell: function StandaloneShell() {
    useEffect(() => { shellMounts += 1; }, []);
    return <div data-testid="shell" />;
  },
}));

vi.mock('@/modules/file-tree', () => ({
  FileTree: ({ selectedProject, onFileOpen, isVisible, refreshSignal }: {
    selectedProject: Project; onFileOpen: FileOpen; isVisible: boolean; refreshSignal: number;
  }) => (
    <div data-testid="files" data-visible={String(isVisible)} data-project={selectedProject.projectId} data-refresh={refreshSignal}>
      {/* Uncontrolled: what was typed is only still there if the tree was never unmounted. */}
      <input aria-label="Search files" />
      <button type="button" onClick={() => onFileOpen('/repo/README.md')}>README.md in the tree</button>
      <button type="button" onClick={() => onFileOpen('/repo/docs/README.md')}>docs/README.md in the tree</button>
      <button type="button" onClick={() => onFileOpen('/repo/package.json')}>package.json in the tree</button>
    </div>
  ),
}));

vi.mock('@/modules/git-panel', () => ({
  GitPanel: ({ selectedProject, isVisible, refreshSignal }: { selectedProject: Project; isVisible: boolean; refreshSignal: number }) => (
    <div data-testid="git" data-visible={String(isVisible)} data-project={selectedProject.projectId} data-refresh={refreshSignal} />
  ),
}));

let installedPlugins: Plugin[] = [];
// Whether the list of plugins is still on its way from the server.
let pluginsLoading = false;
vi.mock('@/modules/plugins', () => ({
  usePlugins: () => ({ plugins: installedPlugins, loading: pluginsLoading, pluginsError: null }),
  PluginIcon: () => null,
  PluginTabContent: ({ pluginName }: { pluginName: string }) => <div data-testid={`plugin-${pluginName}`} />,
}));

// Null until the server has said whether Browser Use is on.
let browserEnabled: boolean | null = false;
// Whether the engine of the Browser is the one the user shares with the agent.
let browserIsCoBrowse = false;
vi.mock('@/modules/browser-use', () => ({
  useBrowserUseEnabled: () => ({ browserUseEnabled: browserEnabled, isCoBrowse: browserIsCoBrowse }),
  BrowserUsePanel: ({ isVisible }: { isVisible: boolean }) => <div data-testid="browser" data-visible={String(isVisible)} />,
}));

let tasksEnabled = false;
// Null until the server has said whether TaskMaster is installed.
let taskMasterInstalled: boolean | null = true;
vi.mock('@/modules/task-master', () => ({
  useTasksSettings: () => ({ tasksEnabled, isTaskMasterInstalled: taskMasterInstalled }),
  useTaskMasterProjectSync: () => undefined,
  TaskMasterPanel: ({ isVisible }: { isVisible: boolean }) => <div data-testid="tasks" data-visible={String(isVisible)} />,
}));

// The sessions an agent is working in.
let busySessionIds: ReadonlySet<string> = new Set();
vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => busySessionIds,
}));

type PaletteOps = { openFile: (path: string) => void; openDirectory: (path: string) => void };
let paletteOps: PaletteOps | null = null;
vi.mock('@/modules/command-palette', () => ({
  usePaletteOpsRegister: (ops: PaletteOps) => { paletteOps = ops; },
}));

// The real list of open files, with a stand-in for the editor of each.
vi.mock('@/modules/code-editor', async () => {
  const { useOpenFiles } = await vi.importActual<typeof CodeEditorModule>('@/modules/code-editor');

  type EditorPaneProps = {
    openFile: OpenEditorFile;
    isFloating: boolean;
    isInView: boolean;
    isExpanded: boolean;
    onClose: (key: string) => void;
    onPopOut: (key: string) => void;
    onUnsavedChangesChange: (key: string, hasUnsavedChanges: boolean) => void;
  };

  function EditorPane({ openFile, isFloating, isInView, isExpanded, onClose, onPopOut, onUnsavedChangesChange }: EditorPaneProps) {
    const name = `${openFile.file.name}${openFile.isDiff ? ' (diff)' : ''}`;
    return (
      <div
        data-testid="editor"
        data-file={name}
        data-path={openFile.file.path}
        data-project={openFile.file.projectId}
        data-floating={String(isFloating)}
        data-expanded={String(isExpanded)}
        data-in-view={String(isInView)}
      >
        {/* Uncontrolled: the text is only still there if the editor was never unmounted. Typing
            makes the file unsaved, which the real editor reports the same way. */}
        <textarea aria-label={`Text of ${name}`} onChange={() => onUnsavedChangesChange(openFile.key, true)} />
        {/* The editor's own X, which has asked about unsaved text by the time it reports. */}
        <button type="button" onClick={() => onClose(openFile.key)}>{`Close the editor of ${name}`}</button>
        <button type="button" onClick={() => onPopOut(openFile.key)}>{`Pop out ${name}`}</button>
      </div>
    );
  }

  return { EditorPane, useOpenFiles };
});

vi.mock('@/shared/context/UiPreferencesContext', () => ({
  useUiPreferences: () => ({ showRawParameters: false, showThinking: false, sendByCtrlEnter: false }),
}));

vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ connectionStatus: 'connected' }),
}));

vi.mock('@/modules/project-workspace/WorkspaceSessionNav', () => ({ default: () => null }));

const { default: WorkspaceMain } = await import('@/modules/project-workspace/WorkspaceMain');
const { useWorkspaceViews } = await import('@/modules/project-workspace/hooks/useWorkspaceViews');

const project = (projectId: string): Project => ({
  projectId, path: `/${projectId}`, fullPath: `/${projectId}`, displayName: projectId, isStarred: false,
  sessions: [], sessionMeta: { hasMore: false, total: 0 },
});
const session: ProjectSession = { id: 's1', summary: 'Fix login bug', __provider: 'claude', __projectId: 'project-1' };

const plugin = (name: string, displayName: string): Plugin => ({
  name, displayName, version: '1.0.0', description: '', author: '', icon: 'icon.svg', type: 'module', slot: 'tab',
  entry: 'index.js', server: null, permissions: [], enabled: true, serverRunning: false, dirName: name, repoUrl: null,
});

/** The workspace with its layout held by the real hook, as the app holds it. */
function Workspace({ isMobile = false, selectedProject = project('project-1') }: { isMobile?: boolean; selectedProject?: Project | null }) {
  const views = useWorkspaceViews();
  return (
    <WorkspaceMain
      selectedProject={selectedProject}
      selectedSession={session}
      views={views}
      ws={null}
      sendMessage={() => undefined}
      isMobile={isMobile}
      onMenuClick={() => undefined}
      isLoading={false}
      onNavigateToSession={() => undefined}
      onNewSession={() => undefined}
      onSessionEstablished={() => undefined}
      onShowSettings={() => undefined}
      externalMessageUpdate={0}
      newSessionTrigger={0}
      onProjectSelect={() => undefined}
      onProjectsRefresh={() => undefined}
      onRenameSession={async () => true}
    />
  );
}

// The width the workspace measures for the row that holds the main view and the panel.
let rowWidth = 1200;
// Tells the workspace that the row was resized, as the browser does when the window is.
let reportRowResize: () => void = () => undefined;
const resizeRowTo = (width: number) => {
  rowWidth = width;
  act(() => reportRowResize());
};

/**
 * Tailwind's stylesheet is not loaded in these tests, so "on screen" is read from the classes:
 * an element is out of sight when it or something around it carries `hidden`.
 */
const isOnScreen = (element: HTMLElement) => element.closest('.hidden') === null;

const mainView = (name: string) => within(screen.getByRole('tablist', { name: 'Workspace views' })).getByRole('tab', { name });
const tool = (name: string) => within(screen.getByRole('toolbar', { name: 'Side panel' })).getByRole('button', { name });
const panel = () => screen.queryByRole('complementary', { name: 'Side panel' });
const openPanel = () => screen.getByRole('complementary', { name: 'Side panel' });
/** What a tab reads, without the words that mark a file as unsaved for a screen reader. */
const tabText = (tab: HTMLElement) => (tab.textContent ?? '').replace(/Unsaved changes$/, '');
const panelTabs = () => within(openPanel()).getAllByRole('tab').map(tabText);
const panelTab = (name: string) => within(openPanel()).getByRole('tab', { name });
const frontPanelTab = () => tabText(within(openPanel()).getByRole('tab', { selected: true }));
const chat = () => screen.getByTestId('chat');
/** The editor of an open file, on screen or not. A diff is named `app.ts (diff)`. */
const editorOf = (name: string, projectId?: string) => {
  const found = screen.getAllByTestId('editor').filter((editor) => (
    editor.dataset.file === name && (projectId === undefined || editor.dataset.project === projectId)
  ));
  if (found.length !== 1) throw new Error(`${found.length} editors of ${name}`);
  return found[0];
};
const openEditors = () => screen.queryAllByTestId('editor').map((editor) => editor.dataset.file);
const textOf = (name: string) => screen.getByLabelText<HTMLTextAreaElement>(`Text of ${name}`);
const typeIn = (name: string, text: string) => fireEvent.change(textOf(name), { target: { value: text } });
const openFromTree = (name: string) => fireEvent.click(screen.getByRole('button', { name: `${name} in the tree` }));
const openFromChat = () => fireEvent.click(screen.getByRole('button', { name: 'app.ts in the chat' }));
/** The close button on a file's tab, found through the tab it sits beside. */
const closeButtonOf = (tabName: string) => {
  const button = panelTab(tabName).parentElement?.querySelector<HTMLElement>('button[aria-label="Close file"]');
  if (!button) throw new Error(`no close button on the tab of ${tabName}`);
  return button;
};
const closePanelButton = () => within(openPanel()).getByRole('button', { name: 'Close side panel' });
/** What assistive technology calls the tab of a file that has unsaved text. */
const unsaved = (name: string) => `${name} Unsaved changes`;

beforeEach(() => {
  localStorage.clear();
  rowWidth = 1200;
  installedPlugins = [];
  pluginsLoading = false;
  browserEnabled = false;
  browserIsCoBrowse = false;
  tasksEnabled = false;
  taskMasterInstalled = true;
  busySessionIds = new Set();
  shellMounts = 0;
  paletteOps = null;
  reportRowResize = () => undefined;
  vi.stubGlobal('ResizeObserver', class {
    constructor(onResize: () => void) { reportRowResize = onResize; }
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => rowWidth);
  Element.prototype.scrollIntoView = () => undefined;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the main area', () => {
  it('shows the chat, with no panel, until a tool is opened', () => {
    render(<Workspace />);

    expect(isOnScreen(chat())).toBe(true);
    expect(chat().dataset.active).toBe('true');
    expect(screen.queryByTestId('shell')).toBeNull();
    expect(panel()).toBeNull();
  });

  it('shows the shell in place of the chat, and the chat again, without losing the chat', () => {
    render(<Workspace />);
    const chatBefore = chat();

    fireEvent.click(mainView('Shell'));

    expect(screen.getByTestId('shell')).toBeTruthy();
    expect(isOnScreen(chat())).toBe(false);
    expect(chat().dataset.active).toBe('false');

    fireEvent.click(mainView('Chat'));

    expect(screen.queryByTestId('shell')).toBeNull();
    expect(isOnScreen(chat())).toBe(true);
    // The same element: the conversation was hidden, not thrown away and loaded again.
    expect(chat()).toBe(chatBefore);
  });
});

describe('a tool in the side panel', () => {
  it('opens beside the chat, which stays on screen', () => {
    render(<Workspace />);

    fireEvent.click(tool('Files'));

    expect(isOnScreen(screen.getByTestId('files'))).toBe(true);
    expect(isOnScreen(chat())).toBe(true);
    expect(chat().dataset.active).toBe('true');
    expect(panelTabs()).toEqual(['Files']);
    expect(mainView('Chat').getAttribute('aria-selected')).toBe('true');
  });

  it('opens beside the shell just the same', () => {
    render(<Workspace />);
    fireEvent.click(mainView('Shell'));

    fireEvent.click(tool('Source Control'));

    expect(screen.getByTestId('shell')).toBeTruthy();
    expect(isOnScreen(screen.getByTestId('git'))).toBe(true);
  });

  it('gives way to the next tool, and still has what was typed in it on the way back', () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    fireEvent.change(screen.getByLabelText('Search files'), { target: { value: 'login' } });

    fireEvent.click(tool('Source Control'));

    expect(panelTabs()).toEqual(['Source Control']);
    expect(isOnScreen(screen.getByTestId('git'))).toBe(true);
    expect(isOnScreen(screen.getByTestId('files'))).toBe(false);
    expect(screen.getByTestId('files').dataset.visible).toBe('false');

    fireEvent.click(tool('Files'));

    expect(isOnScreen(screen.getByTestId('files'))).toBe(true);
    expect(screen.getByTestId('files').dataset.visible).toBe('true');
    expect(screen.getByLabelText<HTMLInputElement>('Search files').value).toBe('login');
    expect(screen.getByTestId('git').dataset.visible).toBe('false');
  });

  it('closes on a second click on its icon, or on the panel\'s close button, and keeps what was in it', () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    fireEvent.change(screen.getByLabelText('Search files'), { target: { value: 'login' } });

    fireEvent.click(tool('Files'));
    expect(panel()).toBeNull();
    expect(isOnScreen(screen.getByTestId('files'))).toBe(false);

    fireEvent.click(tool('Files'));
    expect(screen.getByLabelText<HTMLInputElement>('Search files').value).toBe('login');

    fireEvent.click(within(openPanel()).getByRole('button', { name: 'Close side panel' }));
    expect(panel()).toBeNull();
    expect(tool('Files').getAttribute('aria-pressed')).toBe('false');
  });

  it('is not mounted before it is first opened', () => {
    render(<Workspace />);

    expect(screen.queryByTestId('files')).toBeNull();
    expect(screen.queryByTestId('git')).toBeNull();
  });

  it('does not follow the workspace to another project while it is out of sight', () => {
    const { rerender } = render(<Workspace />);
    fireEvent.click(tool('Source Control'));
    fireEvent.click(tool('Files'));

    rerender(<Workspace selectedProject={project('project-2')} />);

    // The tool on screen works on the project in view; the hidden one asks nothing about it.
    expect(screen.getByTestId('files').dataset.project).toBe('project-2');
    expect(screen.getByTestId('git').dataset.project).toBe('project-1');

    fireEvent.click(tool('Source Control'));

    expect(screen.getByTestId('git').dataset.project).toBe('project-2');
  });

  it('keeps only the plugin used last, of the plugins', () => {
    installedPlugins = [plugin('stats', 'Project Stats'), plugin('notes', 'Notes')];
    render(<Workspace />);

    fireEvent.click(tool('Project Stats'));
    expect(panelTabs()).toEqual(['Project Stats']);
    fireEvent.click(tool('Notes'));

    expect(screen.queryByTestId('plugin-stats')).toBeNull();
    expect(isOnScreen(screen.getByTestId('plugin-notes'))).toBe(true);

    fireEvent.click(tool('Files'));

    expect(isOnScreen(screen.getByTestId('plugin-notes'))).toBe(false);
  });

  it('closes when the feature behind it is switched off', () => {
    tasksEnabled = true;
    const { rerender } = render(<Workspace />);
    fireEvent.click(tool('Tasks'));
    expect(screen.getByTestId('tasks').dataset.visible).toBe('true');

    tasksEnabled = false;
    rerender(<Workspace />);

    expect(panel()).toBeNull();
  });

  it('is still open after a reload once the server says that its feature is on', () => {
    localStorage.setItem('workspace-side-tool', 'tasks');
    tasksEnabled = true;
    taskMasterInstalled = null;
    const { rerender, unmount } = render(<Workspace />);

    taskMasterInstalled = true;
    rerender(<Workspace />);

    expect(panelTabs()).toEqual(['Tasks']);
    expect(screen.getByTestId('tasks').dataset.visible).toBe('true');
    unmount();

    localStorage.setItem('workspace-side-tool', 'browser');
    browserEnabled = null;
    const browserView = render(<Workspace />);

    browserEnabled = true;
    browserView.rerender(<Workspace />);

    expect(panelTabs()).toEqual(['Browser']);
    expect(screen.getByTestId('browser').dataset.visible).toBe('true');
  });

  it('is called Co-browse, on its button and on its tab, while the Browser runs the engine shared with the agent', () => {
    browserEnabled = true;
    const { rerender } = render(<Workspace />);
    fireEvent.click(tool('Browser'));
    expect(panelTabs()).toEqual(['Browser']);

    browserIsCoBrowse = true;
    rerender(<Workspace />);

    expect(panelTabs()).toEqual(['Co-browse']);
    expect(tool('Co-browse').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('browser').dataset.visible).toBe('true');
  });

  it('closes after a reload once the server says that its feature is off', () => {
    localStorage.setItem('workspace-side-tool', 'browser');
    browserEnabled = null;
    const { rerender } = render(<Workspace />);

    browserEnabled = false;
    rerender(<Workspace />);

    expect(panel()).toBeNull();
  });

  it('closes when the plugin in it is switched off or is no longer installed', () => {
    installedPlugins = [plugin('stats', 'Project Stats')];
    const { rerender, unmount } = render(<Workspace />);
    fireEvent.click(tool('Project Stats'));
    expect(panelTabs()).toEqual(['Project Stats']);

    installedPlugins = [{ ...plugin('stats', 'Project Stats'), enabled: false }];
    rerender(<Workspace />);

    expect(panel()).toBeNull();
    unmount();

    // Saved by an earlier visit, and uninstalled since: on a phone its empty panel would
    // otherwise cover the chat.
    localStorage.setItem('workspace-side-tool', 'plugin:gone');
    installedPlugins = [];
    pluginsLoading = true;
    const phone = render(<Workspace isMobile />);

    pluginsLoading = false;
    phone.rerender(<Workspace isMobile />);

    expect(panel()).toBeNull();
    expect(isOnScreen(chat())).toBe(true);
  });

  it('keeps a saved plugin open while the list of plugins is still loading', () => {
    localStorage.setItem('workspace-side-tool', 'plugin:stats');
    pluginsLoading = true;
    const { rerender } = render(<Workspace />);

    installedPlugins = [plugin('stats', 'Project Stats')];
    pluginsLoading = false;
    rerender(<Workspace />);

    expect(panelTabs()).toEqual(['Project Stats']);
  });

  it('is told to read the project again when an agent finishes a run, the tool in view and no other', () => {
    busySessionIds = new Set(['s1']);
    const { rerender } = render(<Workspace />);
    fireEvent.click(tool('Source Control'));
    fireEvent.click(tool('Files'));
    const signalAtStart = screen.getByTestId('files').dataset.refresh;

    // Another session starts working: nothing was written yet.
    busySessionIds = new Set(['s1', 's2']);
    rerender(<Workspace />);
    expect(screen.getByTestId('files').dataset.refresh).toBe(signalAtStart);

    busySessionIds = new Set(['s2']);
    rerender(<Workspace />);

    expect(screen.getByTestId('files').dataset.refresh).not.toBe(signalAtStart);
    expect(screen.getByTestId('files').dataset.visible).toBe('true');
    expect(screen.getByTestId('git').dataset.visible).toBe('false');
  });

  it('hands the keyboard to its icon in the header when its close button is used', () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    const closeButton = within(openPanel()).getByRole('button', { name: 'Close side panel' });
    closeButton.focus();

    fireEvent.click(closeButton);

    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(tool('Files'));
  });

  it('leaves the keyboard where it is when the panel closes while it is somewhere else', () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    mainView('Shell').focus();

    fireEvent.click(within(openPanel()).getByRole('button', { name: 'Close side panel' }));

    expect(document.activeElement).toBe(mainView('Shell'));
  });

  it('is open again after a reload, beside the main view that was chosen', () => {
    const { unmount } = render(<Workspace />);
    fireEvent.click(mainView('Shell'));
    fireEvent.click(tool('Files'));
    unmount();

    render(<Workspace />);

    expect(screen.getByTestId('shell')).toBeTruthy();
    expect(panelTabs()).toEqual(['Files']);
  });
});

describe('a file in the side panel', () => {
  it('opens from the tree as a tab in front of Files, and the Files tab brings the tree back', () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));

    openFromTree('README.md');

    expect(panelTabs()).toEqual(['Files', 'README.md']);
    expect(frontPanelTab()).toBe('README.md');
    expect(isOnScreen(editorOf('README.md'))).toBe(true);
    expect(editorOf('README.md').dataset.floating).toBe('false');
    expect(isOnScreen(screen.getByTestId('files'))).toBe(false);
    expect(isOnScreen(chat())).toBe(true);

    typeIn('README.md', 'edited');
    fireEvent.click(panelTab('Files'));

    expect(isOnScreen(screen.getByTestId('files'))).toBe(true);
    expect(isOnScreen(editorOf('README.md'))).toBe(false);

    fireEvent.click(panelTab(unsaved('README.md')));

    // The editor was hidden, not unmounted: the text typed into it is still there.
    expect(textOf('README.md').value).toBe('edited');
  });

  it('only takes Escape and the save key while it is the tab in front', () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    openFromTree('README.md');
    expect(editorOf('README.md').dataset.inView).toBe('true');

    fireEvent.click(panelTab('Files'));

    // Behind the tree the editor is still mounted, and a key pressed in the tree is not for it.
    expect(editorOf('README.md').dataset.inView).toBe('false');

    fireEvent.click(panelTab('README.md'));

    expect(editorOf('README.md').dataset.inView).toBe('true');
  });

  it('moves between its tab and the tool\'s with the arrow keys', () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    openFromTree('README.md');

    fireEvent.keyDown(panelTab('README.md'), { key: 'ArrowLeft' });

    expect(frontPanelTab()).toBe('Files');
    expect(document.activeElement).toBe(panelTab('Files'));
    // One stop for the Tab key: the tab in front.
    expect(panelTab('Files').tabIndex).toBe(0);
    expect(panelTab('README.md').tabIndex).toBe(-1);

    fireEvent.keyDown(panelTab('Files'), { key: 'End' });

    expect(frontPanelTab()).toBe('README.md');
    expect(within(openPanel()).getByRole('tabpanel', { name: 'README.md' })).toBeTruthy();
  });

  it('hands the keyboard to the main view\'s tab when the panel that only held it is closed', () => {
    render(<Workspace />);
    openFromChat();
    closePanelButton().focus();

    fireEvent.click(closePanelButton());

    expect(document.activeElement).toBe(mainView('Chat'));
  });

  it('opens from the chat in a panel of its own when no tool is open, and the panel goes when the file closes', () => {
    render(<Workspace />);

    openFromChat();

    expect(panelTabs()).toEqual(['app.ts']);
    expect(isOnScreen(editorOf('app.ts'))).toBe(true);
    expect(isOnScreen(chat())).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Close file' }));

    expect(panel()).toBeNull();
    expect(openEditors()).toEqual([]);
  });

  it('goes behind the tool when the tool\'s icon in the header is clicked, and only the next click closes the panel', () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    openFromTree('README.md');

    fireEvent.click(tool('Files'));

    expect(frontPanelTab()).toBe('Files');
    expect(panelTabs()).toEqual(['Files', 'README.md']);

    fireEvent.click(tool('Files'));

    // The icon of the tool on screen closes the panel, with everything in it.
    expect(panel()).toBeNull();
  });

  it('stays open, out of sight, when the panel is closed, and is a tab again when a tool is opened', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    openFromTree('README.md');
    typeIn('README.md', 'edited');

    fireEvent.click(closePanelButton());

    expect(panel()).toBeNull();
    // Nothing is lost by closing the panel, so there is nothing to ask.
    expect(confirm).not.toHaveBeenCalled();
    expect(isOnScreen(editorOf('README.md'))).toBe(false);
    expect(editorOf('README.md').dataset.inView).toBe('false');

    fireEvent.click(tool('Source Control'));

    // The tool that was asked for is in front; the file is one tab away, as it was left.
    expect(panelTabs()).toEqual(['Source Control', 'README.md']);
    expect(frontPanelTab()).toBe('Source Control');

    fireEvent.click(panelTab(unsaved('README.md')));

    expect(textOf('README.md').value).toBe('edited');
  });

  it('comes back with the others when another file is opened after the panel was closed', () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    openFromTree('README.md');
    fireEvent.click(closePanelButton());

    openFromChat();

    expect(panelTabs()).toEqual(['README.md', 'app.ts']);
    expect(frontPanelTab()).toBe('app.ts');
  });

  it('gives its place back to the tool when it is popped out into its own window', () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    openFromTree('README.md');
    typeIn('README.md', 'edited');

    fireEvent.click(screen.getByRole('button', { name: 'Pop out README.md' }));

    expect(panelTabs()).toEqual(['Files']);
    expect(isOnScreen(screen.getByTestId('files'))).toBe(true);
    expect(editorOf('README.md').dataset.floating).toBe('true');
    // Floating, the editor draws itself over the page: nothing around it may hide it.
    expect(isOnScreen(editorOf('README.md'))).toBe(true);
    expect(textOf('README.md').value).toBe('edited');

    fireEvent.click(screen.getByRole('button', { name: 'Close the editor of README.md' }));

    expect(openEditors()).toEqual([]);
    expect(panelTabs()).toEqual(['Files']);
  });

  it('leaves Escape and the save key to the popped-out file, not to the tab behind it', () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    openFromTree('README.md');
    fireEvent.click(panelTab('Files'));
    openFromTree('package.json');

    fireEvent.click(screen.getByRole('button', { name: 'Pop out package.json' }));

    // The tab behind the window shows, and a key pressed in the window is not for it: it would
    // be saved or closed along with the file the user is in.
    expect(frontPanelTab()).toBe('README.md');
    expect(isOnScreen(editorOf('README.md'))).toBe(true);
    expect(editorOf('README.md').dataset.inView).toBe('false');

    fireEvent.click(screen.getByRole('button', { name: 'Close the editor of package.json' }));

    expect(editorOf('README.md').dataset.inView).toBe('true');
  });

  it('gives its place to the tab beside it when popped out, the one that stays in front when it then closes', () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    openFromTree('README.md');
    fireEvent.click(panelTab('Files'));
    openFromTree('package.json');
    openFromChat();
    fireEvent.click(panelTab('README.md'));

    fireEvent.click(screen.getByRole('button', { name: 'Pop out README.md' }));

    expect(panelTabs()).toEqual(['Files', 'package.json', 'app.ts']);
    expect(frontPanelTab()).toBe('package.json');

    fireEvent.click(screen.getByRole('button', { name: 'Close the editor of README.md' }));

    expect(frontPanelTab()).toBe('package.json');
  });

  it('floats by itself when popped out of a panel that held nothing else', () => {
    render(<Workspace />);
    openFromChat();

    fireEvent.click(screen.getByRole('button', { name: 'Pop out app.ts' }));

    expect(panel()).toBeNull();
    expect(editorOf('app.ts').dataset.floating).toBe('true');
    expect(isOnScreen(editorOf('app.ts'))).toBe(true);
  });

  it('opens with Files behind it when the command palette opens a file, and Files alone for a folder', () => {
    const { unmount } = render(<Workspace />);

    act(() => paletteOps?.openFile('/repo/src/app.ts'));

    expect(panelTabs()).toEqual(['Files', 'app.ts']);
    expect(frontPanelTab()).toBe('app.ts');
    unmount();
    localStorage.clear();

    render(<Workspace />);
    act(() => paletteOps?.openDirectory('/repo/src'));

    expect(panelTabs()).toEqual(['Files']);
  });
});

describe('several files in the side panel', () => {
  it('each get a tab, in the order they were opened, and keep their own text behind the others', () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    openFromTree('README.md');
    typeIn('README.md', 'readme edited');
    fireEvent.click(panelTab('Files'));
    openFromTree('package.json');
    openFromChat();

    expect(panelTabs()).toEqual(['Files', 'README.md', 'package.json', 'app.ts']);
    expect(frontPanelTab()).toBe('app.ts');
    // One editor on screen, and only that one takes the keys.
    expect(openEditors().filter((name) => isOnScreen(editorOf(name as string)))).toEqual(['app.ts']);
    expect(editorOf('README.md').dataset.inView).toBe('false');
    expect(editorOf('app.ts').dataset.inView).toBe('true');

    fireEvent.click(panelTab(unsaved('README.md')));

    expect(frontPanelTab()).toBe('README.md');
    expect(isOnScreen(editorOf('README.md'))).toBe(true);
    expect(isOnScreen(editorOf('app.ts'))).toBe(false);
    expect(textOf('README.md').value).toBe('readme edited');
  });

  it('do not get a second tab for a file that is open: its tab comes to the front', () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    openFromTree('README.md');
    typeIn('README.md', 'edited');
    fireEvent.click(panelTab('Files'));
    openFromTree('package.json');
    fireEvent.click(panelTab('Files'));

    openFromTree('README.md');

    expect(panelTabs()).toEqual(['Files', 'README.md', 'package.json']);
    expect(frontPanelTab()).toBe('README.md');
    expect(textOf('README.md').value).toBe('edited');
  });

  it('show an edit of a file as a tab of its own, marked as a diff, beside the file', () => {
    render(<Workspace />);
    openFromChat();

    fireEvent.click(screen.getByRole('button', { name: 'the edit of app.ts in the chat' }));

    expect(within(openPanel()).getAllByRole('tab').map((tab) => tab.getAttribute('aria-selected'))).toEqual(['false', 'true']);
    expect(panelTab('app.ts diff')).toBeTruthy();
    expect(openEditors()).toEqual(['app.ts', 'app.ts (diff)']);
    expect(isOnScreen(editorOf('app.ts (diff)'))).toBe(true);
  });

  it('are told apart by their folder when they share a name', () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    openFromTree('README.md');
    expect(panelTabs()).toEqual(['Files', 'README.md']);
    fireEvent.click(panelTab('Files'));

    openFromTree('docs/README.md');

    expect(panelTabs()).toEqual(['Files', 'repo/README.md', 'docs/README.md']);
    // The whole path is on the tab for the pointer.
    expect(panelTab('docs/README.md').title).toBe('/repo/docs/README.md');
  });

  it('close one at a time from the button on the tab, and the tab beside it comes to the front', () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    openFromTree('README.md');
    fireEvent.click(panelTab('Files'));
    openFromTree('package.json');
    openFromChat();
    fireEvent.click(panelTab('package.json'));

    fireEvent.click(closeButtonOf('package.json'));

    expect(panelTabs()).toEqual(['Files', 'README.md', 'app.ts']);
    expect(frontPanelTab()).toBe('app.ts');
    expect(openEditors()).toEqual(['README.md', 'app.ts']);

    // A tab behind the others closes without changing what is on screen.
    fireEvent.click(closeButtonOf('README.md'));

    expect(panelTabs()).toEqual(['Files', 'app.ts']);
    expect(isOnScreen(editorOf('app.ts'))).toBe(true);

    fireEvent.click(closeButtonOf('app.ts'));

    // No file left: the tool is what the panel shows.
    expect(panelTabs()).toEqual(['Files']);
    expect(isOnScreen(screen.getByTestId('files'))).toBe(true);
  });

  it('close with the Delete key on a tab and with a middle click on it', () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    openFromTree('README.md');
    fireEvent.click(panelTab('Files'));
    openFromTree('package.json');

    fireEvent.keyDown(panelTab('package.json'), { key: 'Delete' });

    expect(panelTabs()).toEqual(['Files', 'README.md']);

    fireEvent(panelTab('README.md'), new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));

    expect(panelTabs()).toEqual(['Files']);

    // Delete on the tool's tab closes nothing.
    fireEvent.keyDown(panelTab('Files'), { key: 'Delete' });

    expect(panelTabs()).toEqual(['Files']);
  });

  it('leave the keyboard on the tab that takes the place of the one closed with it', () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    openFromTree('README.md');
    fireEvent.click(panelTab('Files'));
    openFromTree('package.json');
    panelTab('package.json').focus();

    fireEvent.keyDown(panelTab('package.json'), { key: 'Delete' });

    expect(document.activeElement).toBe(panelTab('README.md'));

    closeButtonOf('README.md').focus();
    fireEvent.click(closeButtonOf('README.md'));

    expect(document.activeElement).toBe(panelTab('Files'));
  });

  it('hand the keyboard to the main view\'s tab when the last one closes a panel with no tool', () => {
    render(<Workspace />);
    openFromChat();
    closeButtonOf('app.ts').focus();

    fireEvent.click(closeButtonOf('app.ts'));

    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(mainView('Chat'));
  });

  it('leave the keyboard on the tab in front when a file is closed from inside its editor', () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    openFromTree('README.md');
    fireEvent.click(panelTab('Files'));
    openFromTree('package.json');
    textOf('package.json').focus();

    // The editor's own X, or Escape in it.
    fireEvent.click(screen.getByRole('button', { name: 'Close the editor of package.json' }));

    expect(document.activeElement).toBe(panelTab('README.md'));
  });

  it('hand the keyboard to the main view\'s tab when the last one is closed from inside its editor', () => {
    render(<Workspace />);
    openFromChat();
    textOf('app.ts').focus();

    fireEvent.click(screen.getByRole('button', { name: 'Close the editor of app.ts' }));

    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(mainView('Chat'));
  });

  it('do not take the keyboard from where it is when a file closes', () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    openFromTree('README.md');
    mainView('Shell').focus();

    fireEvent.click(screen.getByRole('button', { name: 'Close the editor of README.md' }));

    expect(document.activeElement).toBe(mainView('Shell'));
  });

  it('mark the tab of a file with unsaved text, and ask before its tab closes it', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    openFromTree('README.md');
    fireEvent.click(panelTab('Files'));
    openFromTree('package.json');
    expect(within(openPanel()).queryByText('Unsaved changes')).toBeNull();

    typeIn('package.json', 'edited');

    // Part of the tab's name, and a dot for the eye; the file beside it has neither.
    expect(panelTab(unsaved('package.json')).querySelector('[title="Unsaved changes"]')).not.toBeNull();
    expect(panelTab('README.md').querySelector('[title="Unsaved changes"]')).toBeNull();

    fireEvent.click(closeButtonOf(unsaved('package.json')));

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(panelTabs()).toHaveLength(3);
    expect(textOf('package.json').value).toBe('edited');

    // The file beside it has nothing to lose, and closes without a question.
    fireEvent.click(closeButtonOf('README.md'));

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(panelTabs()).toHaveLength(2);

    confirm.mockReturnValue(true);
    fireEvent.click(closeButtonOf(unsaved('package.json')));

    expect(panelTabs()).toEqual(['Files']);
  });

  it('are the tabs of their own project, and are there with their text when that project is back in view', () => {
    const { rerender } = render(<Workspace />);
    fireEvent.click(tool('Files'));
    openFromTree('README.md');
    typeIn('README.md', 'edited');

    rerender(<Workspace selectedProject={project('project-2')} />);

    expect(panelTabs()).toEqual(['Files']);
    // Still mounted, for its text, and out of sight.
    expect(isOnScreen(editorOf('README.md'))).toBe(false);
    expect(editorOf('README.md').dataset.inView).toBe('false');

    openFromTree('package.json');

    expect(panelTabs()).toEqual(['Files', 'package.json']);
    expect(editorOf('package.json').dataset.project).toBe('project-2');

    rerender(<Workspace />);

    expect(panelTabs()).toEqual(['Files', 'README.md']);
    expect(frontPanelTab()).toBe('README.md');
    expect(isOnScreen(editorOf('README.md'))).toBe(true);
    expect(isOnScreen(editorOf('package.json'))).toBe(false);
    expect(textOf('README.md').value).toBe('edited');
  });

  it('keep their text when the project in view is deleted, and the saved files of that project close with it', () => {
    const { rerender } = render(<Workspace />);
    fireEvent.click(tool('Files'));
    openFromTree('README.md');
    typeIn('README.md', 'edited');
    rerender(<Workspace selectedProject={project('project-2')} />);
    openFromTree('package.json');
    expect(openEditors()).toEqual(['README.md', 'package.json']);

    // Deleting the project in view leaves no project selected.
    rerender(<Workspace selectedProject={null} />);

    expect(screen.queryByTestId('chat')).toBeNull();
    expect(openEditors()).toEqual(['README.md']);
    expect(isOnScreen(editorOf('README.md'))).toBe(false);

    rerender(<Workspace />);

    expect(panelTabs()).toEqual(['Files', 'README.md']);
    expect(textOf('README.md').value).toBe('edited');
  });
});

describe('the size of the side panel', () => {
  it('starts at a share of the workspace and leaves the rest to the main view', () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));

    expect(openPanel().style.width).toBe('540px');
  });

  it('moves with the arrow keys on its handle, within its limits, and is the same after a reload', () => {
    const { unmount } = render(<Workspace />);
    fireEvent.click(tool('Files'));
    const handle = within(openPanel()).getByRole('separator', { name: 'Resize side panel' });

    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(openPanel().style.width).toBe('564px');

    // The main view keeps 320 of the 1200 pixels, however long the key is held.
    for (let press = 0; press < 30; press += 1) fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(openPanel().style.width).toBe('880px');

    for (let press = 0; press < 60; press += 1) fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(openPanel().style.width).toBe('320px');

    unmount();
    render(<Workspace />);

    expect(openPanel().style.width).toBe('320px');
  });

  it('takes the whole width when expanded, over the main view, and goes back beside it', () => {
    render(<Workspace />);
    fireEvent.click(tool('Source Control'));

    fireEvent.click(within(openPanel()).getByRole('button', { name: 'Expand to full width' }));

    expect(isOnScreen(chat())).toBe(false);
    expect(chat().dataset.active).toBe('false');
    expect(openPanel().style.width).toBe('');
    expect(within(openPanel()).queryByRole('separator')).toBeNull();
    // Neither Chat nor Shell is in view, so the switch marks neither.
    expect(mainView('Chat').getAttribute('aria-selected')).toBe('false');

    fireEvent.click(within(openPanel()).getByRole('button', { name: 'Show beside the session' }));

    expect(isOnScreen(chat())).toBe(true);
    expect(openPanel().style.width).toBe('540px');
  });

  it('marks neither Chat nor Shell while a panel that only holds a file is expanded over them', () => {
    render(<Workspace />);
    openFromChat();

    fireEvent.click(within(openPanel()).getByRole('button', { name: 'Expand to full width' }));

    expect(isOnScreen(chat())).toBe(false);
    expect(mainView('Chat').getAttribute('aria-selected')).toBe('false');
    expect(mainView('Shell').getAttribute('aria-selected')).toBe('false');

    fireEvent.click(mainView('Chat'));

    expect(isOnScreen(chat())).toBe(true);
    expect(mainView('Chat').getAttribute('aria-selected')).toBe('true');
  });

  it('marks its handle for as long as it is dragged, so the handle stays lit when the pointer runs ahead of it', async () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    const handle = within(openPanel()).getByRole('separator', { name: 'Resize side panel' });
    // jsdom has no PointerEvent: a mouse event under the pointer event's name carries what the drag reads.
    const pointer = (type: string, target: Element | Document, clientX = 0) => {
      fireEvent(target, new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX }));
    };

    expect(handle.hasAttribute('data-resizing')).toBe(false);

    pointer('pointerdown', handle);
    pointer('pointermove', document, 500);

    await waitFor(() => expect(handle.hasAttribute('data-resizing')).toBe(true));

    pointer('pointerup', document);

    expect(handle.hasAttribute('data-resizing')).toBe(false);
  });

  it('tells assistive technology how wide it is and how wide it can be', () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    const handle = within(openPanel()).getByRole('separator', { name: 'Resize side panel' });

    expect(handle.getAttribute('aria-valuenow')).toBe('540');
    expect(handle.getAttribute('aria-valuemin')).toBe('320');
    expect(handle.getAttribute('aria-valuemax')).toBe('880');

    fireEvent.keyDown(handle, { key: 'ArrowLeft' });

    expect(handle.getAttribute('aria-valuenow')).toBe('564');
  });

  it('goes back beside the main view when Chat is chosen while it is expanded', () => {
    render(<Workspace />);
    fireEvent.click(tool('Source Control'));
    fireEvent.click(within(openPanel()).getByRole('button', { name: 'Expand to full width' }));

    fireEvent.click(mainView('Chat'));

    expect(isOnScreen(chat())).toBe(true);
    expect(isOnScreen(screen.getByTestId('git'))).toBe(true);
  });

  it('does not open the next tool expanded after an expanded panel was closed', () => {
    render(<Workspace />);
    fireEvent.click(tool('Source Control'));
    fireEvent.click(within(openPanel()).getByRole('button', { name: 'Expand to full width' }));
    fireEvent.click(within(openPanel()).getByRole('button', { name: 'Close side panel' }));

    fireEvent.click(tool('Files'));

    expect(isOnScreen(chat())).toBe(true);
    expect(within(openPanel()).getByRole('button', { name: 'Expand to full width' })).toBeTruthy();
  });
});

describe('where there is no room for the panel beside the main view', () => {
  it('on a phone gives an open tool the whole screen, with a way back to the session', () => {
    render(<Workspace isMobile />);

    fireEvent.click(tool('Files'));

    expect(isOnScreen(screen.getByTestId('files'))).toBe(true);
    expect(isOnScreen(chat())).toBe(false);
    expect(within(openPanel()).queryByRole('separator')).toBeNull();
    expect(within(openPanel()).queryByRole('button', { name: 'Expand to full width' })).toBeNull();
    expect(mainView('Chat').getAttribute('aria-selected')).toBe('false');

    fireEvent.click(within(openPanel()).getByRole('button', { name: 'Close side panel' }));

    expect(isOnScreen(chat())).toBe(true);
    expect(panel()).toBeNull();
  });

  it('on a phone brings the session back when Chat or Shell is chosen', () => {
    render(<Workspace isMobile />);
    fireEvent.click(tool('Source Control'));

    fireEvent.click(mainView('Shell'));

    expect(panel()).toBeNull();
    expect(screen.getByTestId('shell')).toBeTruthy();
    expect(tool('Source Control').getAttribute('aria-pressed')).toBe('false');
  });

  it('on a phone does not keep the terminal running under a tool', () => {
    render(<Workspace isMobile />);
    fireEvent.click(mainView('Shell'));

    fireEvent.click(tool('Files'));

    expect(screen.queryByTestId('shell')).toBeNull();
  });

  it('on a phone floats an open file over the page, and opens no panel for it', () => {
    render(<Workspace isMobile />);

    openFromChat();

    expect(panel()).toBeNull();
    expect(editorOf('app.ts').dataset.floating).toBe('true');
    expect(isOnScreen(editorOf('app.ts'))).toBe(true);
    expect(editorOf('app.ts').dataset.inView).toBe('false');

    fireEvent.click(screen.getByRole('button', { name: 'Close the editor of app.ts' }));

    expect(openEditors()).toEqual([]);
    expect(isOnScreen(chat())).toBe(true);
  });

  it('in a narrow desktop window does the same as on a phone', () => {
    rowWidth = 600;
    render(<Workspace />);

    fireEvent.click(tool('Files'));

    expect(isOnScreen(chat())).toBe(false);
    expect(within(openPanel()).queryByRole('separator')).toBeNull();

    openFromTree('README.md');

    expect(panelTabs()).toEqual(['Files']);
    expect(editorOf('README.md').dataset.floating).toBe('true');

    fireEvent.click(mainView('Chat'));

    expect(isOnScreen(chat())).toBe(true);
    expect(panel()).toBeNull();
  });

  it('keeps what was typed in a file when the window is narrowed past the point of no room, and widened again', () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    openFromTree('README.md');
    typeIn('README.md', 'edited');

    resizeRowTo(600);

    // No room beside the session: the file floats over the page and its tab is gone.
    expect(editorOf('README.md').dataset.floating).toBe('true');
    expect(isOnScreen(editorOf('README.md'))).toBe(true);
    expect(panelTabs()).toEqual(['Files']);
    expect(textOf('README.md').value).toBe('edited');

    resizeRowTo(1200);

    expect(editorOf('README.md').dataset.floating).toBe('false');
    expect(panelTabs()).toEqual(['Files', 'README.md']);
    expect(textOf('README.md').value).toBe('edited');
  });

  it('floats only the file in front, and no other one in its place when that one is closed', () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    openFromTree('README.md');
    fireEvent.click(panelTab('Files'));
    openFromTree('package.json');

    resizeRowTo(600);

    expect(editorOf('package.json').dataset.floating).toBe('true');
    expect(editorOf('README.md').dataset.floating).toBe('false');
    expect(isOnScreen(editorOf('README.md'))).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Close the editor of package.json' }));

    // The other file does not jump over the page by itself: the tool is back on screen.
    expect(editorOf('README.md').dataset.floating).toBe('false');
    expect(isOnScreen(editorOf('README.md'))).toBe(false);
    expect(isOnScreen(screen.getByTestId('files'))).toBe(true);

    resizeRowTo(1200);

    // With room again it is a tab.
    expect(panelTabs()).toEqual(['Files', 'README.md']);
  });

  it('floats a file with unsaved text next, so that text is never left where nothing leads to it', () => {
    render(<Workspace />);
    fireEvent.click(tool('Files'));
    openFromTree('README.md');
    typeIn('README.md', 'edited');
    fireEvent.click(panelTab('Files'));
    openFromTree('package.json');
    resizeRowTo(600);
    expect(editorOf('package.json').dataset.floating).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Close the editor of package.json' }));

    // There are no tabs here: behind the tool, the unsaved file could not be reached.
    expect(editorOf('README.md').dataset.floating).toBe('true');
    expect(isOnScreen(editorOf('README.md'))).toBe(true);
    expect(textOf('README.md').value).toBe('edited');
  });

  it('does not float a saved file just because its project comes into view', () => {
    const { rerender } = render(<Workspace />);
    fireEvent.click(tool('Files'));
    openFromTree('README.md');
    rerender(<Workspace selectedProject={project('project-2')} />);
    resizeRowTo(600);

    rerender(<Workspace />);

    expect(editorOf('README.md').dataset.floating).toBe('false');
    expect(isOnScreen(editorOf('README.md'))).toBe(false);
    expect(isOnScreen(screen.getByTestId('files'))).toBe(true);
  });

  it('on a phone puts an unsaved file back on screen when its project is, whatever was closed in between', () => {
    const { rerender } = render(<Workspace isMobile />);
    openFromChat();
    typeIn('app.ts', 'edited');

    // The browser's Back button lands on a session of another project.
    rerender(<Workspace isMobile selectedProject={project('project-2')} />);

    expect(isOnScreen(editorOf('app.ts', 'project-1'))).toBe(false);

    openFromChat();
    fireEvent.click(within(editorOf('app.ts', 'project-2')).getByRole('button', { name: 'Close the editor of app.ts' }));
    rerender(<Workspace isMobile />);

    expect(editorOf('app.ts', 'project-1').dataset.floating).toBe('true');
    expect(isOnScreen(editorOf('app.ts', 'project-1'))).toBe(true);
    expect(within(editorOf('app.ts', 'project-1')).getByLabelText<HTMLTextAreaElement>('Text of app.ts').value).toBe('edited');
  });

  it('in a narrow desktop window never starts the terminal that a saved tool covers', () => {
    localStorage.setItem('workspace-main-view', 'shell');
    localStorage.setItem('workspace-side-tool', 'files');
    rowWidth = 600;

    render(<Workspace />);

    expect(isOnScreen(screen.getByTestId('files'))).toBe(true);
    expect(screen.queryByTestId('shell')).toBeNull();
    // Not for one render either: each mount opens a connection to the shell.
    expect(shellMounts).toBe(0);
  });
});
