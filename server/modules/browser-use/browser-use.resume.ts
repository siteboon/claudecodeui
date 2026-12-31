import fs from 'node:fs';
import path from 'node:path';

import { PROFILE_ROOT } from './browser-use.settings.js';

// Each ended session keeps its files here until it is deleted. The folder name starts with the
// process id, so a later start of CloudCLI can tell which folders nobody can resume any more.
const SESSION_DATA_ROOT = path.join(path.dirname(PROFILE_ROOT), 'sessions');
const TAB_FILE = 'sessionstore.jsonlz4';
/** Firefox keeps its newest tab list here while it runs, and after a crash. */
const CRASH_TAB_FILE = path.join('sessionstore-backups', 'recovery.jsonlz4');
/** Folders of a profile that the browser builds again by itself. */
const REBUILT_PROFILE_FOLDERS = ['cache2', 'startupCache', 'shader-cache', 'safebrowsing'];

/** Makes the browser keep and restore its tabs with form text, scroll position and session cookies. */
const TAB_SETTINGS = {
  'browser.startup.homepage': 'about:blank',
  'browser.sessionstore.interval': 5_000,
  'browser.sessionstore.privacy_level': 0,
  'browser.sessionstore.restore_on_demand': false,
};
const START_PAGE_SETTING = 'browser.startup.page';
const START_EMPTY = 0;
const START_WITH_SAVED_TABS = 3;

/**
 * For Playwright's `firefoxUserPrefs`. Those only arrive once the browser runs, so they count
 * from the next start: this one takes back what `prepareProfile` asked for. A profile left on
 * "start with saved tabs" makes a start without saved tabs hang.
 */
export const SETTINGS_AFTER_START = { [START_PAGE_SETTING]: START_EMPTY };

function getSessionDataPath(sessionId: string): string {
  return path.join(SESSION_DATA_ROOT, `${process.pid}-${sessionId}`);
}

function createSessionDataPath(sessionId: string): string {
  const dataPath = getSessionDataPath(sessionId);
  fs.mkdirSync(dataPath, { recursive: true, mode: 0o700 });
  return dataPath;
}

/**
 * The profile of a co-browse session that has no named profile. It goes away with the session.
 * Used by browser-use.service.ts, like everything exported here.
 */
export function createTemporaryProfile(sessionId: string): string {
  return path.join(createSessionDataPath(sessionId), 'profile');
}

/**
 * Gets a profile ready for the next start of the browser: with the tabs of an ended session, or
 * empty for a new one. Sessions can share a named profile, so without this a new session could
 * open the tabs of another.
 */
export function prepareProfile(sessionId: string, profilePath: string, resume: boolean): void {
  fs.mkdirSync(profilePath, { recursive: true, mode: 0o700 });
  fs.rmSync(path.join(profilePath, TAB_FILE), { force: true });
  fs.rmSync(path.join(profilePath, path.dirname(CRASH_TAB_FILE)), { recursive: true, force: true });

  const savedTabs = path.join(getSessionDataPath(sessionId), TAB_FILE);
  const hasSavedTabs = resume && fs.existsSync(savedTabs);
  if (hasSavedTabs) {
    fs.copyFileSync(savedTabs, path.join(profilePath, TAB_FILE));
  }

  // The browser reads this file when it starts, and the last line about a setting wins.
  const settings = { ...TAB_SETTINGS, [START_PAGE_SETTING]: hasSavedTabs ? START_WITH_SAVED_TABS : START_EMPTY };
  const lines = Object.entries(settings)
    .map(([name, value]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});\n`);
  fs.appendFileSync(path.join(profilePath, 'prefs.js'), `\n${lines.join('')}`);
}

/** Keeps the tabs of a session whose browser has just closed. */
export function saveTabs(sessionId: string, profilePath: string): void {
  const source = [TAB_FILE, CRASH_TAB_FILE]
    .map((file) => path.join(profilePath, file))
    .find((file) => fs.existsSync(file));
  if (source) {
    fs.copyFileSync(source, path.join(createSessionDataPath(sessionId), TAB_FILE));
  }
  if (profilePath.startsWith(getSessionDataPath(sessionId))) {
    for (const folder of REBUILT_PROFILE_FOLDERS) {
      fs.rmSync(path.join(profilePath, folder), { recursive: true, force: true });
    }
  }
}

/** Removes what an ended session kept, once the session itself is gone from the list. */
export function removeSessionData(sessionId: string): void {
  fs.rmSync(getSessionDataPath(sessionId), { recursive: true, force: true });
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Sessions live in memory, so the files of a CloudCLI that no longer runs are of no use. Call it
 * before the first session starts: files under this process id are then left by an earlier
 * CloudCLI too, because a container often gives every start the same id.
 */
export function removeAbandonedSessionData(): void {
  if (!fs.existsSync(SESSION_DATA_ROOT)) {
    return;
  }
  for (const folder of fs.readdirSync(SESSION_DATA_ROOT)) {
    const pid = Number.parseInt(folder, 10);
    if (Number.isInteger(pid) && (pid === process.pid || !isProcessRunning(pid))) {
      fs.rmSync(path.join(SESSION_DATA_ROOT, folder), { recursive: true, force: true });
    }
  }
}
