import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { OpenSessionTab, Project, ProjectSession, SessionTabsContextValue } from '@/shared/types';
import { getSessionTitle } from '@/shared/utils';

const STORAGE_KEY = 'open-session-tabs';
/** Oldest tabs fall off past this count so a long-lived browser profile cannot grow the strip forever. */
const MAX_OPEN_TABS = 30;

const isOpenSessionTab = (value: unknown): value is OpenSessionTab => {
  if (!value || typeof value !== 'object') return false;
  const tab = value as Record<string, unknown>;
  return (
    typeof tab.id === 'string' &&
    typeof tab.projectId === 'string' &&
    typeof tab.title === 'string' &&
    (tab.isPreview === undefined || typeof tab.isPreview === 'boolean')
  );
};

const readStoredTabs = (): OpenSessionTab[] => {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter(isOpenSessionTab).slice(-MAX_OPEN_TABS) : [];
  } catch {
    return [];
  }
};

/** Pure reducer step: refreshes the stored title of the tab a session already has. */
const refreshTab = (tabs: OpenSessionTab[], next: OpenSessionTab): OpenSessionTab[] => {
  const index = tabs.findIndex((tab) => tab.id === next.id);
  const current = tabs[index];
  if (current.title === next.title && current.projectId === next.projectId) return tabs;
  // The tab shows the session's own title, so a rename of the session (from anywhere) is followed here.
  return tabs.map((tab, position) => (position === index ? { ...tab, title: next.title, projectId: next.projectId } : tab));
};

type UseOpenSessionTabsArgs = {
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  /** A session the user just created with a new tab; it gets a permanent tab rather than a preview. */
  newlyCreatedSessionId: string | null;
};

/** Used by the project-workspace SessionTabsProvider to keep the list of open tabs: permanent tabs and one preview tab per project, persisted per browser. */
export function useOpenSessionTabs({
  selectedProject,
  selectedSession,
  newlyCreatedSessionId,
}: UseOpenSessionTabsArgs): SessionTabsContextValue {
  // Essential: the strip's contents must survive navigation between sessions and page reloads,
  // which the route alone (one session id) cannot express. Mirrored to localStorage on change.
  const [tabs, setTabs] = useState<OpenSessionTab[]>(readStoredTabs);

  // Lets closeTab compute the successor synchronously; a setState updater runs later and cannot return a value.
  const tabsRef = useRef(tabs);
  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);

  // Lets the toggle know which session is on screen without making its identity change with every navigation.
  const selectedSessionIdRef = useRef<string | null>(null);
  selectedSessionIdRef.current = selectedSession?.id ?? null;

  const selectedSessionId = selectedSession?.id ?? null;
  const selectedTitle = selectedSession ? getSessionTitle(selectedSession) : '';
  const selectedProjectId = selectedProject?.projectId ?? null;
  const sessionProjectId = selectedSession?.__projectId ?? null;

  // A session shown from the sidebar or a link gets a tab: the one it already has, a permanent one when the
  // user just created it, or else the project's single preview tab (replaced by the next session looked at).
  useEffect(() => {
    if (!selectedSessionId || !selectedProjectId) return;
    // A session picked in the sidebar is shown a render before its project is selected; filing it under the
    // previous project would replace that project's preview tab.
    if (sessionProjectId && sessionProjectId !== selectedProjectId) return;
    setTabs((current) => {
      if (current.some((tab) => tab.id === selectedSessionId)) {
        return refreshTab(current, { id: selectedSessionId, projectId: selectedProjectId, title: selectedTitle });
      }

      if (selectedSessionId === newlyCreatedSessionId) {
        return [...current, { id: selectedSessionId, projectId: selectedProjectId, title: selectedTitle }].slice(-MAX_OPEN_TABS);
      }

      const next: OpenSessionTab = { id: selectedSessionId, projectId: selectedProjectId, title: selectedTitle, isPreview: true };
      const previewIndex = current.findIndex((tab) => tab.isPreview && tab.projectId === selectedProjectId);
      if (previewIndex !== -1) return current.map((tab, position) => (position === previewIndex ? next : tab));
      return [...current, next].slice(-MAX_OPEN_TABS);
    });
  }, [selectedSessionId, selectedProjectId, sessionProjectId, selectedTitle, newlyCreatedSessionId]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(tabs));
    } catch {
      // A full or blocked localStorage only costs persistence across reloads.
    }
  }, [tabs]);

  const permanentSessionIds = useMemo<ReadonlySet<string>>(
    () => new Set(tabs.filter((tab) => !tab.isPreview).map((tab) => tab.id)),
    [tabs],
  );

  const pinTab = useCallback((tabId: string) => {
    setTabs((current) =>
      current.map((tab) => {
        if (tab.id !== tabId || !tab.isPreview) return tab;
        const { isPreview: _preview, ...rest } = tab;
        return rest;
      }),
    );
  }, []);

  const toggleSessionTab = useCallback((sessionId: string, projectId: string, title: string) => {
    setTabs((current) => {
      const index = current.findIndex((tab) => tab.id === sessionId);
      if (index === -1) return [...current, { id: sessionId, projectId, title }].slice(-MAX_OPEN_TABS);

      const tab = current[index];
      if (tab.isPreview) {
        const { isPreview: _preview, ...kept } = tab;
        return current.map((candidate, position) => (position === index ? kept : candidate));
      }
      // Letting go of the tab on screen keeps it as a preview, so the session does not vanish from under the user.
      if (sessionId === selectedSessionIdRef.current) {
        // It becomes the project's one preview tab, so an earlier preview goes.
        return current
          .map((candidate, position) => (position === index ? { ...candidate, isPreview: true } : candidate))
          .filter((candidate) => candidate.id === sessionId || !candidate.isPreview || candidate.projectId !== tab.projectId);
      }
      return current.filter((_, position) => position !== index);
    });
  }, []);

  const setTabTitle = useCallback((tabId: string, title: string) => {
    setTabs((current) => current.map((tab) => (tab.id === tabId ? { ...tab, title } : tab)));
  }, []);

  const closeTabs = useCallback((tabIds: string[], activeTabId: string | null) => {
    const current = tabsRef.current;
    const closing = new Set(tabIds);
    // An updater, so a tab another update is adding in the same render survives. The ref only serves to pick
    // the tab to show next.
    setTabs((latest) => (latest.some((tab) => closing.has(tab.id)) ? latest.filter((tab) => !closing.has(tab.id)) : latest));
    if (!current.some((tab) => closing.has(tab.id))) return null;
    if (!activeTabId || !closing.has(activeTabId)) return null;

    // Prefer the nearest surviving tab of the same project to the right of the active one, else the nearest to its left.
    const activeIndex = current.findIndex((tab) => tab.id === activeTabId);
    const projectId = current[activeIndex]?.projectId;
    const survives = (tab: OpenSessionTab) => !closing.has(tab.id) && tab.projectId === projectId;
    const right = current.slice(activeIndex + 1).find(survives);
    const left = current.slice(0, activeIndex).reverse().find(survives);
    return (right ?? left)?.id ?? null;
  }, []);

  const closeTab = useCallback(
    (tabId: string, activeTabId: string | null) => closeTabs([tabId], activeTabId),
    [closeTabs],
  );

  const moveTab = useCallback((draggedId: string, targetId: string) => {
    if (draggedId === targetId) return;
    setTabs((current) => {
      const from = current.findIndex((tab) => tab.id === draggedId);
      const to = current.findIndex((tab) => tab.id === targetId);
      if (from === -1 || to === -1) return current;
      const reordered = [...current];
      const [dragged] = reordered.splice(from, 1);
      // The dragged tab takes the target's place: after it when dragged rightwards, before it when dragged
      // leftwards, which the strip's drop indicator shows. So every place, the last one included, is reachable.
      reordered.splice(to, 0, dragged);
      return reordered;
    });
  }, []);

  return { tabs, permanentSessionIds, pinTab, toggleSessionTab, closeTab, closeTabs, moveTab, setTabTitle };
}
