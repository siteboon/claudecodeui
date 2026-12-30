import { useSyncExternalStore } from 'react';

/**
 * The plugins the user pinned to the workspace header, where they stay visible
 * as icons instead of sitting in the Plugins menu.
 *
 * Stored per browser: how much room the header has, and so what is worth
 * pinning, differs between a laptop and a phone.
 */

const STORAGE_KEY = 'workspace-pinned-plugins';
/** More pinned plugins than this would crowd the session tabs out of the header. */
const MAX_PINNED_PLUGINS = 2;

const readStored = (): readonly string[] => {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    return Array.isArray(parsed)
      ? parsed.filter((name): name is string => typeof name === 'string').slice(0, MAX_PINNED_PLUGINS)
      : [];
  } catch {
    return [];
  }
};

// The one copy of the pinned names, read lazily so importing this module never touches storage.
let pinned: readonly string[] | null = null;
let isFollowingStorage = false;
const listeners = new Set<() => void>();

/** Another window of the app shares this storage: when it changes the pins, read them again. */
const followOtherWindows = () => {
  if (isFollowingStorage || typeof window === 'undefined') {
    return;
  }
  isFollowingStorage = true;
  window.addEventListener('storage', (event) => {
    // A null key means the whole storage was cleared.
    if (event.key !== null && event.key !== STORAGE_KEY) {
      return;
    }
    pinned = null;
    listeners.forEach((listener) => listener());
  });
};

const getPinned = (): readonly string[] => {
  if (!pinned) {
    followOtherWindows();
    pinned = readStored();
  }
  return pinned;
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

type PinnedPlugins = {
  /** The pinned plugins that are available now, in the order they were pinned. */
  pinnedNames: readonly string[];
  /** False once the header holds as many pinned plugins as it has room for. */
  canPinMore: boolean;
  /** Pins a plugin, or unpins one that is pinned. Pinning past the maximum does nothing. */
  togglePinned: (pluginName: string) => void;
};

/**
 * The pinned plugins and a toggle; re-renders the caller when the pins change.
 *
 * `availableNames` are the plugins the header can show (installed and enabled).
 * A pin whose plugin is not among them is kept, so disabling a plugin for a
 * while does not lose its pin, but it does not count towards the maximum: the
 * next pin takes its place.
 */
export function usePinnedPlugins(availableNames: readonly string[]): PinnedPlugins {
  const storedNames = useSyncExternalStore(subscribe, getPinned, getPinned);
  const pinnedNames = storedNames.filter((name) => availableNames.includes(name));

  const togglePinned = (pluginName: string) => {
    const current = getPinned();
    let next: readonly string[];
    if (current.includes(pluginName)) {
      next = current.filter((name) => name !== pluginName);
    } else {
      const shown = current.filter((name) => availableNames.includes(name));
      if (shown.length >= MAX_PINNED_PLUGINS) {
        return;
      }
      next = [...shown, pluginName];
    }

    pinned = next;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // The pin still holds for this page.
    }
    listeners.forEach((listener) => listener());
  };

  return { pinnedNames, canPinMore: pinnedNames.length < MAX_PINNED_PLUGINS, togglePinned };
}
