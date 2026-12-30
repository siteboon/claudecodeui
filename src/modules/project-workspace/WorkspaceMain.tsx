import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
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
import { EditorSidebar, useEditorSidebar } from '@/modules/code-editor';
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
 * that Files, Source Control, the Browser, Tasks, plugins and an open file show in.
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
    panelWidth,
    panelExpanded,
    showView,
    toggleTool,
    closeTool,
    setPanelFront,
    setPanelWidth,
    setPanelExpanded,
    setToolCoversMain,
  } = views;

  const { tasksEnabled, isTaskMasterInstalled } = useTasksSettings();
  const browserUseEnabled = useBrowserUseEnabled();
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
  // Whether the editor left the panel for its floating window (its own pop-out button), which
  // gives the panel's place back to the tool.
  const [isEditorPoppedOut, setIsEditorPoppedOut] = useState(false);
  // The whole workspace, to find the header's control that takes the keyboard when the panel closes.
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  // Which header control gets the keyboard once the panel has closed: the closed tool's button,
  // or the main view's tab. Null when the keyboard was not in the panel, and so is not moved.
  const focusAfterCloseRef = useRef<WorkspaceTool | 'main' | null>(null);

  const shouldShowTasksTab = Boolean(tasksEnabled && isTaskMasterInstalled);
  const shouldShowBrowserTab = browserUseEnabled === true;

  const {
    editingFile,
    editorWidth,
    hasManualWidth,
    resizeHandleRef,
    handleFileOpen,
    handleCloseEditor,
    handleRequestCloseEditor,
    handleResizeStart: handleEditorResizeStart,
    handleUnsavedChangesChange,
  } = useEditorSidebar({
    selectedProject,
    isMobile,
  });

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
  // the shell only to drop it.
  const isLayoutKnown = isMobile || rowWidth !== null;
  // A file opens as a tab of the panel where the panel fits beside the main view. Elsewhere,
  // and when popped out, the editor floats over the page as it always did.
  const isFileDocked = editingFile !== null && !hasNoRoomBeside && !isEditorPoppedOut;
  const isPanelOpen = tool !== null || isFileDocked;
  const isPanelCovering = isPanelOpen && (hasNoRoomBeside || panelExpanded);
  const frontInPanel = isFileDocked && (panelFront === 'file' || tool === null) ? 'file' : 'tool';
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
    const wasOpened = handleFileOpen(filePath, diffInfo, line);
    if (wasOpened) {
      setPanelFront('file');
    }
    return wasOpened;
  }, [handleFileOpen, setPanelFront]);

  // Resolves bare/partial file references (e.g. links inside chat messages) to
  // real project files before opening them in the in-app editor.
  const resolvedFileOpen = useFileOpenResolver(selectedProject, openFileInPanel);

  const showAllTasks = useCallback(() => {
    showView('tasks');
  }, [showView]);

  // Opens the file with the Files tool behind it, so the tree is one tab away.
  const openFile = useCallback((filePath: string) => {
    if (handleFileOpen(filePath)) {
      showView('files');
      setPanelFront('file');
    }
  }, [handleFileOpen, setPanelFront, showView]);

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

  // The header's icon of the open tool closes it, except while a file is in front of it: then
  // the icon brings the tool back to the front, which is what a click on it asks for there.
  const handleToggleTool = useCallback((nextTool: WorkspaceTool) => {
    if (tool === nextTool && frontInPanel === 'file') {
      setPanelFront('tool');
      return;
    }
    toggleTool(nextTool);
  }, [frontInPanel, setPanelFront, toggleTool, tool]);

  // The editor closed itself (its own X or Escape, which ask about unsaved text first).
  const handleEditorClosed = useCallback(() => {
    handleCloseEditor();
    setPanelFront('tool');
  }, [handleCloseEditor, setPanelFront]);

  // The panel's own close button closes what is in it: the tool and the docked file. A file
  // with unsaved text asks first, and the panel stays when the user keeps the file.
  const handleClosePanel = useCallback(() => {
    if (isFileDocked && !handleRequestCloseEditor()) {
      return;
    }
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused.closest('[data-workspace-side-panel]') !== null) {
      focusAfterCloseRef.current = tool ?? 'main';
    }
    setPanelFront('tool');
    closeTool();
  }, [closeTool, handleRequestCloseEditor, isFileDocked, setPanelFront, tool]);

  const handleTogglePanelExpand = useCallback(() => {
    setPanelExpanded(!panelExpanded);
  }, [panelExpanded, setPanelExpanded]);

  const handleResizePanelBy = useCallback((pixels: number) => {
    setPanelWidth(clamp(shownPanelWidth + pixels, MIN_PANEL_WIDTH, maxPanelWidth));
  }, [maxPanelWidth, setPanelWidth, shownPanelWidth]);

  if (isLoading) {
    return <WorkspaceStateView mode="loading" isMobile={isMobile} onMenuClick={onMenuClick} />;
  }

  if (!selectedProject) {
    return <WorkspaceStateView mode="empty" isMobile={isMobile} onMenuClick={onMenuClick} />;
  }

  let toolLabel: string | null = null;
  if (openPluginName !== null) {
    const plugin = plugins.find((candidate) => candidate.name === openPluginName);
    toolLabel = plugin ? getLocalizedPluginText(plugin, i18n).name : openPluginName;
  } else if (tool !== null) {
    toolLabel = t(`tabs.${tool}`);
  }

  const isChatInView = mainView === 'chat' && !isPanelCovering;

  return (
    <div ref={workspaceRef} className="flex h-full flex-col">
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
        isMobile={isMobile}
        onMenuClick={onMenuClick}
        onRenameSession={onRenameSession}
        sessionNav={<WorkspaceSessionNav isMobile={isMobile} />}
      />

      <div ref={setRow} className="flex min-h-0 flex-1 overflow-hidden">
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

        <WorkspaceSidePanel
          isOpen={isPanelOpen}
          isCovering={isPanelCovering}
          isExpanded={panelExpanded}
          canExpand={!hasNoRoomBeside}
          width={shownPanelWidth}
          minWidth={MIN_PANEL_WIDTH}
          maxWidth={maxPanelWidth}
          toolLabel={toolLabel}
          file={isFileDocked && editingFile ? { name: editingFile.name, path: editingFile.path } : null}
          front={frontInPanel}
          isFileFloating={editingFile !== null && !isFileDocked}
          onFrontChange={setPanelFront}
          onToggleExpand={handleTogglePanelExpand}
          onClose={handleClosePanel}
          onResizeStart={handleResizeStart}
          onResizeBy={handleResizePanelBy}
          toolContent={(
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
          )}
          fileContent={(
            <EditorSidebar
              editingFile={editingFile}
              // No room to dock means the floating editor, which is what `isMobile` asks for.
              isMobile={hasNoRoomBeside}
              editorExpanded={panelExpanded}
              // The panel owns the width and the handle; these four are the editor's own,
              // which it only uses when it is docked by itself.
              editorWidth={editorWidth}
              hasManualWidth={hasManualWidth}
              resizeHandleRef={resizeHandleRef}
              onResizeStart={handleEditorResizeStart}
              onCloseEditor={handleEditorClosed}
              onToggleEditorExpand={handleTogglePanelExpand}
              onUnsavedChangesChange={handleUnsavedChangesChange}
              projectPath={selectedProject.path}
              embedded
              isInView={isPanelOpen && frontInPanel === 'file'}
              onPoppedOutChange={setIsEditorPoppedOut}
            />
          )}
        />
      </div>
    </div>
  );
}

export default React.memo(WorkspaceMain);
