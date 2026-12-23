import { memo, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import {
  useProjectMainState,
  useProjectSidebarState,
} from '@/modules/project-workspace/context/ProjectsStateContext';
import WorkspaceSessionTabs from '@/modules/project-workspace/WorkspaceSessionTabs';
import { useSessionTabs } from '@/shared/context/SessionTabsContext';
import { useBackgroundSessionIdSet, useBusySessionIdSet } from '@/shared/context/SessionProtectionContext';
import type { ResolvedSessionTab, SessionTabStatus } from '@/shared/types';
import { getSessionTitle } from '@/shared/utils';

type ProjectSessionTabsRegionProps = {
  /** Shows a session: the shell navigates to its route, which selects the owning project. */
  onNavigateToSession: (sessionId: string) => void;
  /** Leaves the session route once the last open tab is closed. */
  onLeaveSession: () => void;
};

/** Rendered by ProjectMainRegion above the workspace to bind the open tabs, session activity and navigation to the tab strip. */
function ProjectSessionTabsRegion({ onNavigateToSession, onLeaveSession }: ProjectSessionTabsRegionProps) {
  const { t } = useTranslation();
  const { selectedProject, selectedSession, handleCreateSession, renameSession } = useProjectMainState();
  const {
    sidebarSharedProps: { projects, attentionSessionIds },
  } = useProjectSidebarState();
  const busySessionIds = useBusySessionIdSet();
  const backgroundSessionIds = useBackgroundSessionIdSet();
  const sessionTabs = useSessionTabs();
  const tabs = sessionTabs?.tabs;
  const selectedProjectId = selectedProject?.projectId ?? null;
  const activeSessionId = selectedSession?.id ?? null;

  const resolvedTabs = useMemo<ResolvedSessionTab[]>(() => {
    const sessionsById = new Map<string, { title: string; projectName: string }>();
    for (const project of projects) {
      for (const session of project.sessions ?? []) {
        sessionsById.set(session.id, { title: getSessionTitle(session), projectName: project.displayName });
      }
    }
    const projectNames = new Map(projects.map((project) => [project.projectId, project.displayName]));

    // Each project has its own tabs; the strip shows only those of the selected project.
    return (tabs ?? [])
      .filter((tab) => tab.projectId === selectedProjectId)
      .map((tab) => {
        const live = sessionsById.get(tab.id);
        let status: SessionTabStatus = 'idle';
        if (busySessionIds.has(tab.id)) {
          status = backgroundSessionIds.has(tab.id) ? 'background' : 'running';
        } else if (attentionSessionIds.has(tab.id) && tab.id !== activeSessionId) {
          status = 'attention';
        }
        return {
          ...tab,
          title: live?.title ?? tab.title,
          projectName: live?.projectName ?? projectNames.get(tab.projectId) ?? '',
          status,
        };
      });
  }, [activeSessionId, attentionSessionIds, backgroundSessionIds, busySessionIds, projects, selectedProjectId, tabs]);

  const closeTabs = sessionTabs?.closeTabs;
  const handleCloseMany = useCallback((tabIds: string[]) => {
    const nextSessionId = closeTabs?.(tabIds, activeSessionId);
    if (!activeSessionId || !tabIds.includes(activeSessionId)) return;
    if (nextSessionId) onNavigateToSession(nextSessionId);
    else onLeaveSession();
  }, [activeSessionId, closeTabs, onLeaveSession, onNavigateToSession]);

  const handleClose = useCallback((tabId: string) => handleCloseMany([tabId]), [handleCloseMany]);

  // A new tab is a new session: it is created right away, so it is listed in the sidebar like any other.
  const handleNewSession = useCallback(() => {
    if (selectedProject) void handleCreateSession(selectedProject);
  }, [handleCreateSession, selectedProject]);

  // A tab is a view of its session, so naming the tab names the session (the sidebar and header follow); naming also keeps a preview tab open.
  const pinTab = sessionTabs?.pinTab;
  const setTabTitle = sessionTabs?.setTabTitle;
  const handleRename = useCallback(async (tabId: string, name: string) => {
    pinTab?.(tabId);
    try {
      if (await renameSession(tabId, name)) {
        setTabTitle?.(tabId, name.trim());
      } else {
        alert(t('sidebar:messages.renameSessionFailed'));
      }
    } catch (error) {
      console.error('[Workspace] Error renaming session from its tab:', error);
      alert(t('sidebar:messages.renameSessionError'));
    }
  }, [pinTab, renameSession, setTabTitle, t]);

  if (!sessionTabs || resolvedTabs.length === 0) return null;

  return (
    <WorkspaceSessionTabs
      tabs={resolvedTabs}
      activeSessionId={activeSessionId}
      onSelect={onNavigateToSession}
      onClose={handleClose}
      onCloseMany={handleCloseMany}
      onRename={handleRename}
      onPin={sessionTabs.pinTab}
      onMove={sessionTabs.moveTab}
      onNewSession={handleNewSession}
    />
  );
}

export default memo(ProjectSessionTabsRegion);
