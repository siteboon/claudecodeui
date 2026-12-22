import { useCallback, useEffect, useRef, useState } from 'react';

import type { OpenSessionTab, Project, ProjectSession } from '@/shared/types';
import { getSessionTitle } from '@/shared/utils';

const STORAGE_KEY = 'open-session-tabs';
/** Oldest tabs fall off past this count so a long-lived browser profile cannot grow the strip forever. */
const MAX_OPEN_TABS = 30;

const isOpenSessionTab = (value: unknown): value is OpenSessionTab => {
  if (!value || typeof value !== 'object') return false;
  const tab = value as Record<string, unknown>;
  return typeof tab.id === 'string' && typeof tab.projectId === 'string' && typeof tab.title === 'string';
};

const readStoredTabs = (): OpenSessionTab[] => {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter(isOpenSessionTab).slice(-MAX_OPEN_TABS) : [];
  } catch {
    return [];
  }
};

/** Pure reducer step: adds the session as a tab, or refreshes the stored title of the tab it already has. */
const upsertTab = (tabs: OpenSessionTab[], next: OpenSessionTab): OpenSessionTab[] => {
  const index = tabs.findIndex((tab) => tab.id === next.id);
  if (index === -1) return [...tabs, next].slice(-MAX_OPEN_TABS);

  const current = tabs[index];
  if (current.title === next.title && current.projectId === next.projectId) return tabs;
  return tabs.map((tab, position) => (position === index ? next : tab));
};

type UseOpenSessionTabsArgs = {
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
};

type UseOpenSessionTabsResult = {
  tabs: OpenSessionTab[];
  /** Closes a tab and returns the session id to show instead (null when no tab is left or the closed tab was not the active one). */
  closeTab: (sessionId: string, activeSessionId: string | null) => string | null;
  /** Moves the dragged tab to the position of the target tab. */
  moveTab: (draggedId: string, targetId: string) => void;
};

/** Used by the project-workspace session tab bar to keep the list of open session tabs, persisted per browser. */
export function useOpenSessionTabs({
  selectedProject,
  selectedSession,
}: UseOpenSessionTabsArgs): UseOpenSessionTabsResult {
  // Essential: the strip's contents must survive navigation between sessions and page reloads,
  // which the route alone (one session id) cannot express. Mirrored to localStorage on change.
  const [tabs, setTabs] = useState<OpenSessionTab[]>(readStoredTabs);

  // Lets closeTab compute the successor synchronously; a setState updater runs later and cannot return a value.
  const tabsRef = useRef(tabs);
  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);

  const selectedSessionId = selectedSession?.id ?? null;
  const selectedTitle = selectedSession ? getSessionTitle(selectedSession) : '';
  const selectedProjectId = selectedProject?.projectId ?? null;

  // Opening a session, from the sidebar or a link, adds its tab; a rename updates the stored title.
  useEffect(() => {
    if (!selectedSessionId || !selectedProjectId) return;
    setTabs((current) => upsertTab(current, { id: selectedSessionId, projectId: selectedProjectId, title: selectedTitle }));
  }, [selectedSessionId, selectedProjectId, selectedTitle]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(tabs));
    } catch {
      // A full or blocked localStorage only costs persistence across reloads.
    }
  }, [tabs]);

  const closeTab = useCallback((sessionId: string, activeSessionId: string | null) => {
    const current = tabsRef.current;
    const index = current.findIndex((tab) => tab.id === sessionId);
    if (index === -1) return null;

    const remaining = current.filter((tab) => tab.id !== sessionId);
    setTabs(remaining);
    if (sessionId !== activeSessionId) return null;
    // Prefer the tab that slides into the closed one's place, else the one before it.
    return (remaining[index] ?? remaining[index - 1])?.id ?? null;
  }, []);

  const moveTab = useCallback((draggedId: string, targetId: string) => {
    if (draggedId === targetId) return;
    setTabs((current) => {
      const from = current.findIndex((tab) => tab.id === draggedId);
      const to = current.findIndex((tab) => tab.id === targetId);
      if (from === -1 || to === -1) return current;
      const reordered = [...current];
      const [dragged] = reordered.splice(from, 1);
      reordered.splice(to, 0, dragged);
      return reordered;
    });
  }, []);

  return { tabs, closeTab, moveTab };
}
