import { useState } from 'react';

import { FileTree } from '@/modules/file-tree';
import { GitPanel } from '@/modules/git-panel';
import { PluginTabContent } from '@/modules/plugins';
import { BrowserUsePanel } from '@/modules/browser-use';
import { TaskMasterPanel } from '@/modules/task-master';
import type {
  DirectoryRevealRequest,
  FileOpenHandler,
  Project,
  ProjectSession,
  SettingsMainTab,
  WorkspaceTool,
} from '@/shared/types';
import { getPluginNameOfView } from '@/shared/utils';

type WorkspaceToolViewsProps = {
  /** The tool open in the side panel; null while none is. */
  tool: WorkspaceTool | null;
  /** Whether the open tool is on screen: false while the panel is closed or shows a file over it. */
  isToolInView: boolean;
  selectedProject: Project;
  selectedSession: ProjectSession | null;
  isMobile: boolean;
  shouldShowTasksTab: boolean;
  shouldShowBrowserTab: boolean;
  revealDirectory: DirectoryRevealRequest | null;
  /** Grows when the project's files may have changed, which Files and Source Control in view read again on. */
  filesChangedSignal: number;
  onFileOpen: FileOpenHandler;
  onProjectSelect: (project: Project) => void;
  onProjectsRefresh: () => void;
  onShowSettings: (tab?: SettingsMainTab) => void;
};

const isPluginTool = (tool: WorkspaceTool) => getPluginNameOfView(tool) !== null;

/**
 * What a tool out of view is given: the value it had when it was last in view.
 * A hidden tool is only kept for what the user left in it, so it should not
 * follow the workspace to another project and load that project's files or git
 * status out of sight. Back in view it gets the current value at once.
 */
function useValueLastInView<T>(value: T, isInView: boolean): T {
  // The value the tool was last shown with; it stands in for `value` while the tool is hidden.
  const [lastInView, setLastInView] = useState(value);
  if (isInView && lastInView !== value) {
    setLastInView(value);
  }
  return isInView ? value : lastInView;
}

type ToolViewProps = Pick<WorkspaceToolViewsProps, 'selectedProject' | 'onFileOpen' | 'filesChangedSignal'> & { isInView: boolean };

function FilesTool({ isInView, selectedProject, onFileOpen, filesChangedSignal, revealDirectory }: ToolViewProps & Pick<WorkspaceToolViewsProps, 'revealDirectory'>) {
  const project = useValueLastInView(selectedProject, isInView);
  return (
    <FileTree
      selectedProject={project}
      onFileOpen={onFileOpen}
      revealDirectory={revealDirectory}
      isVisible={isInView}
      refreshSignal={filesChangedSignal}
    />
  );
}

function SourceControlTool({
  isInView,
  selectedProject,
  onFileOpen,
  filesChangedSignal,
  isMobile,
  onProjectSelect,
  onProjectsRefresh,
}: ToolViewProps & Pick<WorkspaceToolViewsProps, 'isMobile' | 'onProjectSelect' | 'onProjectsRefresh'>) {
  const project = useValueLastInView(selectedProject, isInView);
  return (
    <GitPanel
      selectedProject={project}
      isMobile={isMobile}
      onFileOpen={onFileOpen}
      onProjectSelect={onProjectSelect}
      onProjectsRefresh={onProjectsRefresh}
      isVisible={isInView}
      refreshSignal={filesChangedSignal}
    />
  );
}

function PluginTool({
  isInView,
  pluginName,
  selectedProject,
  selectedSession,
}: Pick<WorkspaceToolViewsProps, 'selectedProject' | 'selectedSession'> & { isInView: boolean; pluginName: string }) {
  const project = useValueLastInView(selectedProject, isInView);
  const session = useValueLastInView(selectedSession, isInView);
  return <PluginTabContent pluginName={pluginName} selectedProject={project} selectedSession={session} />;
}

/**
 * Rendered by WorkspaceMain inside the side panel: the tools themselves. A
 * tool that was opened stays mounted, hidden, when another takes its place or
 * the panel closes, so the folders that were open in Files or the view Source
 * Control was on are still there on the way back. Plugins are the exception:
 * only the one used last stays, since any number can be installed.
 */
export default function WorkspaceToolViews({
  tool,
  isToolInView,
  selectedProject,
  selectedSession,
  isMobile,
  shouldShowTasksTab,
  shouldShowBrowserTab,
  revealDirectory,
  filesChangedSignal,
  onFileOpen,
  onProjectSelect,
  onProjectsRefresh,
  onShowSettings,
}: WorkspaceToolViewsProps) {
  // The tools opened since the workspace loaded, which stay mounted. A tool is added the
  // first time it opens, so a tool nobody opened costs nothing.
  const [keptTools, setKeptTools] = useState<WorkspaceTool[]>(() => (tool === null ? [] : [tool]));
  if (tool !== null && !keptTools.includes(tool)) {
    setKeptTools([
      ...keptTools.filter((kept) => !(isPluginTool(tool) && isPluginTool(kept))),
      tool,
    ]);
  }

  const isInView = (candidate: WorkspaceTool) => isToolInView && tool === candidate;
  const frameClassName = (candidate: WorkspaceTool) => (isInView(candidate) ? 'h-full overflow-hidden' : 'hidden');

  return (
    <>
      {keptTools.includes('files') && (
        <div className={frameClassName('files')}>
          <FilesTool
            isInView={isInView('files')}
            selectedProject={selectedProject}
            onFileOpen={onFileOpen}
            filesChangedSignal={filesChangedSignal}
            revealDirectory={revealDirectory}
          />
        </div>
      )}

      {keptTools.includes('git') && (
        <div className={frameClassName('git')}>
          <SourceControlTool
            isInView={isInView('git')}
            selectedProject={selectedProject}
            onFileOpen={onFileOpen}
            filesChangedSignal={filesChangedSignal}
            isMobile={isMobile}
            onProjectSelect={onProjectSelect}
            onProjectsRefresh={onProjectsRefresh}
          />
        </div>
      )}

      {shouldShowBrowserTab && keptTools.includes('browser') && (
        <div className={frameClassName('browser')}>
          <BrowserUsePanel isVisible={isInView('browser')} onShowSettings={onShowSettings} />
        </div>
      )}

      {/* Mounted whether or not it was opened: the board hides itself, and loads with the project. */}
      {shouldShowTasksTab && <TaskMasterPanel isVisible={isInView('tasks')} />}

      {keptTools.filter(isPluginTool).map((pluginTool) => (
        <div key={pluginTool} className={frameClassName(pluginTool)}>
          <PluginTool
            isInView={isInView(pluginTool)}
            pluginName={getPluginNameOfView(pluginTool) ?? ''}
            selectedProject={selectedProject}
            selectedSession={selectedSession}
          />
        </div>
      ))}
    </>
  );
}
