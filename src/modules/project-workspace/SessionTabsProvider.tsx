import { memo, useEffect, useMemo } from 'react';
import type { ReactNode } from 'react';

import { useProjectMainState } from '@/modules/project-workspace/context/ProjectsStateContext';
import { useOpenSessionTabs } from '@/modules/project-workspace/hooks/useOpenSessionTabs';
import { SessionTabsContext } from '@/shared/context/SessionTabsContext';
import { useUiPreferences } from '@/shared/context/UiPreferencesContext';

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
  const { sessionTabs: isEnabled } = useUiPreferences();
  // While tabs are off, looking at a session must not collect one; the tabs kept from before stay as they were.
  const state = useOpenSessionTabs({ selectedProject, selectedSession: isEnabled ? selectedSession : null, newlyCreatedSessionId });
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

  // No context is how the tab strip and the sidebar learn that there are no tabs.
  return <SessionTabsContext.Provider value={isEnabled ? value : null}>{children}</SessionTabsContext.Provider>;
}

export default memo(SessionTabsProvider);
