import { useCallback, useEffect, useRef, useState } from 'react';

import type { OpenSessionTab, Project, ProjectSession } from '@/shared/types';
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
    (tab.customTitle === undefined || typeof tab.customTitle === 'string')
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

/** Pure reducer step: adds the session as a tab, or refreshes the stored title of the tab it already has. */
const upsertTab = (tabs: OpenSessionTab[], next: OpenSessionTab): OpenSessionTab[] => {
  const index = tabs.findIndex((tab) => tab.id === next.id);
  if (index === -1) return [...tabs, next].slice(-MAX_OPEN_TABS);

  const current = tabs[index];
  if (current.title === next.title && current.projectId === next.projectId) return tabs;
  // Keep the user's own tab name when the session's title or project changes.
  return tabs.map((tab, position) => (position === index ? { ...tab, title: next.title, projectId: next.projectId } : tab));
};

type UseOpenSessionTabsArgs = {
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
};

type UseOpenSessionTabsResult = {
  tabs: OpenSessionTab[];
  /** Closes a tab and returns the session id to show instead (null when no tab is left or the closed tab was not the active one). */
  closeTab: (sessionId: string, activeSessionId: string | null) => string | null;
  /** Closes several tabs at once; like closeTab, it returns the session to show when the active tab was among them. */
  closeTabs: (sessionIds: string[], activeSessionId: string | null) => string | null;
  /** Names a tab; an empty name removes the custom name so the session title shows again. */
  renameTab: (sessionId: string, name: string) => void;
  /** Moves the dragged tab to just before the target tab. */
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

  const closeTabs = useCallback((sessionIds: string[], activeSessionId: string | null) => {
    const current = tabsRef.current;
    const closing = new Set(sessionIds);
    const remaining = current.filter((tab) => !closing.has(tab.id));
    if (remaining.length === current.length) return null;

    setTabs(remaining);
    if (!activeSessionId || !closing.has(activeSessionId)) return null;

    // Prefer the nearest surviving tab to the right of the active one, else the nearest to its left.
    const activeIndex = current.findIndex((tab) => tab.id === activeSessionId);
    const right = current.slice(activeIndex + 1).find((tab) => !closing.has(tab.id));
    const left = current.slice(0, activeIndex).reverse().find((tab) => !closing.has(tab.id));
    return (right ?? left)?.id ?? null;
  }, []);

  const closeTab = useCallback(
    (sessionId: string, activeSessionId: string | null) => closeTabs([sessionId], activeSessionId),
    [closeTabs],
  );

  const renameTab = useCallback((sessionId: string, name: string) => {
    const customTitle = name.trim();
    setTabs((current) =>
      current.map((tab) => {
        if (tab.id !== sessionId) return tab;
        const { customTitle: _previous, ...rest } = tab;
        return customTitle ? { ...rest, customTitle } : rest;
      }),
    );
  }, []);

  const moveTab = useCallback((draggedId: string, targetId: string) => {
    if (draggedId === targetId) return;
    setTabs((current) => {
      const from = current.findIndex((tab) => tab.id === draggedId);
      const to = current.findIndex((tab) => tab.id === targetId);
      if (from === -1 || to === -1) return current;
      const reordered = [...current];
      const [dragged] = reordered.splice(from, 1);
      // After removal, a target to the right of the source has shifted left by one; the drop indicator marks the slot before the target.
      reordered.splice(from < to ? to - 1 : to, 0, dragged);
      return reordered;
    });
  }, []);

  return { tabs, closeTab, closeTabs, renameTab, moveTab };
}
