import { memo, useCallback, useMemo } from 'react';

import { useOpenSessionTabs } from '@/modules/project-workspace/hooks/useOpenSessionTabs';
import {
  useProjectMainState,
  useProjectSidebarState,
} from '@/modules/project-workspace/context/ProjectsStateContext';
import WorkspaceSessionTabs from '@/modules/project-workspace/WorkspaceSessionTabs';
import { useBackgroundSessionIdSet, useBusySessionIdSet } from '@/shared/context/SessionProtectionContext';
import type { Project, ResolvedSessionTab, SessionTabStatus } from '@/shared/types';
import { getSessionTitle } from '@/shared/utils';

type ProjectSessionTabsRegionProps = {
  /** Shows a session: the shell navigates to its route, which selects the owning project. */
  onNavigateToSession: (sessionId: string) => void;
  /** Starts a blank session in the active project. */
  onNewSession: (project: Project) => void;
  /** Leaves the session route once the last open tab is closed. */
  onLeaveSession: () => void;
};

/** Rendered by ProjectMainRegion above the workspace to bind open-session state, session activity and navigation to the tab strip. */
function ProjectSessionTabsRegion({ onNavigateToSession, onNewSession, onLeaveSession }: ProjectSessionTabsRegionProps) {
  const { selectedProject, selectedSession } = useProjectMainState();
  const {
    sidebarSharedProps: { projects, attentionSessionIds },
  } = useProjectSidebarState();
  const busySessionIds = useBusySessionIdSet();
  const backgroundSessionIds = useBackgroundSessionIdSet();
  const { tabs, closeTab, closeTabs, renameTab, moveTab } = useOpenSessionTabs({ selectedProject, selectedSession });
  const activeSessionId = selectedSession?.id ?? null;

  const resolvedTabs = useMemo<ResolvedSessionTab[]>(() => {
    const sessionsById = new Map<string, { title: string; projectName: string }>();
    for (const project of projects) {
      for (const session of project.sessions ?? []) {
        sessionsById.set(session.id, { title: getSessionTitle(session), projectName: project.displayName });
      }
    }
    const projectNames = new Map(projects.map((project) => [project.projectId, project.displayName]));

    return tabs.map((tab) => {
      const live = sessionsById.get(tab.id);
      let status: SessionTabStatus = 'idle';
      if (busySessionIds.has(tab.id)) {
        status = backgroundSessionIds.has(tab.id) ? 'background' : 'running';
      } else if (attentionSessionIds.has(tab.id) && tab.id !== activeSessionId) {
        status = 'attention';
      }
      return {
        ...tab,
        sessionTitle: live?.title ?? tab.title,
        title: tab.customTitle || (live?.title ?? tab.title),
        projectName: live?.projectName ?? projectNames.get(tab.projectId) ?? '',
        status,
      };
    });
  }, [activeSessionId, attentionSessionIds, backgroundSessionIds, busySessionIds, projects, tabs]);

  const handleClose = useCallback((sessionId: string) => {
    const nextSessionId = closeTab(sessionId, activeSessionId);
    if (sessionId !== activeSessionId) return;
    if (nextSessionId) onNavigateToSession(nextSessionId);
    else onLeaveSession();
  }, [activeSessionId, closeTab, onLeaveSession, onNavigateToSession]);

  const handleCloseMany = useCallback((sessionIds: string[]) => {
    const nextSessionId = closeTabs(sessionIds, activeSessionId);
    if (!activeSessionId || !sessionIds.includes(activeSessionId)) return;
    if (nextSessionId) onNavigateToSession(nextSessionId);
    else onLeaveSession();
  }, [activeSessionId, closeTabs, onLeaveSession, onNavigateToSession]);

  const handleNewSession = useCallback(() => {
    if (selectedProject) onNewSession(selectedProject);
  }, [onNewSession, selectedProject]);

  if (resolvedTabs.length === 0) return null;

  return (
    <WorkspaceSessionTabs
      tabs={resolvedTabs}
      activeSessionId={activeSessionId}
      onSelect={onNavigateToSession}
      onClose={handleClose}
      onCloseMany={handleCloseMany}
      onRename={renameTab}
      onMove={moveTab}
      onNewSession={handleNewSession}
    />
  );
}

export default memo(ProjectSessionTabsRegion);
