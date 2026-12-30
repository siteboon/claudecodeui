import { createContext, useContext } from 'react';

import type { useProjectsState } from '@/modules/project-workspace/hooks/useProjectsState';

type ProjectsState = ReturnType<typeof useProjectsState>;

export type ProjectSidebarState = Pick<
  ProjectsState,
  'sidebarOpen' | 'setSidebarOpen' | 'sidebarSharedProps'
>;

export type ProjectMainState = Pick<
  ProjectsState,
  | 'selectedProject'
  | 'selectedSession'
  | 'activeTab'
  | 'setActiveTab'
  | 'setSidebarOpen'
  | 'isLoadingProjects'
  | 'openSettings'
  | 'externalMessageUpdate'
  | 'newSessionTrigger'
  | 'registerOptimisticSession'
  | 'handleProjectSelect'
  | 'handleNewSession'
  | 'refreshProjectsSilently'
  | 'renameSession'
> & {
  /** The session id the route names; null on the project-only route. */
  routeSessionId: string | null;
};

export type ProjectCommandState = Pick<
  ProjectsState,
  'selectedProject' | 'handleNewSession' | 'openSettings' | 'setActiveTab'
>;

export type ProjectEffectsState = Pick<
  ProjectsState,
  'openSettings' | 'refreshProjectsSilently' | 'setActiveTab' | 'setSidebarOpen'
>;

export type ProjectActiveSessionState = {
  activeSessionId: string | null;
};

export const ProjectSidebarContext = createContext<ProjectSidebarState | null>(null);

export const ProjectMainContext = createContext<ProjectMainState | null>(null);

export const ProjectCommandContext = createContext<ProjectCommandState | null>(null);

export const ProjectEffectsContext = createContext<ProjectEffectsState | null>(null);

export const ProjectActiveSessionContext = createContext<ProjectActiveSessionState | null>(null);

function useRequiredProjectContext<T>(value: T | null, hookName: string): T {
  if (!value) {
    throw new Error(`${hookName} must be used within ProjectsStateProvider`);
  }
  return value;
}

export function useProjectSidebarState(): ProjectSidebarState {
  return useRequiredProjectContext(useContext(ProjectSidebarContext), 'useProjectSidebarState');
}

export function useProjectMainState(): ProjectMainState {
  return useRequiredProjectContext(useContext(ProjectMainContext), 'useProjectMainState');
}

export function useProjectCommandState(): ProjectCommandState {
  return useRequiredProjectContext(useContext(ProjectCommandContext), 'useProjectCommandState');
}

export function useProjectEffectsState(): ProjectEffectsState {
  return useRequiredProjectContext(useContext(ProjectEffectsContext), 'useProjectEffectsState');
}

export function useProjectActiveSessionState(): ProjectActiveSessionState {
  return useRequiredProjectContext(
    useContext(ProjectActiveSessionContext),
    'useProjectActiveSessionState',
  );
}

/**
 * The project list and a silent refresh for components that can also render outside the workspace (plugin hosts in
 * exports or tests): null there instead of throwing like the hooks above.
 */
export function useOptionalProjectActions(): {
  projects: ProjectsState['sidebarSharedProps']['projects'];
  refresh: ProjectsState['refreshProjectsSilently'];
  /** Drops a project from local state and leaves it if it was selected, as the sidebar's delete does. */
  removeProject: ProjectsState['sidebarSharedProps']['onProjectDelete'];
  /** Drops a session from local state and leaves it if it was selected, as the sidebar's session delete does. */
  removeSession: ProjectsState['sidebarSharedProps']['onSessionDelete'];
} | null {
  const sidebar = useContext(ProjectSidebarContext);
  const main = useContext(ProjectMainContext);
  if (!sidebar || !main) return null;
  return {
    projects: sidebar.sidebarSharedProps.projects,
    refresh: main.refreshProjectsSilently,
    removeProject: sidebar.sidebarSharedProps.onProjectDelete,
    removeSession: sidebar.sidebarSharedProps.onSessionDelete,
  };
}
