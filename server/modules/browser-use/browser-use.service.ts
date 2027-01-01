import type { ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { WebSocket } from 'ws';
import spawn from 'cross-spawn';

import { providerMcpService } from '@/modules/providers/index.js';
import type {
  BrowserUseBackend,
  BrowserUseResumeState,
  BrowserUseSettings,
  BrowserUseViewer,
} from '@/shared/types.js';
import { AppError, getModuleDirectory, IS_PLATFORM } from '@/shared/utils.js';

import { getBrowserUseRuntime } from './browser-use-runtime.js';
import {
  describePlaywrightMismatch,
  forgetCoBrowseBrowserLookup,
  getAdminCommandPrefix,
  getCoBrowseBrowserExecutable,
  getPlaywrightPackageToInstall,
  installCoBrowseRuntime,
  isNoVncInstalled,
  isPlaywrightTooNewForCoBrowse,
  listMissingViewerParts,
} from './browser-use.cobrowse-runtime.js';
import {
  createTemporaryProfile,
  prepareProfile,
  removeAbandonedSessionData,
  removeSessionData,
  saveTabs,
  SETTINGS_AFTER_START,
} from './browser-use.resume.js';
import {
  getOrCreateMcpToken,
  getProfilePath,
  isCoBrowseSelected,
  isValidKeepOpenMinutes,
  MAX_KEEP_OPEN_MINUTES,
  MIN_KEEP_OPEN_MINUTES,
  normalizeBrowserBackend,
  readSettings,
  resolveSessionProfileName,
  writeSettings,
} from './browser-use.settings.js';
import { createViewerAccess } from './browser-use.viewer-access.js';
import {
  getViewerOpenUrl,
  handleViewerWebSocket,
  VIEWER_TICKET_TTL_MS,
  VIEWER_TOKEN_TTL_MS,
} from './browser-use.viewer.js';
import {
  isVisibleRuntimeRunning,
  isVncViewerSupported,
  startVisibleRuntime,
  stopVisibleRuntime,
} from './browser-use.visible-runtime.js';

const require = createRequire(import.meta.url);
const __dirname = getModuleDirectory(import.meta.url);
const MAX_SESSIONS_PER_OWNER = Number.parseInt(process.env.CLOUDCLI_BROWSER_USE_MAX_SESSIONS_PER_OWNER || '3', 10);
/**
 * Ended sessions stay in the list, and can be resumed, until this many newer ones have ended.
 * As many sessions that never started are kept.
 */
const MAX_ENDED_SESSIONS = 10;
const EXPIRY_CHECK_INTERVAL_MS = 30_000;
/** How long ending a session may wait for a page that does not answer. */
const END_CAPTURE_TIMEOUT_MS = 5_000;

type BrowserUseSession = {
  id: string;
  ownerId: string;
  createdBy: 'agent';
  runtime: ReturnType<typeof getBrowserUseRuntime>;
  status: 'ready' | 'stopped' | 'unavailable';
  url: string | null;
  title: string | null;
  screenshotDataUrl: string | null;
  createdAt: string;
  updatedAt: string;
  lastAction: string | null;
  message: string | null;
  backend: BrowserUseBackend;
  profileName: string | null;
  viewport: {
    width: number;
    height: number;
  } | null;
  cursor: {
    x: number;
    y: number;
    actor: 'agent';
  } | null;
  /** How long this session stays open without activity. Null follows the user's setting. */
  keepOpenMinutes: number | null;
  /** The user ended it in the panel. An agent cannot resume it then. */
  endedByUser: boolean;
};

type PublicBrowserUseSession = Omit<BrowserUseSession, 'ownerId' | 'keepOpenMinutes'> & {
  /** Null for a session that never closes by itself. */
  keepOpenMinutes: number | null;
  /** True while the session has a live view that Take control can open. */
  viewerAvailable: boolean;
};

type RuntimeHandle = {
  browser?: any;
  context?: any;
  page?: any;
  processes?: ChildProcess[];
  /** The profile folder in use, when the session has one. */
  profilePath?: string;
  viewer?: BrowserUseViewer;
};

type RuntimeReadiness = {
  playwright: any | null;
  playwrightInstalled: boolean;
  chromiumInstalled: boolean;
  chromiumExecutablePath: string | null;
  installInProgress: boolean;
  installMessage: string | null;
};

type RuntimeProbe = Omit<RuntimeReadiness, 'installInProgress' | 'installMessage'>;

const sessions = new Map<string, BrowserUseSession>();
const handles = new Map<string, RuntimeHandle>();
const resumeStates = new Map<string, BrowserUseResumeState>();
// Sessions whose browser is starting. They count towards the limit before they are ready.
const openingSessions = new Set<string>();
// Goes up each time all sessions are stopped, so a browser that was starting then is closed too.
let stopAllCount = 0;
// Profile folders in use, by session, until their browser has fully closed.
const openProfiles = new Map<string, string>();
let expiryTimer: NodeJS.Timeout | null = null;
const viewerAccess = createViewerAccess({
  ticketTtlMs: VIEWER_TICKET_TTL_MS,
  grantTtlMs: VIEWER_TOKEN_TTL_MS,
});

const sessionLocks = new Map<string, Promise<unknown>>();

/**
 * Runs page actions for one session one at a time. Agent and panel actions share the same
 * page, so without this a Tab from the agent could move focus while the user's text is
 * being typed, and an older screenshot could overwrite a newer one.
 */
function withSessionLock<T>(sessionId: string, action: () => Promise<T>): Promise<T> {
  const previous = sessionLocks.get(sessionId) ?? Promise.resolve();
  const run = previous.then(action, action);
  const tail = run.catch(() => undefined);
  sessionLocks.set(sessionId, tail);
  void tail.then(() => {
    if (sessionLocks.get(sessionId) === tail) sessionLocks.delete(sessionId);
  });
  return run;
}
let installPromise: Promise<{ success: boolean; message: string }> | null = null;
let lastInstallMessage: string | null = null;
// What stopped the last install, until the next one starts. It names the exact next step
// (for example the one command an administrator has to run), so the status shows it first.
let lastInstallFailure: string | null = null;
// Engines that are installed but did not start when the install checked them, with the reason.
// They stay unavailable until a later check starts them.
const engineStartFailures = new Map<BrowserUseBackend, string>();
let runtimeProbeCache: { value: RuntimeProbe; updatedAt: number } | null = null;

const AGENT_OWNER_ID = 'agent';
const MCP_SERVER_NAME = 'cloudcli-browser';
const LEGACY_MCP_SERVER_NAMES = ['cloudcli-browser-use'];
const RUNTIME_READINESS_CACHE_TTL_MS = 30_000;
const VISIBLE_BROWSER_ENABLED = process.env.CLOUDCLI_BROWSER_USE_VISIBLE !== 'false';

function getPlaywrightVersion(): string | null {
  try {
    return require('playwright/package.json').version;
  } catch {
    return null;
  }
}

function getSetupMessage(settings: BrowserUseSettings, readiness: RuntimeReadiness): string {
  if (!settings.enabled) {
    return 'Browser is disabled in settings.';
  }

  // While an install runs, say which step it is on (one of them is a 1.3 GB download).
  if (readiness.installInProgress && readiness.installMessage) {
    return readiness.installMessage;
  }

  if (!readiness.playwrightInstalled) {
    return 'Install Playwright and Chromium to use browser sessions.';
  }

  const startFailure = engineStartFailures.get(settings.browserBackend);
  if (startFailure) {
    return startFailure;
  }

  if (isCoBrowseSelected(settings)) {
    if (!VISIBLE_BROWSER_ENABLED) {
      return 'Co-browse is selected, but visible browser sessions are disabled.';
    }
    if (lastInstallFailure && !readiness.installInProgress) {
      return lastInstallFailure;
    }
    const playwrightVersion = getPlaywrightVersion();
    if (playwrightVersion && isPlaywrightTooNewForCoBrowse(playwrightVersion)) {
      return describePlaywrightMismatch(playwrightVersion);
    }
    // A hosted environment gets these parts from its image, not from the button.
    const nextStep = IS_PLATFORM ? '' : ' Press Install Runtime to install it.';
    if (!getCoBrowseBrowserExecutable()) {
      return `Co-browse is selected, but its browser (Camoucat) is not installed.${nextStep}`;
    }
    const missingViewerParts = listMissingViewerParts();
    if (missingViewerParts.length > 0) {
      return `Co-browse is selected, but ${missingViewerParts.join(', ')} ${missingViewerParts.length === 1 ? 'is' : 'are'} missing.${nextStep}`;
    }
    return readiness.installMessage || 'The co-browse runtime is not ready.';
  }

  if (!readiness.chromiumInstalled) {
    return 'Playwright is installed, but Chromium is missing. Install the Chromium runtime to continue.';
  }

  return readiness.installMessage || 'Browser runtime is not ready.';
}

function isCoBrowseReady(): boolean {
  return VISIBLE_BROWSER_ENABLED
    && !isPlaywrightTooNewForCoBrowse(getPlaywrightVersion())
    && Boolean(getCoBrowseBrowserExecutable())
    && listMissingViewerParts().length === 0;
}

function getPlaywright(): any | null {
  try {
    return require('playwright');
  } catch {
    return null;
  }
}

function getMcpCommand(): { command: string; args: string[] } {
  const mcpScriptPath = path.join(__dirname, 'browser-use-mcp.js');
  if (fs.existsSync(mcpScriptPath)) {
    return {
      command: process.execPath,
      args: [mcpScriptPath],
    };
  }

  return {
    command: 'cloudcli',
    args: ['browser-use-mcp'],
  };
}

function getMcpApiUrl(): string {
  const port = process.env.SERVER_PORT || process.env.PORT || '3001';
  return `http://127.0.0.1:${port}/api/browser-use-mcp`;
}

async function removeMcpServerFromAllProviders(name: string) {
  const results = await providerMcpService.removeMcpServerFromAllProviders({
    name,
    scope: 'user',
  });
  return results.map((result) => ({ ...result, name }));
}

function probeRuntime(): RuntimeProbe {
  const playwright = getPlaywright();
  const readiness: RuntimeProbe = {
    playwright,
    playwrightInstalled: Boolean(playwright),
    chromiumInstalled: false,
    chromiumExecutablePath: null,
  };

  if (!playwright) {
    return readiness;
  }

  try {
    const executablePath = playwright.chromium.executablePath();
    readiness.chromiumExecutablePath = executablePath;
    readiness.chromiumInstalled = Boolean(executablePath && fs.existsSync(executablePath));
  } catch {
    readiness.chromiumInstalled = false;
  }

  return readiness;
}

function getRuntimeReadiness(options: { force?: boolean } = {}): RuntimeReadiness {
  const now = Date.now();
  const cachedProbe = runtimeProbeCache;
  const canUseCache = !options.force
    && !installPromise
    && cachedProbe
    && now - cachedProbe.updatedAt < RUNTIME_READINESS_CACHE_TTL_MS;
  const probe = canUseCache ? cachedProbe.value : probeRuntime();

  if (!canUseCache && !installPromise) {
    runtimeProbeCache = { value: probe, updatedAt: now };
  }

  return {
    ...probe,
    installInProgress: Boolean(installPromise),
    installMessage: lastInstallMessage,
  };
}

const INSTALL_COMMAND_TIMEOUT_MS = Number.parseInt(
  process.env.CLOUDCLI_BROWSER_USE_INSTALL_TIMEOUT_MS || String(10 * 60 * 1000),
  10,
);

function runCommand(
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? INSTALL_COMMAND_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: process.cwd(),
      env: { ...process.env, ...options.env },
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const output: string[] = [];
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(() => reject(new Error(
        `${command} ${args.join(' ')} timed out after ${timeoutMs}ms.`,
      )));
    }, timeoutMs);
    timer.unref?.();

    // stdio config above guarantees the pipes exist; cross-spawn's types
    // just don't narrow them the way node's spawn overloads do.
    child.stdout?.on('data', (chunk) => output.push(String(chunk)));
    child.stderr?.on('data', (chunk) => output.push(String(chunk)));
    child.on('error', (error) => finish(() => reject(error)));
    child.on('close', (code) => finish(() => {
      if (code === 0) {
        resolve();
        return;
      }

      reject(new Error(output.join('').trim() || `${command} ${args.join(' ')} exited with code ${code}`));
    }));
  });
}

function formatInstallError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('sudo') && message.includes('password')) {
    return 'Installing Chromium system dependencies requires administrator privileges. Run `npx playwright install-deps chromium` on the machine where CloudCLI runs, then try again.';
  }
  return message || 'Failed to install Browser runtime.';
}

/**
 * Node keeps the files of a loaded package in memory. After "Install Runtime" has replaced
 * Playwright with another version, the next `require` has to read the disk again.
 */
function forgetLoadedPlaywright(): void {
  for (const loadedFile of Object.keys(require.cache)) {
    if (/[\\/]node_modules[\\/]playwright(-core)?[\\/]/.test(loadedFile)) {
      delete require.cache[loadedFile];
    }
  }
}

/**
 * Starts a browser once and closes it, and returns what went wrong if it did not start.
 * System libraries that are missing only show when the browser starts, so this is the check
 * that an install really finished.
 */
async function findBrowserStartError(browserType: any, launchOptions: Record<string, unknown>): Promise<string | null> {
  try {
    const browser = await browserType.launch({ headless: true, timeout: 60_000, ...launchOptions });
    await browser.close();
    return null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return message.replace(/[\u2500-\u257f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300) || 'unknown error';
  }
}

/** Starts the browser of an engine once. Throws, and keeps the engine unavailable, when it does not start. */
async function checkEngineStarts(
  engine: { backend: BrowserUseBackend; label: string; playwrightBrowserName: 'chromium' | 'firefox' },
  playwright: any,
  launchOptions: Record<string, unknown>,
): Promise<void> {
  const startError = await findBrowserStartError(playwright[engine.playwrightBrowserName], launchOptions);
  if (startError) {
    const failure = describeStartFailure(engine.label, engine.playwrightBrowserName, startError);
    engineStartFailures.set(engine.backend, failure);
    throw new Error(failure);
  }
  engineStartFailures.delete(engine.backend);
}

function describeStartFailure(browserLabel: string, playwrightBrowserName: string, startError: string): string {
  if (process.platform !== 'linux') {
    return `${browserLabel} is installed but did not start: ${startError}`;
  }
  return `${browserLabel} is installed but did not start, which on Linux usually means system packages are missing. `
    + `Installing them requires administrator privileges: run \`sudo npx playwright install-deps ${playwrightBrowserName}\` `
    + `on the machine where CloudCLI runs, then press Install Runtime again. (${startError})`;
}

async function installRuntime(): Promise<{ success: boolean; message: string }> {
  if (installPromise) {
    return installPromise;
  }

  const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const coBrowseSelected = isCoBrowseSelected(readSettings());
  const reportProgress = (message: string) => {
    lastInstallMessage = message;
  };
  runtimeProbeCache = null;
  lastInstallFailure = null;
  forgetCoBrowseBrowserLookup();
  installPromise = (async () => {
    try {
      if (coBrowseSelected && isPlaywrightTooNewForCoBrowse(getPlaywrightVersion())) {
        // Open sessions run on the Playwright that is about to be replaced.
        await browserUseService.stopAllSessions();
      }

      reportProgress('Installing Playwright package...');
      await runCommand(npmCommand, [
        'install', '--no-save', '--no-package-lock', getPlaywrightPackageToInstall(coBrowseSelected),
      ]);
      forgetLoadedPlaywright();

      // Playwright installs system packages through sudo. Where nobody can type a password
      // that fails on every attempt, even when the packages are already there, so it is only
      // asked when it can work. The browser is started for real further down, which shows
      // whether anything is still missing.
      if (process.platform === 'linux' && getAdminCommandPrefix()) {
        reportProgress('Installing browser system dependencies...');
        await runCommand(npmCommand, [
          'exec', '--', 'playwright', 'install-deps', 'chromium', ...(coBrowseSelected ? ['firefox'] : []),
        ]);
      }

      reportProgress('Installing Chromium runtime...');
      await runCommand(npmCommand, ['exec', '--', 'playwright', 'install', 'chromium']);

      const playwright = getPlaywright();
      if (!playwright) {
        throw new Error('Playwright was installed but cannot be loaded. Restart CloudCLI and try again.');
      }

      if (coBrowseSelected) {
        // A hosted environment gets the co-browse parts from its image, never from here.
        const browserExecutable = IS_PLATFORM
          ? getCoBrowseBrowserExecutable()
          : await installCoBrowseRuntime(runCommand, reportProgress);
        if (!browserExecutable || listMissingViewerParts().length > 0) {
          throw new Error('Co-browse is not installed in this environment yet. Choose the Playwright engine to browse in the meantime.');
        }
        reportProgress('Starting the co-browse browser once to check it...');
        await checkEngineStarts(
          { backend: 'co-browse', label: 'The co-browse browser (Camoucat)', playwrightBrowserName: 'firefox' },
          playwright,
          { executablePath: browserExecutable },
        );
      } else {
        reportProgress('Starting Chromium once to check it...');
        await checkEngineStarts(
          { backend: 'playwright', label: 'Chromium', playwrightBrowserName: 'chromium' },
          playwright,
          { args: ['--disable-dev-shm-usage'] },
        );
      }

      lastInstallMessage = 'Browser runtime installed.';
      return { success: true, message: lastInstallMessage };
    } catch (error) {
      lastInstallMessage = formatInstallError(error);
      lastInstallFailure = lastInstallMessage;
      return { success: false, message: lastInstallMessage };
    }
  })();

  try {
    return await installPromise;
  } finally {
    installPromise = null;
    runtimeProbeCache = null;
    forgetCoBrowseBrowserLookup();
  }
}

function normalizeUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('URL is required.');
  }

  const withProtocol = /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  const parsed = new URL(withProtocol);
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Only http and https URLs are supported.');
  }

  return parsed.toString();
}

const MAX_UPLOAD_FILES = 10;
const MAX_UPLOAD_FILE_BYTES = 25 * 1024 * 1024;

/**
 * Validates file paths an agent wants to attach to a page's file input.
 * Only absolute paths to existing regular files within the size cap are accepted, and symlinks are
 * resolved so the size/type checks apply to the real target.
 */
function resolveUploadFiles(rawPaths: string[]): string[] {
  if (rawPaths.length === 0) {
    throw new Error('Provide at least one file path.');
  }
  if (rawPaths.length > MAX_UPLOAD_FILES) {
    throw new Error(`At most ${MAX_UPLOAD_FILES} files can be uploaded at once.`);
  }
  return rawPaths.map((rawPath) => {
    if (!path.isAbsolute(rawPath)) {
      throw new Error(`File path must be absolute: ${rawPath}`);
    }
    let realPath: string;
    let stat: fs.Stats;
    try {
      realPath = fs.realpathSync(rawPath);
      stat = fs.statSync(realPath);
    } catch {
      throw new Error(`File not found: ${rawPath}`);
    }
    if (!stat.isFile()) {
      throw new Error(`Not a regular file: ${rawPath}`);
    }
    if (stat.size > MAX_UPLOAD_FILE_BYTES) {
      throw new Error(`File is larger than ${MAX_UPLOAD_FILE_BYTES / (1024 * 1024)} MB: ${rawPath}`);
    }
    return realPath;
  });
}

/**
 * Null for a co-browse window on the host desktop. Nothing shows whether somebody is working in
 * it, so it stays open until the user or an agent closes it.
 */
function getKeepOpenMinutes(session: BrowserUseSession): number | null {
  if (session.backend === 'co-browse' && !isVncViewerSupported()) {
    return null;
  }
  return session.keepOpenMinutes ?? readSettings().keepOpenMinutes;
}

/** Null when nothing was asked for, so the session follows the user's setting. */
function readKeepOpenMinutes(requested?: number | null): number | null {
  if (requested === undefined || requested === null) {
    return null;
  }
  if (!isValidKeepOpenMinutes(requested)) {
    throw new Error(`keepOpenMinutes must be between ${MIN_KEEP_OPEN_MINUTES} and ${MAX_KEEP_OPEN_MINUTES}.`);
  }
  return Math.round(requested);
}

function publicSession(session: BrowserUseSession): PublicBrowserUseSession {
  const { ownerId: _ownerId, ...publicFields } = session;
  return {
    ...publicFields,
    keepOpenMinutes: getKeepOpenMinutes(session),
    viewerAvailable: Boolean(getSessionViewer(session.id)),
  };
}

/** The live view of an open session, or null when it has none or one of its programs has stopped. */
function getSessionViewer(sessionId: string): BrowserUseViewer | null {
  const session = sessions.get(sessionId);
  const handle = handles.get(sessionId);
  if (!session || session.ownerId !== AGENT_OWNER_ID || session.status !== 'ready' || !handle?.viewer) {
    return null;
  }
  return isVisibleRuntimeRunning(handle.processes ?? []) ? handle.viewer : null;
}

function ownerSessions(ownerId: string): BrowserUseSession[] {
  return [...sessions.values()].filter((session) => session.ownerId === ownerId);
}

/** The session and its open browser, or an error that says how to go on when it has ended. */
function getOpenSession(sessionId: string): { session: BrowserUseSession; handle: RuntimeHandle } {
  const session = sessions.get(sessionId);
  if (!session || session.ownerId !== AGENT_OWNER_ID) {
    throw new Error('Browser session not found.');
  }
  const handle = handles.get(sessionId);
  if (session.status !== 'ready' || !handle?.page) {
    const nextStep = session.status === 'stopped' && !session.endedByUser
      ? ' Use browser_resume_session with this sessionId to continue where it stopped.'
      : '';
    throw new Error(`${session.message || 'Browser session is not available.'}${nextStep}`);
  }
  if (handle.page.isClosed()) {
    // The tab was closed in the live view, so go on in the last one that is still open.
    handle.page = handle.context.pages().at(-1) ?? handle.page;
  }
  return { session, handle };
}

async function closeBrowser(sessionId: string, handle?: RuntimeHandle): Promise<void> {
  await handle?.context?.close?.().catch(() => undefined);
  await handle?.browser?.close().catch(() => undefined);
  await stopVisibleRuntime(handle ?? {});
  openProfiles.delete(sessionId);
}

function withTimeout<T>(action: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  return Promise.race([
    action.catch(() => undefined),
    new Promise<undefined>((resolve) => {
      setTimeout(() => resolve(undefined), timeoutMs).unref();
    }),
  ]);
}

/**
 * Closes the browser of a session and keeps what is needed to resume it. The session counts as
 * ended at once, so nothing else starts on a browser that is closing.
 */
async function endSession(session: BrowserUseSession, lastAction: string, message: string): Promise<void> {
  const handle = handles.get(session.id);
  handles.delete(session.id);
  viewerAccess.revokeSession(session.id);
  session.status = 'stopped';
  session.lastAction = lastAction;
  session.message = message;
  session.updatedAt = new Date().toISOString();
  if (!handle) {
    return;
  }

  const pages: any[] = handle.context.pages();
  const lastAddress = session.url ? [session.url] : [];
  const resumeState: BrowserUseResumeState = {
    // A browser that closed unexpectedly can have lost its pages already.
    tabs: pages.length > 0 ? pages.map((page) => page.url()) : lastAddress,
    activeTab: Math.max(0, pages.indexOf(handle.page)),
  };
  await withTimeout(captureSession(session, handle.page), END_CAPTURE_TIMEOUT_MS);
  if (session.backend === 'playwright') {
    resumeState.storageState = await withTimeout(handle.context.storageState(), END_CAPTURE_TIMEOUT_MS);
  }
  resumeStates.set(session.id, resumeState);
  await closeBrowser(session.id, handle);
  if (session.backend === 'co-browse' && handle.profilePath) {
    try {
      saveTabs(session.id, handle.profilePath);
    } catch (error) {
      // Resume still works from the list of addresses, without form text and scroll position.
      console.warn('[Browser] Failed to keep the tabs of an ended session:', error);
    }
  }
}

/** Ends a session without waiting for its running action. What comes after waits for the end. */
function endSessionAtOnce(session: BrowserUseSession, lastAction: string, message: string): Promise<void> {
  const ending = endSession(session, lastAction, message);
  withSessionLock(session.id, () => ending).catch(() => undefined);
  return ending;
}

function forgetSession(sessionId: string): void {
  sessions.delete(sessionId);
  resumeStates.delete(sessionId);
  removeSessionData(sessionId);
}

/**
 * Closes sessions nobody used for as long as they may stay open. A session with an action in
 * progress is in use, so it is skipped.
 */
async function expireStaleSessions(now = Date.now()): Promise<void> {
  await Promise.all([...sessions.values()].map(async (session) => {
    if (session.status !== 'ready' || sessionLocks.has(session.id)) {
      return;
    }

    // Work in the live view reaches the browser directly, so `updatedAt` does not show it.
    const viewer = handles.get(session.id)?.viewer;
    const lastActiveAt = Math.max(Date.parse(session.updatedAt), viewer?.lastViewClosedAt ?? 0);
    const keepOpenMinutes = getKeepOpenMinutes(session);
    if (
      keepOpenMinutes === null
      || viewer?.openViews
      || !Number.isFinite(lastActiveAt)
      || now - lastActiveAt <= keepOpenMinutes * 60_000
    ) {
      return;
    }

    await withSessionLock(session.id, () => endSession(
      session,
      'expire',
      `This browser session closed after ${keepOpenMinutes} minutes without activity.`,
    ));
  }));

  // Counted apart, so sessions that never started do not push out one that can be resumed.
  for (const status of ['stopped', 'unavailable']) {
    [...sessions.values()]
      .filter((session) => session.status === status && !sessionLocks.has(session.id))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(MAX_ENDED_SESSIONS)
      .forEach((session) => forgetSession(session.id));
  }
}

function startExpiryTimer(): void {
  if (expiryTimer) {
    return;
  }
  removeAbandonedSessionData();
  expiryTimer = setInterval(() => {
    expireStaleSessions().catch((error) => console.warn('[Browser] Failed to close idle sessions:', error));
  }, EXPIRY_CHECK_INTERVAL_MS);
  expiryTimer.unref();
}

function isBackendReady(backend: BrowserUseBackend, readiness: RuntimeReadiness): boolean {
  return readiness.playwrightInstalled
    && !engineStartFailures.has(backend)
    && (backend === 'co-browse' ? isCoBrowseReady() : readiness.chromiumInstalled);
}

/** Null for a session without a saved profile. A browser cannot share a profile that is open. */
function getFreeProfilePath(session: BrowserUseSession): string | null {
  if (!session.profileName) {
    return null;
  }
  const profilePath = getProfilePath(session.profileName);
  if ([...openProfiles.values()].includes(profilePath)) {
    throw new AppError(
      `The browser profile "${session.profileName}" is in use by another open session. Close that session first, or create a session with another profileName.`,
      { code: 'BROWSER_USE_PROFILE_IN_USE', statusCode: 409 },
    );
  }
  return profilePath;
}

/**
 * Starts the browser of a new session, or of an ended one with `resumeState`, and marks the
 * session ready. The caller must hold the session lock when the session is already in the list.
 */
async function openBrowser(session: BrowserUseSession, playwright: any, resumeState?: BrowserUseResumeState): Promise<void> {
  const openCount = ownerSessions(session.ownerId).filter((item) => item.status === 'ready').length;
  if (openCount + openingSessions.size >= MAX_SESSIONS_PER_OWNER) {
    throw new AppError(
      `Browser is limited to ${MAX_SESSIONS_PER_OWNER} open sessions. Close one of them first.`,
      { code: 'BROWSER_USE_SESSION_LIMIT_REACHED', statusCode: 409 },
    );
  }

  const isCoBrowse = session.backend === 'co-browse';
  const handle: RuntimeHandle = { processes: [] };
  const namedProfilePath = getFreeProfilePath(session);
  if (namedProfilePath) {
    openProfiles.set(session.id, namedProfilePath);
  }
  openingSessions.add(session.id);
  const stopAllCountAtStart = stopAllCount;
  startExpiryTimer();

  try {
    const launchOptions: Record<string, unknown> = {
      headless: !isCoBrowse,
      args: isCoBrowse ? [] : ['--disable-dev-shm-usage'],
    };
    const contextOptions: Record<string, unknown> = isCoBrowse
      ? { viewport: null }
      : { viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' };
    let message = 'Browser session is ready.';

    if (isCoBrowse) {
      const coBrowseExecutable = getCoBrowseBrowserExecutable();
      if (!coBrowseExecutable) {
        throw new Error('The co-browse browser (Camoucat) is not installed.');
      }
      launchOptions.executablePath = coBrowseExecutable;
      launchOptions.firefoxUserPrefs = SETTINGS_AFTER_START;

      if (isVncViewerSupported()) {
        const runtime = await startVisibleRuntime();
        handle.viewer = runtime.viewer;
        handle.processes = runtime.processes;
        launchOptions.env = { ...process.env, ...runtime.browserEnv };
      } else {
        // Without a VNC pipeline the browser opens as a normal window on the host desktop.
        message = 'Browser window is open on the machine running CloudCLI.';
      }
    }

    const browserType = isCoBrowse ? playwright.firefox : playwright.chromium;
    // Co-browse always runs on a profile folder, because it can only resume from files.
    handle.profilePath = namedProfilePath ?? (isCoBrowse ? createTemporaryProfile(session.id) : undefined);
    if (handle.profilePath) {
      if (isCoBrowse) {
        prepareProfile(session.id, handle.profilePath, Boolean(resumeState));
      } else {
        fs.mkdirSync(handle.profilePath, { recursive: true, mode: 0o700 });
      }
      handle.context = await browserType.launchPersistentContext(handle.profilePath, {
        ...launchOptions,
        ...contextOptions,
      });
      if (resumeState?.storageState) {
        await handle.context.addCookies(resumeState.storageState.cookies);
      }
    } else {
      handle.browser = await browserType.launch(launchOptions);
      handle.context = await handle.browser.newContext({
        ...contextOptions,
        storageState: resumeState?.storageState,
      });
    }
    handle.page = resumeState
      ? await reopenTabs(handle.context, resumeState)
      : handle.context.pages()[0] || await handle.context.newPage();

    if (stopAllCount !== stopAllCountAtStart) {
      throw new Error('All browser sessions were closed while this one was starting.');
    }
    handle.context.on('close', () => {
      // Not closed by `endSession`, which takes the handle away first.
      if (handles.get(session.id)?.context === handle.context) {
        void endSessionAtOnce(session, 'closed', 'The browser of this session closed unexpectedly.');
      }
    });
    session.message = message;
  } catch (error) {
    await closeBrowser(session.id, handle);
    if (!resumeState) {
      // Only an ended session still needs its files, to be resumed later.
      removeSessionData(session.id);
    }
    throw error;
  } finally {
    openingSessions.delete(session.id);
  }

  session.status = 'ready';
  session.endedByUser = false;
  session.cursor = null;
  session.updatedAt = new Date().toISOString();
  sessions.set(session.id, session);
  handles.set(session.id, handle);
  resumeStates.delete(session.id);
}

function isWebAddress(url: string): boolean {
  return /^https?:/i.test(url);
}

/** Returns the page the agent was on. Opens the tabs that the browser did not reopen by itself. */
async function reopenTabs(context: any, resumeState: BrowserUseResumeState): Promise<any> {
  const addresses = resumeState.tabs.filter(isWebAddress);
  const activeAddress = resumeState.tabs[resumeState.activeTab] ?? '';
  // Several tabs can have the same address, so this is the first, second, … tab with it.
  const activeOccurrence = resumeState.tabs.slice(0, resumeState.activeTab).filter((tab) => tab === activeAddress).length;
  const getWebPages = (): any[] => context.pages().filter((page: any) => isWebAddress(page.url()));
  const findActivePage = () => {
    const matches = context.pages().filter((page: any) => page.url() === activeAddress);
    return matches[activeOccurrence] ?? matches.at(-1);
  };

  // Reopened tabs are there when the browser has started, but get their address one by one.
  const deadline = Date.now() + 5_000;
  while (context.pages().length > 1 && getWebPages().length < context.pages().length && Date.now() < deadline) {
    await delay(100);
  }

  // After a crash the newest tabs can be missing. A Playwright session reopens none.
  const reopened = getWebPages().map((page) => page.url());
  const missingCount = Math.max(0, addresses.length - reopened.length);
  const missing = addresses.filter((address) => {
    const index = reopened.indexOf(address);
    if (index === -1) {
      return true;
    }
    // One open tab stands for one saved tab, also when addresses repeat.
    reopened.splice(index, 1);
    return false;
  }).slice(0, missingCount);
  const emptyPages: any[] = getWebPages().length === 0 ? context.pages().slice(0, 1) : [];
  while (emptyPages.length < missing.length) {
    emptyPages.push(await context.newPage());
  }
  await Promise.all(missing.map((address, index) => (
    emptyPages[index].goto(address, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => undefined)
  )));

  // A page can send the browser to another address, for example to sign in again.
  const page = findActivePage() ?? context.pages()[resumeState.activeTab] ?? context.pages()[0] ?? await context.newPage();
  await page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => undefined);
  return page;
}

/** Caller must hold the session lock for `session.id`. */
async function navigateLocked(session: BrowserUseSession, handle: RuntimeHandle, rawUrl: string): Promise<void> {
  const url = normalizeUrl(rawUrl);
  await handle.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  session.lastAction = `navigate:${url}`;
  session.cursor = null;
}

async function captureSession(session: BrowserUseSession, page: any): Promise<void> {
  const screenshot = await page.screenshot({ type: 'jpeg', quality: 72, fullPage: false });
  session.screenshotDataUrl = `data:image/jpeg;base64,${Buffer.from(screenshot).toString('base64')}`;
  session.title = await page.title().catch(() => null);
  session.url = page.url() || session.url;
  // Clicks on the screenshot are scaled to this. A co-browse page has no fixed size, because it
  // fills its window, so the page itself is asked.
  session.viewport = page.viewportSize()
    ?? await page.evaluate('({ width: innerWidth, height: innerHeight })').catch(() => null)
    ?? session.viewport;
  session.updatedAt = new Date().toISOString();
}

async function getActionPoint(page: any, input: { selector?: string; text?: string; x?: number; y?: number }) {
  if (typeof input.x === 'number' && typeof input.y === 'number') {
    return { x: input.x, y: input.y };
  }

  const locator = input.selector
    ? page.locator(input.selector).first()
    : input.text
      ? page.getByText(input.text, { exact: false }).first()
      : null;

  if (!locator) {
    return null;
  }

  const box = await locator.boundingBox().catch(() => null);
  if (!box) {
    return null;
  }

  return {
    x: Math.round(box.x + box.width / 2),
    y: Math.round(box.y + box.height / 2),
  };
}

export const browserUseService = {
  async getSettings() {
    return readSettings();
  },

  async updateSettings(settings: Partial<BrowserUseSettings>) {
    const current = readSettings();
    const nextSettings = {
      enabled: typeof settings.enabled === 'boolean' ? settings.enabled : current.enabled,
      persistSessions: typeof settings.persistSessions === 'boolean' ? settings.persistSessions : current.persistSessions,
      defaultProfileName: typeof settings.defaultProfileName === 'string'
        ? settings.defaultProfileName
        : current.defaultProfileName,
      browserBackend: settings.browserBackend ? normalizeBrowserBackend(settings.browserBackend) : current.browserBackend,
      keepOpenMinutes: isValidKeepOpenMinutes(settings.keepOpenMinutes) ? settings.keepOpenMinutes : current.keepOpenMinutes,
    };

    const next = writeSettings(nextSettings);
    if (next.enabled) {
      await this.registerAgentMcp();
    } else if (current.enabled) {
      await this.unregisterAgentMcp();
      await this.stopAllSessions();
    }
    return next;
  },

  async getStatus() {
    const settings = readSettings();
    const readiness = getRuntimeReadiness();
    const available = settings.enabled && isBackendReady(settings.browserBackend, readiness);

    return {
      enabled: settings.enabled,
      runtime: getBrowserUseRuntime(),
      backend: settings.browserBackend,
      viewerMode: isVncViewerSupported() ? 'novnc' : 'window',
      available,
      playwrightInstalled: readiness.playwrightInstalled,
      chromiumInstalled: readiness.chromiumInstalled,
      coBrowseBrowserInstalled: Boolean(getCoBrowseBrowserExecutable()),
      noVncInstalled: isNoVncInstalled(),
      installInProgress: readiness.installInProgress,
      sessionCount: sessions.size,
      message: available
        ? 'Browser runtime is available.'
        : getSetupMessage(settings, readiness),
    };
  },

  async registerAgentMcp() {
    const { command, args } = getMcpCommand();
    await Promise.all(LEGACY_MCP_SERVER_NAMES.map((name) => removeMcpServerFromAllProviders(name)));
    const results = await providerMcpService.addMcpServerToAllProviders({
      name: MCP_SERVER_NAME,
      scope: 'user',
      transport: 'stdio',
      command,
      args,
      env: {
        CLOUDCLI_BROWSER_USE_MCP_TOKEN: getOrCreateMcpToken(),
        CLOUDCLI_BROWSER_USE_API_URL: getMcpApiUrl(),
      },
    });
    return { name: MCP_SERVER_NAME, command, args, results };
  },

  /**
   * Used by `server/index.ts` once the server listens. The registered entry stores
   * this server's port and install paths, which can change between runs (another
   * SERVER_PORT, a Node or CloudCLI upgrade). Re-registering keeps the entry in
   * step with the running server while Browser stays on. Does nothing when Browser is off.
   */
  async syncAgentMcp() {
    if (!readSettings().enabled) {
      return null;
    }
    return this.registerAgentMcp();
  },

  getMcpToken() {
    return getOrCreateMcpToken();
  },

  async unregisterAgentMcp() {
    const results = (await Promise.all(
      [MCP_SERVER_NAME, ...LEGACY_MCP_SERVER_NAMES].map((name) => removeMcpServerFromAllProviders(name)),
    )).flat();
    return { name: MCP_SERVER_NAME, results };
  },

  async installRuntime() {
    const result = await installRuntime();
    return {
      ...result,
      status: await this.getStatus(),
    };
  },

  async listSessions() {
    await expireStaleSessions();
    return [...sessions.values()]
      .filter((session) => session.ownerId === AGENT_OWNER_ID)
      .map(publicSession);
  },

  async createAgentSession(options?: { profileName?: string | null; keepOpenMinutes?: number | null }) {
    await expireStaleSessions();
    const settings = readSettings();
    if (!settings.enabled) {
      throw new Error('Browser agent tools are disabled.');
    }

    const keepOpenMinutes = readKeepOpenMinutes(options?.keepOpenMinutes);
    const now = new Date().toISOString();
    const session: BrowserUseSession = {
      id: randomUUID(),
      ownerId: AGENT_OWNER_ID,
      createdBy: 'agent',
      runtime: getBrowserUseRuntime(),
      status: 'unavailable',
      url: null,
      title: null,
      screenshotDataUrl: null,
      createdAt: now,
      updatedAt: now,
      lastAction: 'create',
      message: null,
      backend: settings.browserBackend,
      profileName: resolveSessionProfileName(settings, options?.profileName),
      viewport: { width: 1440, height: 900 },
      cursor: null,
      keepOpenMinutes,
      endedByUser: false,
    };

    const readiness = getRuntimeReadiness();
    if (!isBackendReady(session.backend, readiness)) {
      session.message = getSetupMessage(settings, readiness);
      sessions.set(session.id, session);
      return publicSession(session);
    }

    await openBrowser(session, readiness.playwright);
    return withSessionLock(session.id, async () => {
      const { handle } = getOpenSession(session.id);
      await captureSession(session, handle.page);
      return publicSession(session);
    });
  },

  /**
   * Opens an ended session again on the same id, with its tabs and sign-ins. On a session that
   * is still open it only changes how long that one stays open.
   */
  async resumeSession(sessionId: string, options: { keepOpenMinutes?: number | null; byUser?: boolean } = {}) {
    return withSessionLock(sessionId, async () => {
      await expireStaleSessions();
      const session = await this.getAgentSession(sessionId);
      const keepOpenMinutes = readKeepOpenMinutes(options.keepOpenMinutes);
      if (session.status === 'unavailable') {
        throw new Error('This browser session never started. Create a new one.');
      }
      if (session.status === 'stopped') {
        if (session.endedByUser && !options.byUser) {
          throw new Error('The user ended this browser session, so only they can resume it, with Resume in the Browser panel. Ask them, or create a new session.');
        }
        const readiness = getRuntimeReadiness();
        if (!isBackendReady(session.backend, readiness)) {
          throw new Error(getSetupMessage({ ...readSettings(), browserBackend: session.backend }, readiness));
        }
        await openBrowser(session, readiness.playwright, resumeStates.get(sessionId));
      }

      session.keepOpenMinutes = keepOpenMinutes ?? session.keepOpenMinutes;
      session.lastAction = 'resume';
      await captureSession(session, getOpenSession(sessionId).handle.page);
      return publicSession(session);
    });
  },

  async listAgentSessions() {
    const settings = readSettings();
    if (!settings.enabled) {
      return [];
    }
    await expireStaleSessions();
    return [...sessions.values()]
      .filter((session) => session.ownerId === AGENT_OWNER_ID)
      .map(publicSession);
  },

  async getAgentSession(sessionId: string) {
    const settings = readSettings();
    if (!settings.enabled) {
      throw new Error('Browser agent tools are disabled.');
    }
    const session = sessions.get(sessionId);
    if (!session || session.ownerId !== AGENT_OWNER_ID) {
      throw new Error('Browser session not found.');
    }
    return session;
  },

  async agentNavigate(sessionId: string, rawUrl: string) {
    return withSessionLock(sessionId, async () => {
      await this.getAgentSession(sessionId);
      const { session, handle } = getOpenSession(sessionId);
      await navigateLocked(session, handle, rawUrl);
      await captureSession(session, handle.page);
      return publicSession(session);
    });
  },

  async agentSnapshot(sessionId: string) {
    return withSessionLock(sessionId, async () => {
      const { session, handle } = getOpenSession(sessionId);
      await captureSession(session, handle.page);
      const text = await handle.page.locator('body').innerText({ timeout: 5_000 }).catch(() => '');
      return {
        session: publicSession(session),
        text: text.slice(0, 30_000),
      };
    });
  },

  async agentClick(sessionId: string, input: { selector?: string; text?: string; x?: number; y?: number }) {
    return withSessionLock(sessionId, async () => {
      const { session, handle } = getOpenSession(sessionId);
      const point = await getActionPoint(handle.page, input);

      if (input.selector) {
        await handle.page.locator(input.selector).first().click({ timeout: 10_000 });
      } else if (input.text) {
        await handle.page.getByText(input.text, { exact: false }).first().click({ timeout: 10_000 });
      } else if (typeof input.x === 'number' && typeof input.y === 'number') {
        await handle.page.mouse.click(input.x, input.y);
      } else {
        throw new Error('Provide selector, text, or x/y coordinates.');
      }

      session.lastAction = 'click';
      session.cursor = point ? { ...point, actor: 'agent' } : null;
      await captureSession(session, handle.page);
      return publicSession(session);
    });
  },

  async agentType(sessionId: string, input: { selector?: string; text: string; submit?: boolean }) {
    return withSessionLock(sessionId, async () => {
      const { session, handle } = getOpenSession(sessionId);

      if (input.selector) {
        await handle.page.locator(input.selector).first().fill(input.text, { timeout: 10_000 });
        session.cursor = await getActionPoint(handle.page, input).then((point) => (
          point ? { ...point, actor: 'agent' as const } : null
        ));
      } else {
        await handle.page.keyboard.type(input.text);
      }
      if (input.submit) {
        await handle.page.keyboard.press('Enter');
      }

      session.lastAction = 'type';
      await captureSession(session, handle.page);
      return publicSession(session);
    });
  },

  async agentFillForm(sessionId: string, fields: Array<{ selector: string; value: string }>) {
    return withSessionLock(sessionId, async () => {
      const { session, handle } = getOpenSession(sessionId);
      for (const field of fields) {
        await handle.page.locator(field.selector).first().fill(field.value, { timeout: 10_000 });
      }
      session.lastAction = 'fill_form';
      if (fields[0]) {
        session.cursor = await getActionPoint(handle.page, { selector: fields[0].selector }).then((point) => (
          point ? { ...point, actor: 'agent' as const } : null
        ));
      }
      await captureSession(session, handle.page);
      return publicSession(session);
    });
  },

  async agentPressKey(sessionId: string, key: string) {
    return withSessionLock(sessionId, async () => {
      const { session, handle } = getOpenSession(sessionId);
      await handle.page.keyboard.press(key);
      session.lastAction = `press_key:${key}`;
      await captureSession(session, handle.page);
      return publicSession(session);
    });
  },

  async agentSelectOption(sessionId: string, selector: string, values: string[]) {
    return withSessionLock(sessionId, async () => {
      const { session, handle } = getOpenSession(sessionId);
      await handle.page.locator(selector).first().selectOption(values, { timeout: 10_000 });
      session.lastAction = 'select_option';
      session.cursor = await getActionPoint(handle.page, { selector }).then((point) => (
        point ? { ...point, actor: 'agent' as const } : null
      ));
      await captureSession(session, handle.page);
      return publicSession(session);
    });
  },

  async agentUploadFiles(sessionId: string, input: { selector?: string; paths: string[] }) {
    // Validate the files first so bad input fails fast, before taking the session lock.
    const files = resolveUploadFiles(input.paths);
    return withSessionLock(sessionId, async () => {
      const { session, handle } = getOpenSession(sessionId);
      const selector = input.selector || 'input[type="file"]';
      // setInputFiles works on hidden inputs too, which is how most upload widgets are built.
      await handle.page.locator(selector).first().setInputFiles(files, { timeout: 10_000 });
      session.lastAction = `upload_files:${files.length}`;
      await captureSession(session, handle.page);
      return { session: publicSession(session), uploaded: files.map((file) => path.basename(file)) };
    });
  },

  async agentWaitFor(sessionId: string, input: { text?: string; url?: string; timeoutMs?: number }) {
    return withSessionLock(sessionId, async () => {
      const { session, handle } = getOpenSession(sessionId);
      const timeout = Math.max(250, Math.min(input.timeoutMs || 5_000, 30_000));
      if (input.text) {
        await handle.page.getByText(input.text, { exact: false }).first().waitFor({ timeout });
      } else if (input.url) {
        await handle.page.waitForURL(input.url, { timeout });
      } else {
        await handle.page.waitForTimeout(timeout);
      }
      session.lastAction = 'wait_for';
      await captureSession(session, handle.page);
      return publicSession(session);
    });
  },

  async agentTabs(sessionId: string, input: { action?: 'list' | 'new' | 'select' | 'close'; index?: number; url?: string }) {
    return withSessionLock(sessionId, async () => {
      const { session, handle } = getOpenSession(sessionId);
      const action = input.action || 'list';
      if (action === 'new') {
        handle.page = await handle.context.newPage();
        if (input.url) {
          // Not agentNavigate: it would wait on the session lock this call already holds.
          await navigateLocked(session, handle, input.url);
        }
      } else if (action === 'select') {
        const page = handle.context.pages()[input.index || 0];
        if (!page) {
          throw new Error('Tab not found.');
        }
        handle.page = page;
      } else if (action === 'close') {
        const pages = handle.context.pages();
        const page = pages[input.index ?? pages.indexOf(handle.page)];
        if (!page) {
          throw new Error('Tab not found.');
        }
        await page.close();
        handle.page = handle.context.pages()[0] || await handle.context.newPage();
      }
      await captureSession(session, handle.page);
      return {
        session: publicSession(session),
        tabs: handle.context.pages().map((page: any, index: number) => ({
          index,
          url: page.url(),
          active: page === handle.page,
        })),
      };
    });
  },

  /** Lets the signed-in user drive an agent-owned session (e.g. to complete a login the agent must not handle). */
  async userInput(
    sessionId: string,
    input: { type: 'click'; x: number; y: number } | { type: 'text'; text: string } | { type: 'key'; key: string },
  ) {
    return withSessionLock(sessionId, async () => {
      const { session, handle } = getOpenSession(sessionId);

      if (input.type === 'click') {
        await handle.page.mouse.click(input.x, input.y);
      } else if (input.type === 'text') {
        await handle.page.keyboard.type(input.text);
      } else {
        await handle.page.keyboard.press(input.key);
      }

      session.lastAction = `user_${input.type}`;
      session.cursor = null;
      await captureSession(session, handle.page);
      return publicSession(session);
    });
  },

  /** Closes the browser at once, also while an action still runs. The session can be resumed. */
  async stopSession(sessionId: string, options: { byUser?: boolean } = {}) {
    if (!handles.has(sessionId)) {
      // Its browser may be starting right now, so wait for that.
      await withSessionLock(sessionId, async () => undefined);
    }
    const session = sessions.get(sessionId);
    if (!session || session.ownerId !== AGENT_OWNER_ID) {
      return { stopped: false };
    }

    session.endedByUser = session.endedByUser || options.byUser === true;
    await endSessionAtOnce(
      session,
      'stop',
      session.endedByUser ? 'The user ended this browser session.' : 'This browser session was closed.',
    );
    return { stopped: true, session: publicSession(session) };
  },

  async deleteSession(sessionId: string) {
    const { session } = await this.stopSession(sessionId, { byUser: true });
    if (!session) {
      return { deleted: false };
    }

    forgetSession(session.id);
    return { deleted: true, sessionId: session.id };
  },

  /** The one-time link behind Take control. */
  createViewerLink(sessionId: string): string {
    if (!getSessionViewer(sessionId)) {
      throw new Error('Browser viewer is not available for this session.');
    }
    return getViewerOpenUrl(sessionId, viewerAccess.issueTicket(sessionId));
  },

  /** Uses up the ticket and returns the value for the viewer cookie, or null when it is not valid. */
  redeemViewerTicket(sessionId: string, ticket: string): string | null {
    return getSessionViewer(sessionId) ? viewerAccess.redeemTicket(sessionId, ticket) : null;
  },

  hasViewerAccess(sessionId: string, grant: string): boolean {
    return Boolean(getSessionViewer(sessionId)) && viewerAccess.hasGrant(sessionId, grant);
  },

  handleViewerWebSocket(clientWs: WebSocket, pathname: string) {
    handleViewerWebSocket(clientWs, pathname, getSessionViewer, (sessionId) => {
      // Show in the panel, and keep for Resume, what the user left behind.
      withSessionLock(sessionId, async () => {
        const { session, handle } = getOpenSession(sessionId);
        await captureSession(session, handle.page);
      }).catch(() => undefined);
    });
  },

  async agentStopSession(sessionId: string) {
    await this.getAgentSession(sessionId);
    return this.stopSession(sessionId);
  },

  async stopAllSessions() {
    stopAllCount += 1;
    await Promise.all([...sessions.values()]
      .filter((session) => handles.has(session.id))
      .map((session) => endSessionAtOnce(session, 'shutdown', 'This browser session closed because the browser was turned off.')));
  },
};

process.once('beforeExit', () => {
  void browserUseService.stopAllSessions();
});
