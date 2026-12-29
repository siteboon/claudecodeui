import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { WebSocket } from 'ws';
import spawn from 'cross-spawn';

import { providerMcpService } from '@/modules/providers/index.js';
import { getModuleDirectory, IS_PLATFORM } from '@/shared/utils.js';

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
  NOVNC_ROOT,
  resolveWebsockifyBin,
  resolveX11vncBin,
} from './browser-use.cobrowse-runtime.js';
import {
  getOrCreateMcpToken,
  getProfilePath,
  isCoBrowseSelected,
  normalizeBrowserBackend,
  PROFILE_ROOT,
  readSettings,
  resolveSessionProfileName,
  writeSettings,
} from './browser-use.settings.js';
import type {
  BrowserUseSession,
  BrowserUseSettings,
  PublicBrowserUseSession,
  RuntimeHandle,
  RuntimeProbe,
  RuntimeReadiness,
} from './browser-use.types.js';
import { createViewerAccess } from './browser-use.viewer-access.js';
import {
  getViewerOpenUrl,
  handleViewerWebSocket,
  VIEWER_TICKET_TTL_MS,
  VIEWER_TOKEN_TTL_MS,
} from './browser-use.viewer.js';

const require = createRequire(import.meta.url);
const __dirname = getModuleDirectory(import.meta.url);
const MAX_SESSIONS_PER_OWNER = Number.parseInt(process.env.CLOUDCLI_BROWSER_USE_MAX_SESSIONS_PER_OWNER || '3', 10);
const SESSION_TTL_MS = Number.parseInt(process.env.CLOUDCLI_BROWSER_USE_SESSION_TTL_MS || String(30 * 60 * 1000), 10);

const sessions = new Map<string, BrowserUseSession>();
const handles = new Map<string, RuntimeHandle>();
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
let runtimeProbeCache: { value: RuntimeProbe; updatedAt: number } | null = null;

const AGENT_OWNER_ID = 'agent';
const MCP_SERVER_NAME = 'cloudcli-browser';
const LEGACY_MCP_SERVER_NAMES = ['cloudcli-browser-use'];
const RUNTIME_READINESS_CACHE_TTL_MS = 30_000;
const VISIBLE_BROWSER_ENABLED = process.env.CLOUDCLI_BROWSER_USE_VISIBLE !== 'false';
// The noVNC viewer pipeline (Xvfb + x11vnc + websockify) only exists on Linux.
// On other platforms visible co-browse sessions open a normal window on the host desktop.
const VNC_VIEWER_SUPPORTED = process.platform === 'linux';
const LOG_RUNTIME_PROCESS_OUTPUT = process.env.CLOUDCLI_BROWSER_USE_RUNTIME_LOGS === 'true';
const RUNTIME_PROCESS_SHUTDOWN_TIMEOUT_MS = 1_500;

/**
 * Hosted images name two library folders for x11vnc and the browser. Elsewhere the programs
 * come from the system's own packages and need nothing extra.
 */
function getViewerLibraryEnv(): NodeJS.ProcessEnv {
  const libraryPath = [
    process.env.CLOUDCLI_BROWSER_USE_X11VNC_LIB_DIR,
    process.env.CLOUDCLI_BROWSER_USE_X11VNC_EXTRA_LIB_DIR,
    process.env.LD_LIBRARY_PATH,
  ].filter(Boolean).join(':');
  return libraryPath ? { LD_LIBRARY_PATH: libraryPath } : {};
}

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

function findAvailablePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (typeof address === 'object' && address?.port) {
          resolve(address.port);
        } else {
          reject(new Error('Failed to reserve a browser runtime port.'));
        }
      });
    });
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRuntimeProcessAlive(child: ReturnType<typeof spawn>): boolean {
  return child.exitCode === null && child.signalCode === null && !child.killed;
}

function isRuntimeProcessRunning(child: ReturnType<typeof spawn>): boolean {
  return child.exitCode === null && child.signalCode === null;
}

function assertRuntimeProcessesAlive(processes: Array<ReturnType<typeof spawn>>, label: string) {
  const exited = processes.find((child) => !isRuntimeProcessAlive(child));
  if (exited) {
    throw new Error(`${label} exited before the Browser viewer runtime was ready.`);
  }
}

async function isListening(target: net.NetConnectOpts): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection(target);
    let settled = false;
    const finish = (listening: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(250);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function waitForRuntimeListener(
  target: net.NetConnectOpts,
  label: string,
  processes: Array<ReturnType<typeof spawn>>,
  timeoutMs = 5_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    assertRuntimeProcessesAlive(processes, label);
    if (await isListening(target)) {
      return;
    }
    await delay(100);
  }
  assertRuntimeProcessesAlive(processes, label);
  throw new Error(`${label} did not start listening.`);
}

function waitForRuntimeProcessExit(child: ReturnType<typeof spawn>, timeoutMs: number): Promise<boolean> {
  if (!isRuntimeProcessRunning(child)) {
    return Promise.resolve(true);
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (exited: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    child.once('exit', onExit);
  });
}

async function stopRuntimeProcesses(processes?: Array<ReturnType<typeof spawn>>) {
  const liveProcesses = processes?.filter(isRuntimeProcessRunning) || [];
  if (liveProcesses.length === 0) {
    return;
  }

  liveProcesses.forEach((child) => {
    try {
      child.kill('SIGTERM');
    } catch {
      // Process may have exited between filtering and signalling.
    }
  });

  const exited = await Promise.all(
    liveProcesses.map((child) => waitForRuntimeProcessExit(child, RUNTIME_PROCESS_SHUTDOWN_TIMEOUT_MS)),
  );
  const stubbornProcesses = liveProcesses.filter((child, index) => !exited[index] && isRuntimeProcessRunning(child));
  if (stubbornProcesses.length === 0) {
    return;
  }

  console.warn(`[Browser runtime] Force stopping ${stubbornProcesses.length} runtime process(es).`);
  stubbornProcesses.forEach((child) => {
    try {
      child.kill('SIGKILL');
    } catch {
      // Process may have exited before escalation.
    }
  });
  await Promise.all(stubbornProcesses.map((child) => waitForRuntimeProcessExit(child, 500)));
}

function spawnRuntimeProcess(command: string, args: string[], options: { env?: NodeJS.ProcessEnv } = {}) {
  const child = spawn(command, args, {
    env: { ...process.env, ...options.env },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr?.on('data', (chunk) => {
    if (!LOG_RUNTIME_PROCESS_OUTPUT) {
      return;
    }
    const text = String(chunk).trim();
    if (text) {
      console.warn(`[Browser runtime] ${path.basename(command)}: ${text}`);
    }
  });
  child.on('error', (error) => {
    console.warn(`[Browser runtime] ${path.basename(command)} failed:`, error.message);
  });
  return child;
}

function startXvfbProcess(): Promise<{ child: ReturnType<typeof spawn>; display: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('Xvfb', [
      '-displayfd',
      '3',
      '-screen',
      '0',
      '1440x900x24',
      '-ac',
      '-nolisten',
      'tcp',
    ], {
      env: process.env,
      stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
    });

    let settled = false;
    let displayOutput = '';
    const displayPipe = child.stdio[3];
    const finish = (fn: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      void stopRuntimeProcesses([child]);
      finish(() => reject(new Error('Xvfb did not report an available display.')));
    }, 5_000);
    timer.unref?.();

    child.stderr?.on('data', (chunk) => {
      if (!LOG_RUNTIME_PROCESS_OUTPUT) {
        return;
      }
      const text = String(chunk).trim();
      if (text) {
        console.warn(`[Browser runtime] Xvfb: ${text}`);
      }
    });
    child.on('error', (error) => {
      console.warn('[Browser runtime] Xvfb failed:', error.message);
      finish(() => reject(error));
    });
    child.on('exit', (code, signal) => {
      finish(() => reject(new Error(`Xvfb exited before reporting a display (${signal || code}).`)));
    });
    displayPipe?.on('data', (chunk) => {
      displayOutput += String(chunk);
      const match = displayOutput.match(/\d+/);
      if (!match) {
        return;
      }
      finish(() => resolve({ child, display: `:${match[0]}` }));
    });
  });
}

function removeViewerSocketDir(viewer?: Pick<NonNullable<RuntimeHandle['viewer']>, 'socketDir'>): void {
  if (viewer) {
    fs.rmSync(viewer.socketDir, { recursive: true, force: true });
  }
}

/**
 * Starts the display, x11vnc and websockify for one session. Any web page can open a WebSocket
 * to a local port, so x11vnc listens on a private socket file instead of a port, and websockify
 * accepts only the secret origin that this server sends.
 */
async function startVisibleRuntime(): Promise<{
  display: string;
  viewer: NonNullable<RuntimeHandle['viewer']>;
  processes: Array<ReturnType<typeof spawn>>;
}> {
  const processes: Array<ReturnType<typeof spawn>> = [];
  const socketDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudcli-viewer-'));
  const vncSocket = path.join(socketDir, 'vnc.sock');
  const websockifyOrigin = `http://${randomUUID()}.invalid`;

  try {
    const xvfb = await startXvfbProcess();
    const display = xvfb.display;
    processes.push(xvfb.child);
    const websockifyPort = await findAvailablePort();

    assertRuntimeProcessesAlive(processes, 'Xvfb');

    const x11vncBin = resolveX11vncBin();
    if (!x11vncBin) {
      throw new Error('x11vnc is missing.');
    }
    processes.push(spawnRuntimeProcess(x11vncBin, [
      '-display',
      display,
      '-forever',
      '-shared',
      // Both are needed: without the second, x11vnc opens IPv6 port 5900 whenever it is free.
      '-rfbport',
      '0',
      '-rfbportv6',
      '0',
      '-unixsock',
      vncSocket,
      '-nopw',
      '-quiet',
    ], {
      env: getViewerLibraryEnv(),
    }));
    await waitForRuntimeListener({ path: vncSocket }, 'x11vnc', processes);

    if (!isNoVncInstalled()) {
      throw new Error(`noVNC is missing at ${NOVNC_ROOT}.`);
    }
    const websockifyBin = resolveWebsockifyBin();
    if (!websockifyBin) {
      throw new Error('websockify is missing.');
    }
    processes.push(spawnRuntimeProcess(websockifyBin, [
      '--auth-plugin',
      'ExpectOrigin',
      '--auth-source',
      websockifyOrigin,
      '--unix-target',
      vncSocket,
      `127.0.0.1:${websockifyPort}`,
    ]));
    await waitForRuntimeListener({ host: '127.0.0.1', port: websockifyPort }, 'websockify', processes);

    return {
      display,
      viewer: { websockifyPort, websockifyOrigin, socketDir, openViews: 0, lastViewClosedAt: 0 },
      processes,
    };
  } catch (error) {
    await stopRuntimeProcesses(processes);
    removeViewerSocketDir({ socketDir });
    throw error;
  }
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
        const startError = await findBrowserStartError(playwright.firefox, { executablePath: browserExecutable });
        if (startError) {
          throw new Error(describeStartFailure('The co-browse browser (Camoucat)', 'firefox', startError));
        }
      } else {
        reportProgress('Starting Chromium once to check it...');
        const startError = await findBrowserStartError(playwright.chromium, { args: ['--disable-dev-shm-usage'] });
        if (startError) {
          throw new Error(describeStartFailure('Chromium', 'chromium', startError));
        }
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

function publicSession(session: BrowserUseSession): PublicBrowserUseSession {
  const { ownerId: _ownerId, ...publicFields } = session;
  return publicFields;
}

function getSessionViewer(sessionId: string): RuntimeHandle['viewer'] | null {
  const session = sessions.get(sessionId);
  if (!session || session.ownerId !== AGENT_OWNER_ID || session.status !== 'ready') {
    return null;
  }
  return handles.get(sessionId)?.viewer || null;
}

function ownerSessions(ownerId: string): BrowserUseSession[] {
  return [...sessions.values()].filter((session) => session.ownerId === ownerId);
}

async function closeHandle(sessionId: string): Promise<void> {
  const handle = handles.get(sessionId);
  handles.delete(sessionId);
  viewerAccess.revokeSession(sessionId);
  await handle?.context?.close?.().catch(() => undefined);
  await handle?.browser?.close().catch(() => undefined);
  await stopRuntimeProcesses(handle?.processes);
  removeViewerSocketDir(handle?.viewer);
}

async function expireStaleSessions(now = Date.now()): Promise<void> {
  await Promise.all([...sessions.values()].map(async (session) => {
    if (session.status !== 'ready') {
      return;
    }

    // Work in the live view reaches the browser directly, so `updatedAt` does not show it.
    const viewer = handles.get(session.id)?.viewer;
    const lastActiveAt = Math.max(Date.parse(session.updatedAt), viewer?.lastViewClosedAt ?? 0);
    if (viewer?.openViews || !Number.isFinite(lastActiveAt) || now - lastActiveAt <= SESSION_TTL_MS) {
      return;
    }

    await closeHandle(session.id);
    session.status = 'stopped';
    session.updatedAt = new Date(now).toISOString();
    session.lastAction = 'expire';
    session.message = 'Browser session expired after inactivity.';
  }));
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
  session.viewport = page.viewportSize?.() || session.viewport;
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
    const useVisibleBackend = isCoBrowseSelected(settings);
    const coBrowseReady = useVisibleBackend
      && readiness.playwrightInstalled
      && isCoBrowseReady();
    const available = settings.enabled
      && readiness.playwrightInstalled
      && (useVisibleBackend ? coBrowseReady : readiness.chromiumInstalled);

    return {
      enabled: settings.enabled,
      runtime: getBrowserUseRuntime(),
      backend: useVisibleBackend ? 'camoufox-vnc' : 'playwright',
      browserBackend: settings.browserBackend,
      viewerMode: VNC_VIEWER_SUPPORTED ? 'novnc' : 'window',
      available,
      playwrightInstalled: readiness.playwrightInstalled,
      chromiumInstalled: readiness.chromiumInstalled,
      camoufoxInstalled: Boolean(getCoBrowseBrowserExecutable()),
      noVncInstalled: isNoVncInstalled(),
      x11vncInstalled: Boolean(resolveX11vncBin()),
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

  async createAgentSession(options?: { profileName?: string | null }) {
    const settings = readSettings();
    if (!settings.enabled) {
      throw new Error('Browser agent tools are disabled.');
    }

    await expireStaleSessions();
    const profileName = resolveSessionProfileName(settings, options?.profileName);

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
      backend: isCoBrowseSelected(settings) ? 'camoufox-vnc' : 'playwright',
      viewerAvailable: false,
      profileName,
      viewport: { width: 1440, height: 900 },
      cursor: null,
    };

    const activeOwnerSessions = ownerSessions(AGENT_OWNER_ID).filter((item) => item.status === 'ready');
    if (activeOwnerSessions.length >= MAX_SESSIONS_PER_OWNER) {
      throw new Error(`Browser is limited to ${MAX_SESSIONS_PER_OWNER} active agent sessions.`);
    }

    const readiness = getRuntimeReadiness();
    const useVisibleBackend = isCoBrowseSelected(settings);
    const coBrowseReady = useVisibleBackend && isCoBrowseReady();
    if (!settings.enabled || !readiness.playwrightInstalled || !readiness.playwright || (useVisibleBackend ? !coBrowseReady : !readiness.chromiumInstalled)) {
      session.message = getSetupMessage(settings, readiness);
      sessions.set(session.id, session);
      return publicSession(session);
    }

    let browser: any | undefined;
    let context: any | undefined;
    let page: any;
    let viewer: RuntimeHandle['viewer'];
    let processes: RuntimeHandle['processes'] = [];
    const launchOptions: Record<string, unknown> = {
      headless: !useVisibleBackend,
      args: ['--disable-dev-shm-usage'],
    };
    const contextOptions = useVisibleBackend
      ? { viewport: null }
      : {
        viewport: { width: 1440, height: 900 },
        serviceWorkers: 'block',
      };

    try {
      if (useVisibleBackend) {
        const coBrowseExecutable = getCoBrowseBrowserExecutable();
        if (!coBrowseExecutable) {
          throw new Error('The co-browse browser (Camoucat) is not installed.');
        }
        launchOptions.executablePath = coBrowseExecutable;
        launchOptions.args = [];
        session.backend = 'camoufox-vnc';

        if (VNC_VIEWER_SUPPORTED) {
          const runtime = await startVisibleRuntime();
          viewer = runtime.viewer;
          processes = runtime.processes;
          launchOptions.env = {
            ...process.env,
            DISPLAY: runtime.display,
            ...getViewerLibraryEnv(),
          };
          session.viewerAvailable = true;
        } else {
          // Without a VNC pipeline the browser opens as a normal window on the host desktop.
          session.message = 'Browser window is open on the machine running CloudCLI.';
        }
      }

      if (profileName) {
        fs.mkdirSync(PROFILE_ROOT, { recursive: true });
        const browserType = useVisibleBackend ? readiness.playwright.firefox : readiness.playwright.chromium;
        context = await browserType.launchPersistentContext(getProfilePath(profileName), {
          ...launchOptions,
          ...contextOptions,
        });
        page = context.pages()[0] || await context.newPage();
      } else {
        const browserType = useVisibleBackend ? readiness.playwright.firefox : readiness.playwright.chromium;
        browser = await browserType.launch(launchOptions);
        context = await browser.newContext(contextOptions);
        page = await context.newPage();
      }
    } catch (error) {
      await context?.close?.().catch(() => undefined);
      await browser?.close?.().catch(() => undefined);
      await stopRuntimeProcesses(processes);
      removeViewerSocketDir(viewer);
      throw error;
    }
    session.status = 'ready';
    session.message = session.message || 'Browser session is ready.';
    sessions.set(session.id, session);
    handles.set(session.id, { browser, context, page, processes, viewer });
    await captureSession(session, page);
    return publicSession(session);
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
      await expireStaleSessions();

      const session = sessions.get(sessionId);
      if (!session || session.ownerId !== AGENT_OWNER_ID) {
        throw new Error('Browser session not found.');
      }

      if (session.status !== 'ready') {
        throw new Error(session.message || 'Browser session is not available.');
      }

      const handle = handles.get(sessionId);
      if (!handle?.page) {
        throw new Error('Browser runtime handle is not available.');
      }

      await navigateLocked(session, handle, rawUrl);
      await captureSession(session, handle.page);
      return publicSession(session);
    });
  },

  async agentSnapshot(sessionId: string) {
    return withSessionLock(sessionId, async () => {
      const session = await this.getAgentSession(sessionId);
      const handle = handles.get(sessionId);
      if (!handle?.page) {
        throw new Error('Browser runtime handle is not available.');
      }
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
      const session = await this.getAgentSession(sessionId);
      const handle = handles.get(sessionId);
      if (!handle?.page) {
        throw new Error('Browser runtime handle is not available.');
      }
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
      const session = await this.getAgentSession(sessionId);
      const handle = handles.get(sessionId);
      if (!handle?.page) {
        throw new Error('Browser runtime handle is not available.');
      }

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
      const session = await this.getAgentSession(sessionId);
      const handle = handles.get(sessionId);
      if (!handle?.page) {
        throw new Error('Browser runtime handle is not available.');
      }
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
      const session = await this.getAgentSession(sessionId);
      const handle = handles.get(sessionId);
      if (!handle?.page) {
        throw new Error('Browser runtime handle is not available.');
      }
      await handle.page.keyboard.press(key);
      session.lastAction = `press_key:${key}`;
      await captureSession(session, handle.page);
      return publicSession(session);
    });
  },

  async agentSelectOption(sessionId: string, selector: string, values: string[]) {
    return withSessionLock(sessionId, async () => {
      const session = await this.getAgentSession(sessionId);
      const handle = handles.get(sessionId);
      if (!handle?.page) {
        throw new Error('Browser runtime handle is not available.');
      }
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
      const session = await this.getAgentSession(sessionId);
      const handle = handles.get(sessionId);
      if (!handle?.page) {
        throw new Error('Browser runtime handle is not available.');
      }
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
      const session = await this.getAgentSession(sessionId);
      const handle = handles.get(sessionId);
      if (!handle?.page) {
        throw new Error('Browser runtime handle is not available.');
      }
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
      const session = await this.getAgentSession(sessionId);
      const handle = handles.get(sessionId);
      if (!handle?.context || !handle?.page) {
        throw new Error('Browser runtime handle is not available.');
      }
      const action = input.action || 'list';
      if (action === 'new') {
        const page = await handle.context.newPage();
        const newHandle = { ...handle, page };
        handles.set(sessionId, newHandle);
        if (input.url) {
          // Not agentNavigate: it would wait on the session lock this call already holds.
          await navigateLocked(session, newHandle, input.url);
        }
      } else if (action === 'select') {
        const page = handle.context.pages()[input.index || 0];
        if (!page) {
          throw new Error('Tab not found.');
        }
        handles.set(sessionId, { ...handle, page });
      } else if (action === 'close') {
        const pages = handle.context.pages();
        const page = pages[input.index ?? pages.indexOf(handle.page)];
        if (!page) {
          throw new Error('Tab not found.');
        }
        await page.close();
        handles.set(sessionId, { ...handle, page: handle.context.pages()[0] || await handle.context.newPage() });
      }
      const updatedHandle = handles.get(sessionId);
      await captureSession(session, updatedHandle?.page || handle.page);
      return {
        session: publicSession(session),
        tabs: handle.context.pages().map((page: any, index: number) => ({
          index,
          url: page.url(),
          active: page === (updatedHandle?.page || handle.page),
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
      const session = sessions.get(sessionId);
      if (!session || session.ownerId !== AGENT_OWNER_ID) {
        throw new Error('Browser session not found.');
      }
      if (session.status !== 'ready') {
        throw new Error(session.message || 'Browser session is not available.');
      }
      const handle = handles.get(sessionId);
      if (!handle?.page) {
        throw new Error('Browser runtime handle is not available.');
      }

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

  async stopSession(sessionId: string) {
    const session = sessions.get(sessionId);
    if (!session || session.ownerId !== AGENT_OWNER_ID) {
      return { stopped: false };
    }

    await closeHandle(sessionId);

    session.status = 'stopped';
    session.updatedAt = new Date().toISOString();
    session.lastAction = 'stop';
    session.message = 'Browser session stopped. Create a new session to continue browsing.';
    return { stopped: true, session: publicSession(session) };
  },

  async deleteSession(sessionId: string) {
    const session = sessions.get(sessionId);
    if (!session || session.ownerId !== AGENT_OWNER_ID) {
      return { deleted: false };
    }

    await closeHandle(sessionId);
    sessions.delete(sessionId);
    return { deleted: true, sessionId };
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
    handleViewerWebSocket(clientWs, pathname, getSessionViewer);
  },

  async agentStopSession(sessionId: string) {
    await this.getAgentSession(sessionId);
    return this.stopSession(sessionId);
  },

  async stopAllSessions() {
    await Promise.all([...sessions.keys()].map(async (sessionId) => {
      await closeHandle(sessionId);
      const session = sessions.get(sessionId);
      if (session) {
        session.status = 'stopped';
        session.updatedAt = new Date().toISOString();
        session.lastAction = 'shutdown';
        session.message = 'Browser session stopped during server shutdown.';
      }
    }));
  },
};

process.once('beforeExit', () => {
  void browserUseService.stopAllSessions();
});
