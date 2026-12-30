import { useSyncExternalStore } from 'react';

import {
  SESSION_TAB_LIMIT_DEFAULT,
  SESSION_TAB_LIMIT_MAX,
  SESSION_TAB_LIMIT_MIN,
} from '@/shared/constants';
import type { LLMProvider, OpenSessionTab } from '@/shared/types';

/**
 * The sessions kept open as tabs in the workspace header, and how many may be
 * open at once.
 *
 * It is a module-level store, not React state, because two places that share
 * no parent write to it: the header adds and closes tabs, and the project
 * state closes the tab of a session or project the moment it is deleted.
 * It lives in localStorage on purpose: which sessions someone is juggling
 * belongs to this browser, not to the account, so it is not a user preference.
 */

type OpenSessionTabsState = {
  /** In the order the header draws them: a new tab goes to the end and keeps its place. */
  tabs: readonly OpenSessionTab[];
  limit: number;
};

/** What a caller knows about a session when it opens or refreshes its tab. */
type SessionTabDetails = Omit<OpenSessionTab, 'lastActiveAt'>;

const TABS_STORAGE_KEY = 'workspace-open-session-tabs';
const LIMIT_STORAGE_KEY = 'workspace-session-tab-limit';

const clampLimit = (value: unknown): number => {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed)) {
    return SESSION_TAB_LIMIT_DEFAULT;
  }
  return Math.min(SESSION_TAB_LIMIT_MAX, Math.max(SESSION_TAB_LIMIT_MIN, Math.trunc(parsed)));
};

/** Keeps only the entries a tab can be drawn from; anything else in storage is dropped. */
const parseStoredTabs = (raw: string | null): OpenSessionTab[] => {
  if (!raw) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }

  const seen = new Set<string>();
  const tabs: OpenSessionTab[] = [];
  for (const entry of parsed) {
    const tab = entry as Partial<Record<keyof OpenSessionTab, unknown>> | null;
    if (!tab || typeof tab.id !== 'string' || !tab.id || seen.has(tab.id)) {
      continue;
    }
    seen.add(tab.id);
    tabs.push({
      id: tab.id,
      title: typeof tab.title === 'string' ? tab.title : '',
      ...(typeof tab.provider === 'string' ? { provider: tab.provider as LLMProvider } : {}),
      ...(typeof tab.projectId === 'string' ? { projectId: tab.projectId } : {}),
      ...(typeof tab.projectName === 'string' ? { projectName: tab.projectName } : {}),
      lastActiveAt: typeof tab.lastActiveAt === 'number' && Number.isFinite(tab.lastActiveAt) ? tab.lastActiveAt : 0,
    });
  }
  return tabs;
};

const readStoredState = (): OpenSessionTabsState => {
  try {
    return {
      tabs: parseStoredTabs(localStorage.getItem(TABS_STORAGE_KEY)),
      limit: clampLimit(localStorage.getItem(LIMIT_STORAGE_KEY) ?? SESSION_TAB_LIMIT_DEFAULT),
    };
  } catch {
    // Storage can be unavailable (private mode, blocked cookies): tabs then last for the page only.
    return { tabs: [], limit: SESSION_TAB_LIMIT_DEFAULT };
  }
};

// The one copy of the open tabs. Read lazily so importing this module never touches storage.
let state: OpenSessionTabsState | null = null;
let isFollowingStorage = false;
const listeners = new Set<() => void>();

/**
 * Another window of the app shares this storage. When it changes the tabs or
 * the limit, this window drops its copy and reads storage again, so the next
 * write here starts from what the other window stored and does not undo it.
 */
const followOtherWindows = () => {
  if (isFollowingStorage || typeof window === 'undefined') {
    return;
  }
  isFollowingStorage = true;
  window.addEventListener('storage', (event) => {
    // A null key means the whole storage was cleared.
    if (event.key !== null && event.key !== TABS_STORAGE_KEY && event.key !== LIMIT_STORAGE_KEY) {
      return;
    }
    state = null;
    listeners.forEach((listener) => listener());
  });
};

const getState = (): OpenSessionTabsState => {
  if (!state) {
    followOtherWindows();
    state = readStoredState();
  }
  return state;
};

/** Stores the part that changed. The other key is left alone: another window may have just written it. */
const commit = (next: OpenSessionTabsState) => {
  const previous = getState();
  state = next;
  try {
    if (next.tabs !== previous.tabs) {
      localStorage.setItem(TABS_STORAGE_KEY, JSON.stringify(next.tabs));
    }
    if (next.limit !== previous.limit) {
      localStorage.setItem(LIMIT_STORAGE_KEY, String(next.limit));
    }
  } catch {
    // Nothing to do: the tabs still work for this page.
  }
  listeners.forEach((listener) => listener());
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/**
 * Closes the least recently active tabs until the limit holds. The tab in
 * `keepId` and the tabs in `protectedIds` are never closed, so the list can
 * stay over the limit while every other tab is busy: a tab that is working or
 * waiting to be read must not disappear by itself.
 */
const enforceLimit = (
  tabs: readonly OpenSessionTab[],
  limit: number,
  keepId: string | null,
  protectedIds: ReadonlySet<string>,
): readonly OpenSessionTab[] => {
  if (tabs.length <= limit) {
    return tabs;
  }

  const closable = tabs
    .filter((tab) => tab.id !== keepId && !protectedIds.has(tab.id))
    .sort((first, second) => first.lastActiveAt - second.lastActiveAt);
  const toClose = new Set(closable.slice(0, tabs.length - limit).map((tab) => tab.id));
  return toClose.size ? tabs.filter((tab) => !toClose.has(tab.id)) : tabs;
};

/**
 * A tab with what a caller knows now laid over what is stored. Details the
 * caller could not supply (a session opened by URL before its project resolved
 * has no title and no project name yet) never erase what an earlier call stored.
 */
const mergeDetails = (
  existing: OpenSessionTab | undefined,
  details: SessionTabDetails,
  lastActiveAt: number,
): OpenSessionTab => ({
  id: details.id,
  title: details.title || existing?.title || '',
  provider: details.provider ?? existing?.provider,
  projectId: details.projectId ?? existing?.projectId,
  projectName: details.projectName ?? existing?.projectName,
  lastActiveAt,
});

const sameDetails = (tab: OpenSessionTab, details: SessionTabDetails) =>
  tab.title === details.title
  && tab.provider === details.provider
  && tab.projectId === details.projectId
  && tab.projectName === details.projectName;

/**
 * Opens a tab for a session, or brings an open one up to date, and marks it as
 * the tab in use now. `protectedIds` are the sessions that are working or have
 * unread activity; see enforceLimit.
 */
export function openSessionTab(details: SessionTabDetails, protectedIds: ReadonlySet<string> = new Set()) {
  const current = getState();
  const existing = current.tabs.find((tab) => tab.id === details.id);
  const merged = mergeDetails(existing, details, Date.now());

  const tabs = existing
    ? current.tabs.map((tab) => (tab.id === details.id ? merged : tab))
    : [...current.tabs, merged];

  commit({ ...current, tabs: enforceLimit(tabs, current.limit, details.id, protectedIds) });
}

/** Refreshes what an open tab shows without counting as a use of it. Does nothing for a session with no tab. */
export function refreshSessionTab(details: SessionTabDetails) {
  const current = getState();
  const existing = current.tabs.find((tab) => tab.id === details.id);
  if (!existing) {
    return;
  }
  const merged = mergeDetails(existing, details, existing.lastActiveAt);
  if (sameDetails(existing, merged)) {
    return;
  }

  commit({ ...current, tabs: current.tabs.map((tab) => (tab.id === details.id ? merged : tab)) });
}

/** Closes one tab. The session itself is untouched. */
export function closeSessionTab(sessionId: string) {
  const current = getState();
  if (!current.tabs.some((tab) => tab.id === sessionId)) {
    return;
  }
  commit({ ...current, tabs: current.tabs.filter((tab) => tab.id !== sessionId) });
}

/** Closes every tab of a project, for when the project is deleted. */
export function closeSessionTabsOfProject(projectId: string) {
  const current = getState();
  if (!current.tabs.some((tab) => tab.projectId === projectId)) {
    return;
  }
  commit({ ...current, tabs: current.tabs.filter((tab) => tab.projectId !== projectId) });
}

/**
 * Sets how many tabs may stay open. Tabs over a lowered limit are not closed
 * here: that happens the next time a tab is opened, where the caller knows
 * which sessions are busy and must keep theirs.
 */
export function setSessionTabLimit(limit: number) {
  const current = getState();
  const nextLimit = clampLimit(limit);
  if (nextLimit !== current.limit) {
    commit({ ...current, limit: nextLimit });
  }
}

/** The open tabs and their limit; re-renders the caller when either changes. */
export function useOpenSessionTabs(): OpenSessionTabsState {
  return useSyncExternalStore(subscribe, getState, getState);
}
