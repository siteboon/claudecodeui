import { useCallback, useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { useBackgroundSessionIdSet, useBusySessionIdSet } from '@/shared/context/SessionProtectionContext';
import type { LLMProvider, Project, ProjectSession, SessionTabView } from '@/shared/types';
import { getSessionTitle } from '@/shared/utils';
import { useProjectSessionTabsState } from '@/modules/project-workspace/context/ProjectsStateContext';
import {
  closeSessionTab,
  openSessionTab,
  refreshSessionTab,
  useOpenSessionTabs,
} from '@/shared/hooks/useOpenSessionTabs';

/** The tab id of the unsent new session, which has no session id yet. Never stored. */
const DRAFT_TAB_ID = 'new-session-draft';

type SessionTabs = {
  /** Every open tab in strip order, the unsent new session last. */
  tabs: SessionTabView[];
  projects: Project[];
  selectedProject: Project | null;
  selectTab: (tabId: string) => void;
  closeTab: (tabId: string) => void;
  /** Starts a new session in a project, as the sidebar's New Session does. */
  startNewSession: (project: Project) => void;
  renameSession: (sessionId: string, summary: string) => Promise<boolean>;
};

type LoadedSession = { session: ProjectSession; project: Project };

/**
 * The view model behind the header's session tabs: the stored tabs joined with
 * the loaded sessions, the selection and the busy sessions.
 *
 * It also keeps the stored list in step with the app: the selected session
 * always has a tab, and a tab's stored title follows the session's.
 */
export function useSessionTabs(): SessionTabs {
  const { t } = useTranslation();
  const {
    projects,
    selectedProject,
    selectedSession,
    attentionSessionIds,
    handleSessionSelect,
    handleSessionOpenById,
    handleNewSession,
    renameSession,
  } = useProjectSessionTabsState();
  const { tabs: storedTabs } = useOpenSessionTabs();
  const busySessionIds = useBusySessionIdSet();
  const backgroundSessionIds = useBackgroundSessionIdSet();

  // Every session on a loaded project page, by id. A tab's session can be missing from it:
  // only each project's first page of sessions is loaded.
  const loadedSessions = useMemo(() => {
    const byId = new Map<string, LoadedSession>();
    for (const project of projects) {
      for (const session of project.sessions ?? []) {
        byId.set(session.id, { session, project });
      }
    }
    return byId;
  }, [projects]);

  // The sessions whose tab must not be closed to make room: working, or not yet looked at.
  const protectedIds = useMemo(
    () => new Set([...busySessionIds, ...attentionSessionIds]),
    [attentionSessionIds, busySessionIds],
  );

  const selectedSessionId = selectedSession?.id ?? null;
  const selectedProjectId = selectedProject?.projectId;

  // What the stored tab of the selected session should say, as one comparable string so the
  // effect below runs when a detail changes and not on every new session object.
  const selectedDetailsKey = useMemo(() => {
    if (!selectedSession) {
      return null;
    }
    const loaded = loadedSessions.get(selectedSession.id);
    const session = loaded?.session ?? selectedSession;
    // The selection's project is only trusted for a session that says it belongs to it:
    // right after a click on another project's tab the two are briefly out of step.
    const project = loaded?.project
      ?? (selectedProject && selectedSession.__projectId === selectedProject.projectId ? selectedProject : null);
    return JSON.stringify({
      id: selectedSession.id,
      // A session that is still resolving has no title; an empty one keeps the stored title.
      title: session.summary || session.title || session.name ? getSessionTitle(session) : '',
      provider: session.__provider ?? selectedSession.__provider,
      projectId: project?.projectId ?? selectedSession.__projectId,
      projectName: project?.displayName,
    });
  }, [loadedSessions, selectedProject, selectedSession]);

  // Opening a session anywhere (sidebar, link, reload) gives it a tab and counts as a use of it.
  useEffect(() => {
    if (!selectedDetailsKey) {
      return;
    }
    openSessionTab(JSON.parse(selectedDetailsKey), protectedIds);
    // `protectedIds` only matters at the moment a tab is opened; re-running when it changes would
    // count every status change as a use of the tab.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSessionId]);

  // Details that arrive later (the title of a new session, a rename) reach the stored tab without
  // counting as a use of it.
  useEffect(() => {
    if (selectedDetailsKey) {
      refreshSessionTab(JSON.parse(selectedDetailsKey));
    }
  }, [selectedDetailsKey]);

  const tabs = useMemo<SessionTabView[]>(() => {
    const toView = (
      id: string,
      stored: { title: string; provider?: LLMProvider; projectId?: string; projectName?: string },
    ): SessionTabView => {
      const loaded = loadedSessions.get(id);
      const projectId = loaded?.project.projectId ?? stored.projectId;
      const isWorking = busySessionIds.has(id) && !backgroundSessionIds.has(id);
      return {
        id,
        title: loaded ? getSessionTitle(loaded.session) : stored.title || t('mainContent.newSession'),
        provider: loaded?.session.__provider ?? stored.provider,
        projectId,
        projectName: loaded?.project.displayName ?? stored.projectName,
        isActive: id === selectedSessionId,
        isWorking,
        // One status at a time: while the spinner shows, the mark waits. It comes when the work
        // ends, which is when there is something to go and read.
        needsAttention: !isWorking && id !== selectedSessionId && attentionSessionIds.has(id),
        isOtherProject: Boolean(projectId && selectedProjectId && projectId !== selectedProjectId),
        isDraft: false,
        canClose: true,
      };
    };

    const views = storedTabs.map((tab) => toView(tab.id, tab));

    // The selected session is drawn as a tab on the same render it is selected, before the
    // effect above has stored it.
    if (selectedSession && !storedTabs.some((tab) => tab.id === selectedSession.id)) {
      views.push(toView(selectedSession.id, {
        title: selectedSession.summary || selectedSession.title || selectedSession.name ? getSessionTitle(selectedSession) : '',
        provider: selectedSession.__provider,
        projectId: selectedSession.__projectId,
      }));
    }

    // No session selected means the composer is on a new, unsent session.
    if (!selectedSession && selectedProject) {
      views.push({
        id: DRAFT_TAB_ID,
        title: t('mainContent.newSession'),
        projectId: selectedProject.projectId,
        projectName: selectedProject.displayName,
        isActive: true,
        isWorking: false,
        needsAttention: false,
        isOtherProject: false,
        isDraft: true,
        // Closing the unsent session goes back to a neighbour, so there has to be one.
        canClose: views.length > 0,
      });
    }

    return views;
  }, [
    attentionSessionIds,
    backgroundSessionIds,
    busySessionIds,
    loadedSessions,
    selectedProject,
    selectedProjectId,
    selectedSession,
    selectedSessionId,
    storedTabs,
    t,
  ]);

  // Brings the session of a tab into view.
  const openTab = useCallback((tab: SessionTabView) => {
    const loaded = loadedSessions.get(tab.id);
    if (loaded) {
      // On a loaded page: select it as a click on its sidebar row does. The route sync then
      // selects its project too, when that differs from the one in view.
      handleSessionSelect({ ...loaded.session, __projectId: loaded.project.projectId });
      return;
    }
    // Only each project's first page of sessions is loaded, so an older session has no object
    // here to select. Its id is enough: the route looks up the session and its project.
    handleSessionOpenById(tab.id);
  }, [handleSessionOpenById, handleSessionSelect, loadedSessions]);

  const selectTab = useCallback((tabId: string) => {
    const tab = tabs.find((candidate) => candidate.id === tabId);
    if (!tab || tab.isDraft || tab.isActive) {
      return;
    }
    openTab(tab);
  }, [openTab, tabs]);

  const closeTab = useCallback((tabId: string) => {
    const index = tabs.findIndex((candidate) => candidate.id === tabId);
    const tab = tabs[index];
    if (!tab || !tab.canClose) {
      return;
    }

    if (tab.isActive) {
      // Closing the tab in view moves to its right-hand neighbour, else the left one. The move
      // comes first so the selection never points at a session whose tab is already gone.
      const neighbour = tabs[index + 1] ?? tabs[index - 1];
      if (neighbour && !neighbour.isDraft) {
        openTab(neighbour);
      } else if (!tab.isDraft && selectedProject) {
        // The last session tab was closed: what is left is the project's new, unsent session.
        handleNewSession(selectedProject);
      }
    }

    if (!tab.isDraft) {
      closeSessionTab(tab.id);
    }
  }, [handleNewSession, openTab, selectedProject, tabs]);

  return {
    tabs,
    projects,
    selectedProject,
    selectTab,
    closeTab,
    startNewSession: handleNewSession,
    renameSession,
  };
}
