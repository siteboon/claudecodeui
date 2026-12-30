import assert from 'node:assert/strict';

import { beforeEach, test, vi } from 'vitest';

import {
  closeSessionTab,
  closeSessionTabsOfProject,
  openSessionTab,
  refreshSessionTab,
  setSessionTabLimit,
} from '@/shared/hooks/useOpenSessionTabs';
import type { OpenSessionTab } from '@/shared/types';

/**
 * The header's open session tabs are a per-browser list in localStorage. These
 * cover what the list must guarantee on its own: it survives a reload, it never
 * grows past the limit by closing the tab used longest ago, and it never closes
 * the tab in use or one whose session is busy.
 */

/**
 * Makes the store read storage again, as a newly loaded page does. It is the event a browser
 * sends when another window of the app changed the storage.
 */
const readStorageAgain = () => { window.dispatchEvent(new StorageEvent('storage')); };

const TABS_KEY = 'workspace-open-session-tabs';
const LIMIT_KEY = 'workspace-session-tab-limit';

const storedTabs = (): OpenSessionTab[] => JSON.parse(localStorage.getItem(TABS_KEY) ?? '[]');
const storedIds = () => storedTabs().map((tab) => tab.id);

const open = (id: string, protectedIds: string[] = []) =>
  openSessionTab({ id, title: `Title ${id}`, provider: 'claude', projectId: 'project-1', projectName: 'repo' }, new Set(protectedIds));

beforeEach(() => {
  localStorage.clear();
  readStorageAgain();
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  return () => {
    vi.useRealTimers();
  };
});

/** Opens a tab one second after the previous one, so "least recently used" is unambiguous. */
const openLater = (id: string, protectedIds: string[] = []) => {
  vi.advanceTimersByTime(1_000);
  open(id, protectedIds);
};

test('an opened tab is stored, and survives a reload of the page', () => {
  open('a');
  openLater('b');

  assert.deepEqual(storedIds(), ['a', 'b']);

  // A reload starts from storage alone.
  readStorageAgain();
  openLater('c');

  assert.deepEqual(storedIds(), ['a', 'b', 'c']);
  assert.equal(storedTabs()[0].title, 'Title a');
});

test('opening a session that already has a tab keeps its place and does not add a second tab', () => {
  open('a');
  openLater('b');
  openLater('a');

  assert.deepEqual(storedIds(), ['a', 'b']);
});

test('past the limit the tab used longest ago is closed', () => {
  setSessionTabLimit(2);
  open('a');
  openLater('b');
  // `a` is used again, so `b` is now the oldest.
  openLater('a');
  openLater('c');

  assert.deepEqual(storedIds(), ['a', 'c']);
});

test('a busy session keeps its tab at the limit, and the next idle tab is closed instead', () => {
  setSessionTabLimit(2);
  open('a');
  openLater('b');
  openLater('c', ['a']);

  assert.deepEqual(storedIds(), ['a', 'c']);
});

test('the list goes over the limit when every other tab is busy', () => {
  setSessionTabLimit(2);
  open('a');
  openLater('b');
  openLater('c', ['a', 'b']);

  assert.deepEqual(storedIds(), ['a', 'b', 'c']);
});

test('lowering the limit closes nothing until a tab is opened', () => {
  open('a');
  openLater('b');
  openLater('c');

  setSessionTabLimit(1);
  assert.deepEqual(storedIds(), ['a', 'b', 'c']);

  openLater('c');
  assert.deepEqual(storedIds(), ['c']);
});

test('a limit outside the offered range is clamped', () => {
  setSessionTabLimit(0);
  assert.equal(localStorage.getItem(LIMIT_KEY), '1');

  setSessionTabLimit(500);
  assert.equal(localStorage.getItem(LIMIT_KEY), '30');
});

test('closing a tab removes only that tab', () => {
  open('a');
  openLater('b');
  closeSessionTab('a');

  assert.deepEqual(storedIds(), ['b']);
});

test('deleting a project closes its tabs and leaves the others', () => {
  open('a');
  vi.advanceTimersByTime(1_000);
  openSessionTab({ id: 'other', title: 'Other', projectId: 'project-2', projectName: 'api' });

  closeSessionTabsOfProject('project-1');

  assert.deepEqual(storedIds(), ['other']);
});

test('refreshing a tab updates its title without counting as a use', () => {
  open('a');
  openLater('b');
  const usedAt = storedTabs()[0].lastActiveAt;

  vi.advanceTimersByTime(1_000);
  refreshSessionTab({ id: 'a', title: 'Renamed', provider: 'claude', projectId: 'project-1', projectName: 'repo' });

  assert.equal(storedTabs()[0].title, 'Renamed');
  assert.equal(storedTabs()[0].lastActiveAt, usedAt);
});

test('refreshing a session that has no tab does not open one', () => {
  refreshSessionTab({ id: 'a', title: 'Renamed' });

  assert.deepEqual(storedIds(), []);
});

test('opening a tab without details keeps the details already stored', () => {
  open('a');
  openLater('b');
  vi.advanceTimersByTime(1_000);
  openSessionTab({ id: 'a', title: '' });

  const [tab] = storedTabs();
  assert.equal(tab.title, 'Title a');
  assert.equal(tab.provider, 'claude');
  assert.equal(tab.projectName, 'repo');
});

test('storage that holds something else than a tab list is ignored', () => {
  localStorage.setItem(TABS_KEY, '{"not":"a list"}');
  localStorage.setItem(LIMIT_KEY, 'many');
  readStorageAgain();

  // An unreadable limit counts as the default of 8, so a ninth tab closes the oldest.
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']) {
    openLater(id);
  }

  assert.deepEqual(storedIds(), ['b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']);
});

test('entries without an id, and repeated ids, are dropped when storage is read', () => {
  localStorage.setItem(TABS_KEY, JSON.stringify([{ id: 'a', title: 'A' }, { title: 'no id' }, null, { id: 'a', title: 'again' }]));
  readStorageAgain();

  openLater('b');

  assert.deepEqual(storedIds(), ['a', 'b']);
});

test('a refresh without details keeps the details already stored', () => {
  open('a');

  // A session opened by its id alone, before its project is known, has no title or project name yet.
  refreshSessionTab({ id: 'a', title: '', projectId: 'project-1' });

  const [tab] = storedTabs();
  assert.equal(tab.title, 'Title a');
  assert.equal(tab.provider, 'claude');
  assert.equal(tab.projectName, 'repo');
});

test('a tab opened in this window does not undo the limit another window set', () => {
  open('a');

  // Another window of the app changes the limit; the browser tells this window.
  localStorage.setItem(LIMIT_KEY, '12');
  window.dispatchEvent(new StorageEvent('storage', { key: LIMIT_KEY, newValue: '12' }));
  openLater('b');

  assert.equal(localStorage.getItem(LIMIT_KEY), '12');
  assert.deepEqual(storedIds(), ['a', 'b']);
});

test('a tab opened in this window is added to the tabs another window stored', () => {
  open('a');

  // Another window closed "a" and opened "x".
  const fromOtherWindow = [{ id: 'x', title: 'Title x', lastActiveAt: 5_000 }];
  localStorage.setItem(TABS_KEY, JSON.stringify(fromOtherWindow));
  window.dispatchEvent(new StorageEvent('storage', { key: TABS_KEY }));
  openLater('b');

  assert.deepEqual(storedIds(), ['x', 'b']);
});

test('a change to another key of the storage does not make the store read again', () => {
  open('a');
  const getItem = vi.spyOn(Storage.prototype, 'getItem');

  window.dispatchEvent(new StorageEvent('storage', { key: 'something-else' }));
  openLater('b');

  assert.equal(getItem.mock.calls.length, 0);
  assert.deepEqual(storedIds(), ['a', 'b']);
});
