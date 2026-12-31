import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-use-resume-'));
const originalProfileRoot = process.env.CLOUDCLI_BROWSER_USE_PROFILE_ROOT;
process.env.CLOUDCLI_BROWSER_USE_PROFILE_ROOT = path.join(testRoot, 'profiles');

const {
  createTemporaryProfile,
  prepareProfile,
  removeAbandonedSessionData,
  removeSessionData,
  saveTabs,
} = await import('@/modules/browser-use/browser-use.resume.js');

const sessionDataRoot = path.join(testRoot, 'sessions');
const sharedProfile = path.join(testRoot, 'profiles', 'shared');
const tabFile = path.join(sharedProfile, 'sessionstore.jsonlz4');

/** The start page the browser will use: the last line about a setting wins. */
function readStartPage(profilePath: string): string | undefined {
  const prefs = fs.readFileSync(path.join(profilePath, 'prefs.js'), 'utf8');
  return [...prefs.matchAll(/user_pref\("browser\.startup\.page", (\d)\);/g)].at(-1)?.[1];
}

test.after(() => {
  if (originalProfileRoot === undefined) {
    delete process.env.CLOUDCLI_BROWSER_USE_PROFILE_ROOT;
  } else {
    process.env.CLOUDCLI_BROWSER_USE_PROFILE_ROOT = originalProfileRoot;
  }
  fs.rmSync(testRoot, { recursive: true, force: true });
});

test('each session gets its own tabs back from a profile it shares', () => {
  prepareProfile('first', sharedProfile, false);
  fs.writeFileSync(tabFile, 'tabs of first');
  saveTabs('first', sharedProfile);

  prepareProfile('second', sharedProfile, false);
  assert.equal(fs.existsSync(tabFile), false);
  assert.equal(readStartPage(sharedProfile), '0');
  fs.writeFileSync(tabFile, 'tabs of second');
  saveTabs('second', sharedProfile);

  prepareProfile('first', sharedProfile, true);
  assert.equal(fs.readFileSync(tabFile, 'utf8'), 'tabs of first');
  assert.equal(readStartPage(sharedProfile), '3');
});

test('a resume without saved tabs starts empty, because the browser hangs otherwise', () => {
  prepareProfile('never-saved', sharedProfile, true);
  assert.equal(fs.existsSync(tabFile), false);
  assert.equal(readStartPage(sharedProfile), '0');
});

test('after a crash the running tab list is kept', () => {
  prepareProfile('crashed', sharedProfile, false);
  fs.mkdirSync(path.join(sharedProfile, 'sessionstore-backups'));
  fs.writeFileSync(path.join(sharedProfile, 'sessionstore-backups', 'recovery.jsonlz4'), 'tabs before the crash');
  saveTabs('crashed', sharedProfile);
  prepareProfile('crashed', sharedProfile, true);
  assert.equal(fs.readFileSync(tabFile, 'utf8'), 'tabs before the crash');
});

test('a temporary profile is private, loses only its caches, and goes away with the session', () => {
  const profilePath = createTemporaryProfile('temporary');
  prepareProfile('temporary', profilePath, false);
  if (process.platform !== 'win32') {
    // Windows has no permission bits to look at.
    assert.equal(fs.statSync(path.dirname(profilePath)).mode & 0o077, 0);
  }
  fs.mkdirSync(path.join(profilePath, 'cache2'));
  fs.writeFileSync(path.join(profilePath, 'cookies.sqlite'), 'cookies');
  saveTabs('temporary', profilePath);
  assert.equal(fs.existsSync(path.join(profilePath, 'cache2')), false);
  assert.equal(fs.existsSync(path.join(profilePath, 'cookies.sqlite')), true);
  removeSessionData('temporary');
  assert.equal(fs.existsSync(path.dirname(profilePath)), false);
});

test('only session files of a CloudCLI that no longer runs are removed', () => {
  const running = path.join(sessionDataRoot, `${process.ppid}-running`);
  // Above the highest process id Linux gives out.
  const abandoned = path.join(sessionDataRoot, '99999999-abandoned');
  // Left by an earlier start that had the same process id, as is usual in a container.
  const sameId = path.join(sessionDataRoot, `${process.pid}-abandoned`);
  [running, abandoned, sameId].forEach((folder) => fs.mkdirSync(folder, { recursive: true }));
  removeAbandonedSessionData();
  assert.deepEqual([running, abandoned, sameId].map((folder) => fs.existsSync(folder)), [true, false, false]);
});
