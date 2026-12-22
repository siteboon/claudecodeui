import { memo, useEffect, useMemo } from 'react';
import type { ReactNode } from 'react';

import { useProjectMainState } from '@/modules/project-workspace/context/ProjectsStateContext';
import { useOpenSessionTabs } from '@/modules/project-workspace/hooks/useOpenSessionTabs';
import { SessionTabsContext } from '@/shared/context/SessionTabsContext';

/** Rendered by ProjectWorkspaceShell around the sidebar and the main region so the tab strip and the sidebar's open-as-tab buttons share one list of open tabs. */
function SessionTabsProvider({ children }: { children: ReactNode }) {
  const {
    selectedProject,
    selectedSession,
    newlyCreatedSessionId,
    clearNewlyCreatedSessionId,
    removedSessionIds,
    clearRemovedSessionIds,
  } = useProjectMainState();
  const state = useOpenSessionTabs({ selectedProject, selectedSession, newlyCreatedSessionId });
  const { tabs, permanentSessionIds, pinTab, toggleSessionTab, closeTab, closeTabs, moveTab, setTabTitle } = state;

  // Once the created session has its tab the id is spent; closing that tab and looking at the session again must open a preview.
  useEffect(() => {
    if (newlyCreatedSessionId && tabs.some((tab) => tab.id === newlyCreatedSessionId)) clearNewlyCreatedSessionId();
  }, [clearNewlyCreatedSessionId, newlyCreatedSessionId, tabs]);

  // A deleted or archived session has nothing left to show, so its tab goes with it.
  useEffect(() => {
    if (removedSessionIds.length === 0) return;
    closeTabs(removedSessionIds, null);
    clearRemovedSessionIds(removedSessionIds);
  }, [clearRemovedSessionIds, closeTabs, removedSessionIds]);

  const value = useMemo(
    () => ({ tabs, permanentSessionIds, pinTab, toggleSessionTab, closeTab, closeTabs, moveTab, setTabTitle }),
    [tabs, permanentSessionIds, pinTab, toggleSessionTab, closeTab, closeTabs, moveTab, setTabTitle],
  );

  return <SessionTabsContext.Provider value={value}>{children}</SessionTabsContext.Provider>;
}

export default memo(SessionTabsProvider);
