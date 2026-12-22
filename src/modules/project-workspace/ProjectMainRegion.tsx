import { memo, useCallback } from 'react';

import { useProjectMainState } from '@/modules/project-workspace/context/ProjectsStateContext';
import type { SessionEstablishedContext, SessionNavigationOptions,ProjectWorkspaceShellProps } from '@/shared/types';
import ProjectSessionTabsRegion from '@/modules/project-workspace/ProjectSessionTabsRegion';
import WorkspaceMain from '@/modules/project-workspace/WorkspaceMain';

/** Rendered by ProjectWorkspaceShell to bind this module's project state to WorkspaceMain. */
function ProjectMainRegion({
  isMobile,
  ws,
  sendMessage,
  navigate,
}: ProjectWorkspaceShellProps) {
  const {
    selectedProject,
    selectedSession,
    activeTab,
    setActiveTab,
    setSidebarOpen,
    isLoadingProjects,
    openSettings,
    externalMessageUpdate,
    newSessionTrigger,
    registerOptimisticSession,
    handleProjectSelect,
    handleNewSession,
    refreshProjectsSilently,
    renameSession,
    routeSessionId,
  } = useProjectMainState();

  const handleOpenSidebar = useCallback(() => {
    setSidebarOpen(true);
  }, [setSidebarOpen]);

  const handleNavigateToSession = useCallback((
    targetSessionId: string,
    options?: SessionNavigationOptions,
  ) => {
    navigate(`/session/${targetSessionId}`, { replace: Boolean(options?.replace) });
  }, [navigate]);

  const handleSelectTab = useCallback((targetSessionId: string) => {
    navigate(`/session/${targetSessionId}`);
  }, [navigate]);

  const handleLeaveSession = useCallback(() => {
    // Selecting the project clears the selected session as well as leaving the route; navigating alone would keep the closed session on screen.
    if (selectedProject) handleProjectSelect(selectedProject);
    else navigate('/');
  }, [handleProjectSelect, navigate, selectedProject]);

  const handleSessionEstablished = useCallback((
    targetSessionId: string,
    context: SessionEstablishedContext,
  ) => {
    registerOptimisticSession({ sessionId: targetSessionId, ...context });
  }, [registerOptimisticSession]);

  const handleProjectsRefresh = useCallback(() => {
    void refreshProjectsSilently();
  }, [refreshProjectsSilently]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <ProjectSessionTabsRegion
        onNavigateToSession={handleSelectTab}
        onNewSession={handleNewSession}
        onLeaveSession={handleLeaveSession}
      />
      <div className="min-h-0 flex-1">
        <WorkspaceMain
          selectedProject={selectedProject}
          selectedSession={selectedSession}
          routeSessionId={routeSessionId}
          activeTab={activeTab}
          setActiveTab={setActiveTab}
          ws={ws}
          sendMessage={sendMessage}
          isMobile={isMobile}
          onMenuClick={handleOpenSidebar}
          isLoading={isLoadingProjects}
          onNavigateToSession={handleNavigateToSession}
          onNewSession={handleNewSession}
          onSessionEstablished={handleSessionEstablished}
          onShowSettings={openSettings}
          externalMessageUpdate={externalMessageUpdate}
          newSessionTrigger={newSessionTrigger}
          onProjectSelect={handleProjectSelect}
          onProjectsRefresh={handleProjectsRefresh}
          onRenameSession={renameSession}
        />
      </div>
    </div>
  );
}

export default memo(ProjectMainRegion);
