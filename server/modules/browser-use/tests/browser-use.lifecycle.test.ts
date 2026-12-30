import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-use-lifecycle-'));
const originalEnvironment = {
  DATABASE_PATH: process.env.DATABASE_PATH,
  CLOUDCLI_BROWSER_USE_PROFILE_ROOT: process.env.CLOUDCLI_BROWSER_USE_PROFILE_ROOT,
  CLOUDCLI_BROWSER_USE_CAMOUCAT_EXECUTABLE: process.env.CLOUDCLI_BROWSER_USE_CAMOUCAT_EXECUTABLE,
  PATH: process.env.PATH,
};
const originalPlatform = process.platform;
process.env.DATABASE_PATH = path.join(testRoot, 'auth.db');
process.env.CLOUDCLI_BROWSER_USE_PROFILE_ROOT = path.join(testRoot, 'profiles');

type LaunchOptions = { storageState?: unknown };

/** Stands in for a page of Playwright, as far as a session's start and end use one. */
class FakePage {
  address = 'about:blank';
  url = () => this.address;
  title = async () => `Title of ${this.address}`;
  screenshot = async () => Buffer.from('screenshot');
  viewportSize: () => { width: number; height: number } | null = () => ({ width: 1440, height: 900 });
  evaluate = async () => ({ width: 1280, height: 725 });
  isClosed = () => false;
  waitForLoadState = async () => undefined;
  goto = async (address: string) => { this.address = address; };
}

class FakeContext extends EventEmitter {
  openPages: FakePage[] = [];
  addedCookies: unknown[] = [];
  isOpen = true;

  constructor(readonly options: LaunchOptions) {
    super();
  }

  pages = () => this.openPages;
  newPage = async () => {
    const page = new FakePage();
    this.openPages.push(page);
    return page;
  };
  storageState = async () => ({ cookies: [{ name: 'signed-in' }], origins: [] });
  addCookies = async (cookies: unknown[]) => { this.addedCookies.push(...cookies); };
  close = async () => {
    this.isOpen = false;
    this.emit('close');
  };
}

const contexts: FakeContext[] = [];
/** What the next browser opens by itself, as a browser does with the tabs of a profile. */
let reopenedAddresses: string[] = [];
const openContext = async (options: LaunchOptions) => {
  const context = new FakeContext(options);
  for (const address of reopenedAddresses.splice(0)) {
    await (await context.newPage()).goto(address);
  }
  contexts.push(context);
  return context;
};

// The service loads Playwright with `require`, whichever version is installed, so this answers instead.
const fakePlaywrightPath = path.join(testRoot, 'playwright.cjs');
fs.writeFileSync(fakePlaywrightPath, 'module.exports = globalThis.fakePlaywright;');
process.env.CLOUDCLI_BROWSER_USE_CAMOUCAT_EXECUTABLE = fakePlaywrightPath;
const fakeBrowserType = {
  executablePath: () => fakePlaywrightPath,
  launch: async () => ({ newContext: openContext, close: async () => undefined }),
  launchPersistentContext: async (_profilePath: string, options: LaunchOptions) => openContext(options),
};
const fakePlaywright = { chromium: fakeBrowserType, firefox: fakeBrowserType };
Object.assign(globalThis, { fakePlaywright });
const fakePlaywrightManifestPath = path.join(testRoot, 'playwright.json');
fs.writeFileSync(fakePlaywrightManifestPath, JSON.stringify({ version: '1.61.1' }));
const playwrightFiles = new Map([
  ['playwright', { url: pathToFileURL(fakePlaywrightPath).href, format: 'commonjs', shortCircuit: true }],
  ['playwright/package.json', { url: pathToFileURL(fakePlaywrightManifestPath).href, format: 'json', shortCircuit: true }],
]);
const playwrightHook = registerHooks({
  resolve: (specifier, context, nextResolve) => playwrightFiles.get(specifier) ?? nextResolve(specifier, context),
});

const { closeConnection, initializeDatabase } = await import('@/modules/database/index.js');
const { writeSettings } = await import('@/modules/browser-use/browser-use.settings.js');
const { browserUseService } = await import('@/modules/browser-use/browser-use.service.js');

test.before(() => initializeDatabase());

test.beforeEach(() => {
  writeSettings({
    enabled: true,
    persistSessions: false,
    defaultProfileName: 'default',
    browserBackend: 'playwright',
    keepOpenMinutes: 30,
  });
});

test.afterEach(async () => {
  Object.defineProperty(process, 'platform', { value: originalPlatform });
  for (const session of await browserUseService.listSessions()) {
    await browserUseService.deleteSession(session.id);
  }
  contexts.length = 0;
});

test.after(() => {
  playwrightHook.deregister();
  closeConnection();
  for (const [name, value] of Object.entries(originalEnvironment)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  fs.rmSync(testRoot, { recursive: true, force: true });
});

test('a fourth session is refused, also when the sessions start at the same time', async () => {
  const results = await Promise.allSettled(Array.from({ length: 4 }, () => browserUseService.createAgentSession()));

  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 3);
  const refused = results.find((result) => result.status === 'rejected');
  assert.equal(refused?.reason.code, 'BROWSER_USE_SESSION_LIMIT_REACHED');
});

test('a saved profile is open in one session at a time', async () => {
  const first = await browserUseService.createAgentSession({ profileName: 'work' });
  await assert.rejects(
    browserUseService.createAgentSession({ profileName: 'work' }),
    { code: 'BROWSER_USE_PROFILE_IN_USE' },
  );

  await browserUseService.agentStopSession(first.id);
  const second = await browserUseService.createAgentSession({ profileName: 'work' });
  assert.equal(second.status, 'ready');
});

test('a profile stays in use until its browser has closed, also when the session is stopped twice', async () => {
  const { id } = await browserUseService.createAgentSession({ profileName: 'work' });
  let finishClosing = () => {};
  contexts[0].close = () => new Promise<void>((resolve) => { finishClosing = resolve; });

  const stops = Promise.all([browserUseService.agentStopSession(id), browserUseService.agentStopSession(id)]);
  // Lets both stops run up to the browser that is still closing.
  await delay(20);
  await assert.rejects(
    browserUseService.createAgentSession({ profileName: 'work' }),
    { code: 'BROWSER_USE_PROFILE_IN_USE' },
  );

  finishClosing();
  await stops;
  assert.equal((await browserUseService.createAgentSession({ profileName: 'work' })).status, 'ready');
});

test('an agent resumes a closed session with its tabs and sign-ins', async () => {
  const { id } = await browserUseService.createAgentSession();
  await browserUseService.agentNavigate(id, 'https://example.com/one');
  await browserUseService.agentTabs(id, { action: 'new', url: 'https://example.com/two' });
  await browserUseService.agentStopSession(id);
  await assert.rejects(browserUseService.agentSnapshot(id), /browser_resume_session/);

  const resumed = await browserUseService.resumeSession(id);

  assert.equal(resumed.id, id);
  assert.equal(resumed.status, 'ready');
  assert.equal(resumed.url, 'https://example.com/two');
  const context = contexts.at(-1);
  assert.deepEqual(context?.pages().map((page) => page.url()), ['https://example.com/one', 'https://example.com/two']);
  assert.deepEqual(context?.options.storageState, { cookies: [{ name: 'signed-in' }], origins: [] });
});

test('the tab the agent was on stays the active one when tabs have the same address', async () => {
  const { id } = await browserUseService.createAgentSession();
  await browserUseService.agentNavigate(id, 'https://example.com/form');
  await browserUseService.agentTabs(id, { action: 'new', url: 'https://example.com/form' });
  await browserUseService.agentTabs(id, { action: 'new', url: 'https://example.com/other' });
  await browserUseService.agentTabs(id, { action: 'select', index: 1 });
  await browserUseService.agentStopSession(id);
  await browserUseService.resumeSession(id);

  const { tabs } = await browserUseService.agentTabs(id, { action: 'list' });
  assert.deepEqual(tabs.map((tab: { url: string; active: boolean }) => [tab.url, tab.active]), [
    ['https://example.com/form', false],
    ['https://example.com/form', true],
    ['https://example.com/other', false],
  ]);
});

test('a tab that the browser did not reopen is opened again, also when another has its address', async () => {
  const { id } = await browserUseService.createAgentSession({ profileName: 'work' });
  await browserUseService.agentNavigate(id, 'https://example.com/form');
  await browserUseService.agentTabs(id, { action: 'new', url: 'https://example.com/form' });
  await browserUseService.agentTabs(id, { action: 'new', url: 'https://example.com/other' });
  await browserUseService.agentStopSession(id);
  reopenedAddresses = ['https://example.com/form', 'https://example.com/other'];
  await browserUseService.resumeSession(id);

  assert.deepEqual(contexts.at(-1)?.pages().map((page) => page.url()).sort(), [
    'https://example.com/form', 'https://example.com/form', 'https://example.com/other',
  ]);
});

test('a browser that is still starting when all sessions are stopped does not stay open', async (t) => {
  const { launch } = fakePlaywright.chromium;
  t.mock.method(fakePlaywright.chromium, 'launch', async () => {
    await browserUseService.stopAllSessions();
    return launch();
  }, { times: 1 });

  await assert.rejects(browserUseService.createAgentSession(), /closed while this one was starting/);

  assert.deepEqual(contexts.map((context) => context.isOpen), [false]);
  assert.deepEqual(await browserUseService.listSessions(), []);
});

test('clicks on the picture of a co-browse page use the size the page really has', async () => {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  writeSettings({ ...await browserUseService.getSettings(), browserBackend: 'co-browse' });
  const { id } = await browserUseService.createAgentSession();
  contexts[0].pages()[0].viewportSize = () => null;
  const { viewport } = await browserUseService.agentNavigate(id, 'https://example.com');
  assert.deepEqual(viewport, { width: 1280, height: 725 });
});

test('a session on a saved profile gets its session cookies back, which the profile does not keep', async () => {
  const { id } = await browserUseService.createAgentSession({ profileName: 'work' });
  await browserUseService.agentStopSession(id);
  await browserUseService.resumeSession(id);

  assert.deepEqual(contexts.at(-1)?.addedCookies, [{ name: 'signed-in' }]);
});

test('only the user can resume a session that the user ended', async () => {
  const { id } = await browserUseService.createAgentSession();
  await browserUseService.stopSession(id, { byUser: true });

  await assert.rejects(browserUseService.resumeSession(id), /The user ended this browser session/);
  const resumed = await browserUseService.resumeSession(id, { byUser: true });
  assert.equal(resumed.status, 'ready');
  assert.equal(resumed.endedByUser, false);
});

test('a session whose browser crashed counts as ended and can be resumed', async () => {
  const { id } = await browserUseService.createAgentSession({ profileName: 'work' });
  contexts[0].emit('close');

  const [session] = await browserUseService.listSessions();
  assert.equal(session.status, 'stopped');
  assert.match(session.message ?? '', /closed unexpectedly/);
  assert.equal((await browserUseService.resumeSession(id)).status, 'ready');
});

test('a session whose browser crashed goes on at its last address, also when the tabs are gone', async () => {
  const { id } = await browserUseService.createAgentSession();
  await browserUseService.agentNavigate(id, 'https://example.com/form');
  contexts[0].openPages = [];
  contexts[0].emit('close');

  assert.equal((await browserUseService.resumeSession(id)).url, 'https://example.com/form');
});

test('a new browser that does not start leaves no files behind', async (t) => {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  writeSettings({ ...await browserUseService.getSettings(), browserBackend: 'co-browse' });
  const { id } = await browserUseService.createAgentSession();
  await browserUseService.agentStopSession(id);
  const keptFolders = fs.readdirSync(path.join(testRoot, 'sessions'));
  t.mock.method(fakePlaywright.firefox, 'launchPersistentContext', async () => {
    throw new Error('no display');
  });

  await assert.rejects(browserUseService.createAgentSession(), /no display/);
  // The files of an ended session stay, so the user can try to resume it again.
  await assert.rejects(browserUseService.resumeSession(id), /no display/);

  assert.equal(keptFolders.length, 1);
  assert.deepEqual(fs.readdirSync(path.join(testRoot, 'sessions')), keptFolders);
});

test('a session stays open for as long as the agent asked, within the allowed range', async () => {
  await assert.rejects(browserUseService.createAgentSession({ keepOpenMinutes: 2 }), /between 5 and 1440/);

  const { id, keepOpenMinutes } = await browserUseService.createAgentSession({ keepOpenMinutes: 60 });
  assert.equal(keepOpenMinutes, 60);
  assert.equal((await browserUseService.createAgentSession()).keepOpenMinutes, 30);
  // On a session that is still open, resuming only changes this.
  assert.equal((await browserUseService.resumeSession(id, { keepOpenMinutes: 90 })).keepOpenMinutes, 90);
  assert.equal(contexts.length, 2);
});

test('sessions close when nobody used them for their time', async (t) => {
  const short = await browserUseService.createAgentSession();
  const long = await browserUseService.createAgentSession({ keepOpenMinutes: 60 });

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 31 * 60_000 });
  const sessions = await browserUseService.listSessions();

  const findStatus = (id: string) => sessions.find((session) => session.id === id)?.status;
  assert.equal(findStatus(short.id), 'stopped');
  assert.equal(findStatus(long.id), 'ready');
  assert.deepEqual(contexts.map((context) => context.isOpen), [false, true]);
});

test('a co-browse window on the host desktop does not close by itself', async (t) => {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  writeSettings({ ...await browserUseService.getSettings(), browserBackend: 'co-browse' });
  const { id, keepOpenMinutes, viewerAvailable } = await browserUseService.createAgentSession();
  assert.equal(keepOpenMinutes, null);
  assert.equal(viewerAvailable, false);

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 24 * 60 * 60_000 });
  const [session] = await browserUseService.listSessions();
  assert.equal(session.id, id);
  assert.equal(session.status, 'ready');
});

test('an engine that is installed but does not start stays unavailable until it does', { skip: process.platform === 'win32' }, async (t) => {
  // A shell script stands in for npm, so the install only does its check at the end.
  const fakeBin = path.join(testRoot, 'bin');
  fs.mkdirSync(fakeBin);
  fs.writeFileSync(path.join(fakeBin, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  process.env.PATH = fakeBin;
  t.after(() => { process.env.PATH = originalEnvironment.PATH; });
  t.mock.method(fakePlaywright.chromium, 'launch', async () => {
    throw new Error('missing libnss3.so');
  }, { times: 1 });

  const failed = await browserUseService.installRuntime();
  assert.equal(failed.success, false);
  assert.equal(failed.status.available, false);
  assert.match(failed.status.message, /missing libnss3\.so/);

  const repaired = await browserUseService.installRuntime();
  assert.equal(repaired.success, true);
  assert.equal(repaired.status.available, true);
});

test('the ten sessions that ended last stay in the list', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const ids: string[] = [];
  for (let count = 0; count < 12; count += 1) {
    t.mock.timers.tick(1_000);
    const { id } = await browserUseService.createAgentSession();
    await browserUseService.agentStopSession(id);
    ids.push(id);
  }

  const listed = (await browserUseService.listSessions()).map((session) => session.id);
  assert.deepEqual([...listed].sort(), ids.slice(2).sort());
});

test('sessions that never started do not push an ended session out of the list', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { id } = await browserUseService.createAgentSession();
  await browserUseService.agentStopSession(id);
  writeSettings({ ...await browserUseService.getSettings(), browserBackend: 'co-browse' });
  // On Linux co-browse needs the programs of the live view, and none are found here.
  Object.defineProperty(process, 'platform', { value: 'linux' });
  process.env.PATH = path.join(testRoot, 'missing');
  t.after(() => { process.env.PATH = originalEnvironment.PATH; });
  for (let count = 0; count < 12; count += 1) {
    t.mock.timers.tick(1_000);
    assert.equal((await browserUseService.createAgentSession()).status, 'unavailable');
  }

  const listed = await browserUseService.listSessions();
  assert.equal(listed.filter((session) => session.status === 'unavailable').length, 10);
  assert.deepEqual(listed.filter((session) => session.status === 'stopped').map((session) => session.id), [id]);
});
