import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

// Auto-cleanup only self-registers when vitest globals are enabled, and they are
// not. Without this, a hook rendered in one test stays mounted — with its timers
// and effects live — for the rest of the file.
afterEach(cleanup);

// jsdom ships no `matchMedia`, and components that pick a layout from the
// viewport call it during render. Report the desktop breakpoint, which is the
// layout the sidebar row tests assert on.
if (typeof window.matchMedia !== 'function') {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

// Jsdom has no IndexedDB. The single-document default grants each receipt
// transaction synchronously. Tests can install a factory that queues requests.
if (typeof indexedDB === 'undefined') {
  const database = {
    close: () => {},
    transaction: () => ({
      objectStore: () => ({ get: () => ({ set onsuccess(callback: () => void) { callback(); } }) }),
    }),
  };
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    value: { open: () => ({ result: database, set onsuccess(callback: () => void) { callback(); } }) },
  });
}
