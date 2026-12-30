import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ChatInterface } from '@/modules/chat';
import { StandaloneShell } from '@/modules/standalone-shell';
import { usePlugins } from '@/modules/plugins';
import { useBrowserUseEnabled } from '@/modules/browser-use';
import { usePaletteOpsRegister } from '@/modules/command-palette';
import { useTaskMasterProjectSync, useTasksSettings } from '@/modules/task-master';
import type {
  AppTab,
  CodeEditorDiffInfo,
  DirectoryRevealRequest,
  Project,
  ProjectSession,
  SessionEstablishedContext,
  SessionNavigationOptions,
  SettingsMainTab,
  WorkspaceTool,
  WorkspaceViews,
} from '@/shared/types';
import { cn, getLocalizedPluginText, getPluginNameOfView } from '@/shared/utils';
import { useUiPreferences } from '@/shared/context/UiPreferencesContext';
import { useFileOpenResolver } from '@/modules/project-workspace/hooks/useFileOpenResolver';
import { useFinishedRunCount } from '@/modules/project-workspace/hooks/useFinishedRunCount';
import { useSidePanelResize } from '@/modules/project-workspace/hooks/useSidePanelResize';
import { EditorPane, useOpenFiles } from '@/modules/code-editor';
import WorkspaceHeader from '@/modules/project-workspace/WorkspaceHeader';
import WorkspaceSessionNav from '@/modules/project-workspace/WorkspaceSessionNav';
import WorkspaceSidePanel from '@/modules/project-workspace/WorkspaceSidePanel';
import WorkspaceToolViews from '@/modules/project-workspace/WorkspaceToolViews';
import WorkspaceStateView from '@/modules/project-workspace/WorkspaceStateView';
import WorkspaceErrorBoundary from '@/modules/project-workspace/WorkspaceErrorBoundary';

type WorkspaceMainProps = {
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  /** The session id the route names, so the composer never mistakes "not resolved yet" for "brand-new chat". */
  routeSessionId?: string | null;
  /** What the main area and the side panel show, and the ways to change it. */
  views: WorkspaceViews;
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  isMobile: boolean;
  onMenuClick: () => void;
  isLoading: boolean;
  onNavigateToSession: (targetSessionId: string, options?: SessionNavigationOptions) => void;
  /** Opens a blank new session in a project — used by the chat to take a quote into one. */
  onNewSession: (project: Project) => void;
  onSessionEstablished: (sessionId: string, context: SessionEstablishedContext) => void;
  onShowSettings: (tab?: SettingsMainTab) => void;
  externalMessageUpdate: number;
  newSessionTrigger: number;
  /** Switches the app to another project — used by the git panel's Worktrees view. */
  onProjectSelect: (project: Project) => void;
  /** Silently re-syncs the sidebar project list after worktree projects change. */
  onProjectsRefresh: () => void;
  /** Persists a new title for a session; resolves false when the backend refuses it. Used by the header's inline rename. */
  onRenameSession: (sessionId: string, summary: string) => Promise<boolean>;
};

/** The least the main view keeps while the side panel is beside it. */
const MIN_MAIN_WIDTH = 320;
/** The least the side panel can be dragged to. Under the sum of the two there is no room for both. */
const MIN_PANEL_WIDTH = 320;
/** Until the user drags the panel it takes this share of the workspace, within the two widths after it. */
const DEFAULT_PANEL_SHARE = 0.45;
const DEFAULT_PANEL_MIN_WIDTH = 380;
const DEFAULT_PANEL_MAX_WIDTH = 680;

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

/**
 * Rendered by ProjectMainRegion as the selected project's workspace: the header, the main view
 * (the session as its chat, or as its provider's CLI in a shell) and, beside it, the side panel
 * that Files, Source Control, the Browser, Tasks, plugins and the open files show in.
 */
function WorkspaceMain({
  selectedProject,
  selectedSession,
  routeSessionId = null,
  views,
  ws,
  sendMessage,
  isMobile,
  onMenuClick,
  isLoading,
  onNavigateToSession,
  onNewSession,
  onSessionEstablished,
  onShowSettings,
  externalMessageUpdate,
  newSessionTrigger,
  onProjectSelect,
  onProjectsRefresh,
  onRenameSession,
}: WorkspaceMainProps) {
  const { t, i18n } = useTranslation();
  const preferences = useUiPreferences();
  const { showRawParameters, showThinking, sendByCtrlEnter } = preferences;
  const {
    mainView,
    tool,
    panelFront,
    filesStowed,
    panelWidth,
    panelExpanded,
    showView,
    toggleTool,
    closeTool,
    closePanel,
    setPanelFront,
    setPanelWidth,
    setPanelExpanded,
    setToolCoversMain,
  } = views;

  const { tasksEnabled, isTaskMasterInstalled } = useTasksSettings();
  const { browserUseEnabled, isCoBrowse: shouldLabelBrowserTabAsCobrowse } = useBrowserUseEnabled();
  const { plugins, loading: isLoadingPlugins, pluginsError } = usePlugins();
  // Files and Source Control beside the chat show the project as an agent's run left it.
  const filesChangedSignal = useFinishedRunCount();

  useTaskMasterProjectSync(selectedProject);
  // The folder an in-chat `path/` reference asked to reveal. Held as an object
  // so that re-clicking the same folder is a new request the tree acts on.
  const [revealDirectory, setRevealDirectory] = useState<DirectoryRevealRequest | null>(null);
  // The row that holds the main view and the side panel. Held as state, not a ref, because the
  // row only exists once a project is open, and its width has to be watched from that moment.
  const [row, setRow] = useState<HTMLDivElement | null>(null);
  // The width of that row, which decides whether the panel fits beside the main view and how
  // wide it may be dragged. Null until it is measured.
  const [rowWidth, setRowWidth] = useState<number | null>(null);
  // The whole workspace, to find the header's control that takes the keyboard when the panel closes.
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  // Which header control gets the keyboard once the panel has closed: the closed tool's button,
  // or the main view's tab. Null when the keyboard was not in the panel, and so is not moved.
  const focusAfterCloseRef = useRef<WorkspaceTool | 'main' | null>(null);

  const shouldShowTasksTab = Boolean(tasksEnabled && isTaskMasterInstalled);
  const shouldShowBrowserTab = browserUseEnabled === true;

  const {
    openFiles,
    projectFiles,
    frontKey,
    poppedOutKey,
    unsavedKeys,
    openFile: openEditorFile,
    closeFile,
    requestCloseFile,
    closeProjectFiles,
    selectFile,
    popOutFile,
    setFileUnsaved,
  } = useOpenFiles({ selectedProject });
  const projectId = selectedProject?.projectId ?? null;
  // The project that was in view at the last render that looked, to tell when it changes.
  const lastProjectIdRef = useRef(projectId);

  // Measured before the browser paints, so a narrow window never shows the side-by-side layout
  // for a frame first.
  useLayoutEffect(() => {
    if (!row) {
      return undefined;
    }
    const measure = () => setRowWidth(row.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') {
      return undefined;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    return () => observer.disconnect();
  }, [row]);

  // A phone never shows the panel beside the main view, and neither does a desktop window too
  // narrow to give both their minimum: an open tool takes the whole width there.
  const isTooNarrow = !isMobile && rowWidth !== null && rowWidth > 0 && rowWidth < MIN_MAIN_WIDTH + MIN_PANEL_WIDTH;
  const hasNoRoomBeside = isMobile || isTooNarrow;
  // Until the row is measured it is not known whether a saved tool covers the main view. The
  // terminal waits for that: mounted for the one render before, it would open a connection to
  // the shell only to drop it. A width of zero is the row out of sight, while no project is
  // selected, and says as little.
  const isLayoutKnown = isMobile || (rowWidth !== null && rowWidth > 0);
  // Files are tabs of the panel where the panel fits beside the main view. Elsewhere, and when
  // popped out, a file floats over the page as it always did. Only the files of the project in
  // view are shown; the others wait, mounted, for their project.
  const poppedOutFile = projectFiles.find((openFile) => openFile.key === poppedOutKey) ?? null;
  const dockedFiles = useMemo(
    () => (hasNoRoomBeside ? [] : projectFiles.filter((openFile) => openFile.key !== poppedOutKey)),
    [hasNoRoomBeside, poppedOutKey, projectFiles],
  );
  const hasFileTabs = dockedFiles.length > 0 && !filesStowed;
  const isPanelOpen = tool !== null || hasFileTabs;
  const isPanelCovering = isPanelOpen && (hasNoRoomBeside || panelExpanded);
  const frontInPanel = hasFileTabs && (panelFront === 'file' || tool === null) ? 'file' : 'tool';
  // The file tab in front of the others. The one last brought to the front may have popped out:
  // the tab beside it then takes its place, the same one that does when that file closes.
  let frontDockedKey: string | null = null;
  if (dockedFiles.some((openFile) => openFile.key === frontKey)) {
    frontDockedKey = frontKey;
  } else if (dockedFiles.length > 0) {
    const frontIndex = projectFiles.findIndex((openFile) => openFile.key === frontKey);
    const neighbour = projectFiles[frontIndex + 1] ?? projectFiles[frontIndex - 1];
    frontDockedKey = dockedFiles.find((openFile) => openFile.key === neighbour?.key)?.key ?? dockedFiles.at(-1)?.key ?? null;
  }
  // At most one file floats: the popped-out one, or, without room to dock, the file in front.
  let floatingKey: string | null = null;
  if (poppedOutFile) floatingKey = poppedOutFile.key;
  else if (hasNoRoomBeside && !filesStowed && panelFront === 'file') floatingKey = frontKey;
  const isToolInView = tool !== null && frontInPanel === 'tool';
  // What the header marks as on screen: the tool while its panel is over the main view.
  const frontView: AppTab = isPanelCovering && tool !== null ? tool : mainView;

  const maxPanelWidth = rowWidth ? Math.max(MIN_PANEL_WIDTH, rowWidth - MIN_MAIN_WIDTH) : Number.POSITIVE_INFINITY;
  const defaultPanelWidth = rowWidth
    ? clamp(Math.round(rowWidth * DEFAULT_PANEL_SHARE), DEFAULT_PANEL_MIN_WIDTH, DEFAULT_PANEL_MAX_WIDTH)
    : DEFAULT_PANEL_MIN_WIDTH;
  const { dragWidth, handleResizeStart } = useSidePanelResize({
    container: row,
    minWidth: MIN_PANEL_WIDTH,
    maxWidth: maxPanelWidth,
    onResizeEnd: setPanelWidth,
  });
  const shownPanelWidth = clamp(dragWidth ?? panelWidth ?? defaultPanelWidth, MIN_PANEL_WIDTH, maxPanelWidth);

  useEffect(() => {
    setToolCoversMain(hasNoRoomBeside);
  }, [hasNoRoomBeside, setToolCoversMain]);

  // "Expanded" belongs to what is in the panel: once the panel is empty the next tool opens
  // beside the main view again, not over it.
  useEffect(() => {
    if (!isPanelOpen && panelExpanded) {
      setPanelExpanded(false);
    }
  }, [isPanelOpen, panelExpanded, setPanelExpanded]);

  // A tool whose feature is off has nothing to show, so its panel closes. Only once that is
  // known: right after a reload the answers are still on their way, and closing then would
  // throw away the panel the user had open.
  const isTasksKnownOff = !tasksEnabled || isTaskMasterInstalled === false;
  const isBrowserKnownOff = browserUseEnabled === false;
  const openPluginName = tool === null ? null : getPluginNameOfView(tool);
  const isOpenPluginKnownGone = openPluginName !== null
    && !isLoadingPlugins
    && pluginsError === null
    && !plugins.some((plugin) => plugin.name === openPluginName && plugin.enabled);

  useEffect(() => {
    if (
      (tool === 'tasks' && isTasksKnownOff)
      || (tool === 'browser' && isBrowserKnownOff)
      || isOpenPluginKnownGone
    ) {
      closeTool();
    }
  }, [closeTool, isBrowserKnownOff, isOpenPluginKnownGone, isTasksKnownOff, tool]);

  // The panel's close button goes away with the panel. When the keyboard was on it, the
  // keyboard moves to the control that would bring the panel back, not to the top of the page.
  useEffect(() => {
    const target = focusAfterCloseRef.current;
    if (isPanelOpen || target === null) {
      return;
    }
    focusAfterCloseRef.current = null;
    const workspace = workspaceRef.current;
    // Compared in code, not in the selector: a plugin's name may hold characters a selector cannot.
    const toolButton = Array.from(workspace?.querySelectorAll<HTMLElement>('[data-workspace-tool]') ?? [])
      .find((button) => button.dataset.workspaceTool === target);
    const mainViewTab = workspace?.querySelector<HTMLElement>('[data-workspace-main-view][aria-selected="true"]');
    (toolButton ?? mainViewTab)?.focus();
  }, [isPanelOpen]);

  // Opens a file as the panel's front tab. Stable so React.memo(ChatInterface) can bail out:
  // an inline arrow here made every WorkspaceMain render re-render the whole chat tree,
  // including during a drag of the panel's handle.
  const openFileInPanel = useCallback((
    filePath: string,
    diffInfo: CodeEditorDiffInfo | null = null,
    line: number | null = null,
  ): boolean => {
    const wasOpened = openEditorFile(filePath, diffInfo, line);
    if (wasOpened) {
      setPanelFront('file');
    }
    return wasOpened;
  }, [openEditorFile, setPanelFront]);

  // Resolves bare/partial file references (e.g. links inside chat messages) to
  // real project files before opening them in the in-app editor.
  const resolvedFileOpen = useFileOpenResolver(selectedProject, openFileInPanel);

  const showAllTasks = useCallback(() => {
    showView('tasks');
  }, [showView]);

  // Opens the file with the Files tool behind it, so the tree is one tab away.
  const openFile = useCallback((filePath: string) => {
    if (openEditorFile(filePath)) {
      showView('files');
      setPanelFront('file');
    }
  }, [openEditorFile, setPanelFront, showView]);

  // Opens the file in the panel and leaves the open tool, if any, as it is.
  const openFileInEditor = useCallback((filePath: string, line?: number | null) => {
    resolvedFileOpen(filePath, undefined, line);
  }, [resolvedFileOpen]);

  // Directories cannot be read as text: reveal them in the file tree instead.
  const openDirectory = useCallback((directoryPath: string) => {
    showView('files');
    setRevealDirectory({ path: directoryPath });
  }, [showView]);

  // Stable arguments keep usePaletteOpsRegister's effect from tearing down and
  // rewriting the whole palette registry on every render.
  usePaletteOpsRegister({ openFile, openFileInEditor, openDirectory });

  // The header's icon of the open tool closes the panel, except while a file is in front of the
  // tool: then the icon brings the tool back to the front, which is what a click on it asks for.
  const handleToggleTool = useCallback((nextTool: WorkspaceTool) => {
    if (tool === nextTool && frontInPanel === 'file') {
      setPanelFront('tool');
      return;
    }
    toggleTool(nextTool);
  }, [frontInPanel, setPanelFront, toggleTool, tool]);

  const handleSelectToolTab = useCallback(() => {
    setPanelFront('tool');
  }, [setPanelFront]);

  const handleSelectFileTab = useCallback((fileKey: string) => {
    selectFile(fileKey);
    setPanelFront('file');
  }, [selectFile, setPanelFront]);

  // Without room to dock there are no tabs, and one file at most floats over the page. Called
  // when the file on screen is gone, or another project came into view. A file with unsaved
  // text floats next, because behind the tool nothing would lead to it. Saved ones do not jump
  // over the page by themselves: they go behind the tool until one is asked for.
  const settleFilesWhereTheyFloat = useCallback((closedKey: string | null) => {
    if (!hasNoRoomBeside) {
      return;
    }
    const unsavedFile = projectFiles.find((openFile) => openFile.key !== closedKey && unsavedKeys.has(openFile.key));
    if (unsavedFile) {
      selectFile(unsavedFile.key);
      setPanelFront('file');
    } else {
      setPanelFront('tool');
    }
  }, [hasNoRoomBeside, projectFiles, selectFile, setPanelFront, unsavedKeys]);

  // The last tab of a panel with no tool takes the panel with it. When the keyboard was in the
  // panel it then goes to the main view's tab, as it does when the panel is closed by its button.
  const handBackKeyboardIfPanelCloses = useCallback((closingKey: string) => {
    const closesPanel = tool === null && dockedFiles.length === 1 && dockedFiles[0].key === closingKey;
    const focused = document.activeElement;
    if (closesPanel && focused instanceof HTMLElement && focused.closest('[data-workspace-side-panel]') !== null) {
      focusAfterCloseRef.current = 'main';
    }
  }, [dockedFiles, tool]);

  // The close button of a file's tab. Unsaved text asks first.
  const handleCloseFileTab = useCallback((fileKey: string) => {
    if (!requestCloseFile(fileKey)) {
      return;
    }
    handBackKeyboardIfPanelCloses(fileKey);
    settleFilesWhereTheyFloat(fileKey);
  }, [handBackKeyboardIfPanelCloses, requestCloseFile, settleFilesWhereTheyFloat]);

  // The editor closed itself (its own X or Escape, which ask about unsaved text first).
  const handleEditorClosed = useCallback((fileKey: string) => {
    handBackKeyboardIfPanelCloses(fileKey);
    closeFile(fileKey);
    settleFilesWhereTheyFloat(fileKey);
  }, [closeFile, handBackKeyboardIfPanelCloses, settleFilesWhereTheyFloat]);

  // Another project came into view.
  useEffect(() => {
    const previousProjectId = lastProjectIdRef.current;
    if (previousProjectId === projectId) {
      return;
    }
    lastProjectIdRef.current = projectId;
    if (projectId === null) {
      // No project is selected after the one in view was deleted. Its saved files go with it.
      if (previousProjectId !== null) {
        closeProjectFiles(previousProjectId);
      }
      return;
    }
    settleFilesWhereTheyFloat(null);
  }, [closeProjectFiles, projectId, settleFilesWhereTheyFloat]);

  // The panel's own close button. The open files are not closed with it: they are tabs again
  // the next time a tool or a file is opened, so nothing unsaved is at stake here.
  const handleClosePanel = useCallback(() => {
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused.closest('[data-workspace-side-panel]') !== null) {
      focusAfterCloseRef.current = tool ?? 'main';
    }
    closePanel();
  }, [closePanel, tool]);

  const handleTogglePanelExpand = useCallback(() => {
    setPanelExpanded(!panelExpanded);
  }, [panelExpanded, setPanelExpanded]);

  const handleResizePanelBy = useCallback((pixels: number) => {
    setPanelWidth(clamp(shownPanelWidth + pixels, MIN_PANEL_WIDTH, maxPanelWidth));
  }, [maxPanelWidth, setPanelWidth, shownPanelWidth]);

  // Only before the first list of projects has arrived, so before any file can be open.
  if (isLoading) {
    return <WorkspaceStateView mode="loading" isMobile={isMobile} onMenuClick={onMenuClick} />;
  }

  let toolLabel: string | null = null;
  if (openPluginName !== null) {
    const plugin = plugins.find((candidate) => candidate.name === openPluginName);
    toolLabel = plugin ? getLocalizedPluginText(plugin, i18n).name : openPluginName;
  } else if (tool === 'browser' && shouldLabelBrowserTabAsCobrowse) {
    toolLabel = t('tabs.coBrowse', { defaultValue: 'Co-browse' });
  } else if (tool !== null) {
    toolLabel = t(`tabs.${tool}`);
  }

  const isChatInView = mainView === 'chat' && !isPanelCovering;

  // Two open files of the same name are told apart by their folder.
  const panelFiles = dockedFiles.map((openFile) => {
    const { name, path } = openFile.file;
    const sharesName = dockedFiles.some((other) => other.file.name === name && other.file.path !== path);
    const folder = path.replace(/\\/g, '/').split('/').at(-2);
    return {
      key: openFile.key,
      label: sharesName && folder ? `${folder}/${name}` : name,
      path,
      isDiff: openFile.isDiff,
      isUnsaved: unsavedKeys.has(openFile.key),
    };
  });

  // Every open file keeps its editor mounted, the files of other projects too, so that what
  // was typed into them is still there when their tab, or their project, comes back.
  const editors = openFiles.map((openFile) => {
    const isFloating = openFile.key === floatingKey;
    const isFront = !isFloating
      && selectedProject !== null
      && isPanelOpen
      && frontInPanel === 'file'
      && openFile.key === frontDockedKey;
    let placement: 'front' | 'floating' | 'hidden' = 'hidden';
    if (isFloating) placement = 'floating';
    else if (isFront) placement = 'front';
    return {
      key: openFile.key,
      placement,
      content: (
        <EditorPane
          openFile={openFile}
          isFloating={isFloating}
          // A floating file is a window over the page: while one is up, the keys are its own,
          // and not also those of the tab that shows behind it.
          isInView={isFront && floatingKey === null}
          isExpanded={panelExpanded}
          onClose={handleEditorClosed}
          onPopOut={popOutFile}
          onToggleExpand={handleTogglePanelExpand}
          onUnsavedChangesChange={setFileUnsaved}
        />
      ),
    };
  });

  // Without a project there is nothing to show but the empty state. Only the side panel's
  // editors stay, out of sight: see the row below.
  const header = selectedProject !== null && (
    <WorkspaceHeader
      activeTab={frontView}
      setActiveTab={showView}
      openTool={tool}
      onToggleTool={handleToggleTool}
      isMainViewCovered={isPanelCovering}
      selectedProject={selectedProject}
      selectedSession={selectedSession}
      shouldShowTasksTab={shouldShowTasksTab}
      shouldShowBrowserTab={shouldShowBrowserTab}
      shouldLabelBrowserTabAsCobrowse={shouldLabelBrowserTabAsCobrowse}
      isMobile={isMobile}
      onMenuClick={onMenuClick}
      onRenameSession={onRenameSession}
      sessionNav={<WorkspaceSessionNav isMobile={isMobile} />}
    />
  );

  const mainArea = selectedProject !== null && (
    <div className={cn('flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden', isPanelCovering && 'hidden')}>
      <div className={`h-full ${mainView === 'chat' ? 'block' : 'hidden'}`}>
        <WorkspaceErrorBoundary showDetails>
          <ChatInterface
            isActive={isChatInView}
            selectedProject={selectedProject}
            selectedSession={selectedSession}
            routeSessionId={routeSessionId}
            ws={ws}
            sendMessage={sendMessage}
            onFileOpen={openFileInPanel}
            onNavigateToSession={onNavigateToSession}
            onStartNewSession={onNewSession}
            onSessionEstablished={onSessionEstablished}
            onShowSettings={onShowSettings}
            showRawParameters={showRawParameters}
            showThinking={showThinking}
            sendByCtrlEnter={sendByCtrlEnter}
            externalMessageUpdate={externalMessageUpdate}
            newSessionTrigger={newSessionTrigger}
            onShowAllTasks={tasksEnabled ? showAllTasks : null}
          />
        </WorkspaceErrorBoundary>
      </div>

      {/* The terminal lives only while it is on screen, as it did as a tab of its own: a
          hidden one cannot size itself, and the session it shows runs on the server. */}
      {mainView === 'shell' && !isPanelCovering && isLayoutKnown && (
        <div className="h-full w-full overflow-hidden">
          <StandaloneShell
            project={selectedProject}
            session={selectedSession}
            showHeader={false}
            isActive
          />
        </div>
      )}
    </div>
  );

  const toolViews = selectedProject !== null && (
    <WorkspaceToolViews
      tool={tool}
      isToolInView={isToolInView}
      selectedProject={selectedProject}
      selectedSession={selectedSession}
      isMobile={isMobile}
      shouldShowTasksTab={shouldShowTasksTab}
      shouldShowBrowserTab={shouldShowBrowserTab}
      revealDirectory={revealDirectory}
      filesChangedSignal={filesChangedSignal}
      onFileOpen={openFileInPanel}
      onProjectSelect={onProjectSelect}
      onProjectsRefresh={onProjectsRefresh}
      onShowSettings={onShowSettings}
    />
  );

  return (
    <div ref={workspaceRef} className="flex h-full flex-col">
      {selectedProject === null && (
        <div className="min-h-0 flex-1">
          <WorkspaceStateView mode="empty" isMobile={isMobile} onMenuClick={onMenuClick} />
        </div>
      )}
      {header}

      {/* The row stays in the page, out of sight, while no project is selected: the editors in
          its panel hold the unsaved text of the other projects' files. */}
      <div ref={setRow} className={selectedProject === null ? 'hidden' : 'flex min-h-0 flex-1 overflow-hidden'}>
        {mainArea}

        <WorkspaceSidePanel
          isOpen={isPanelOpen}
          isCovering={isPanelCovering}
          isExpanded={panelExpanded}
          canExpand={!hasNoRoomBeside}
          width={shownPanelWidth}
          minWidth={MIN_PANEL_WIDTH}
          maxWidth={maxPanelWidth}
          toolLabel={toolLabel}
          files={panelFiles}
          front={frontInPanel}
          frontFileKey={frontDockedKey}
          editors={editors}
          onSelectTool={handleSelectToolTab}
          onSelectFile={handleSelectFileTab}
          onCloseFile={handleCloseFileTab}
          onToggleExpand={handleTogglePanelExpand}
          onClose={handleClosePanel}
          onResizeStart={handleResizeStart}
          isResizing={dragWidth !== null}
          onResizeBy={handleResizePanelBy}
          toolContent={toolViews}
        />
      </div>
    </div>
  );
}

export default React.memo(WorkspaceMain);
