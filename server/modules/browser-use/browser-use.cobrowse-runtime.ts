import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { IS_PLATFORM } from '@/shared/utils.js';

/**
 * Everything the co-browse engine needs on the machine besides Playwright: where its parts
 * live, how they are found, and how "Install Runtime" installs them on a self-hosted machine.
 *
 * The co-browse browser is Camoucat (named Camoufox until December 2026). On Linux it runs on
 * a virtual display (Xvfb) that x11vnc, websockify and noVNC show in the app; on macOS and
 * Windows it opens as a normal window, so only the browser itself is needed there.
 *
 * Hosted environments get all of this from their image, which names the paths in environment
 * variables. Nothing is installed from here in that case.
 */

// The versions below were started and driven together for real on 2026-12-29: change them
// together. Camoucat 159.0-beta.48 works with Playwright 1.61.1 and 1.62.1 and fails with
// 1.66.1 (pages open, then every read of the page fails). Its Python package asks for
// Playwright below 1.63. Each release of the Python package installs one browser build, so
// those two are a pair as well.
const COBROWSE_PLAYWRIGHT_VERSION = '1.61.1';
const COBROWSE_PLAYWRIGHT_BELOW = { major: 1, minor: 63 };
const CAMOUCAT_PACKAGE_VERSION = '0.5.12';
const CAMOUCAT_BUILD = '159.0-beta.48';
const WEBSOCKIFY_VERSION = '0.13.0';
// noVNC is served to the user's own browser, so it is taken at one release, checked by commit.
const NOVNC_TAG = 'v1.7.0';
const NOVNC_COMMIT = '63107bd06d9e1f6136ff21aeda8cd62cbf0d433e';

const IS_WINDOWS = process.platform === 'win32';
const RUNTIME_ROOT = process.env.CLOUDCLI_BROWSER_USE_RUNTIME_ROOT
  || (IS_PLATFORM
    ? '/opt/claudecodeui/.runtime-browser'
    : path.join(os.homedir(), '.cloudcli', 'browser-use', 'runtime'));
// A Python environment of our own: system Python on current Linux and macOS refuses
// packages installed straight into it, and this one can be deleted without side effects.
const PYTHON_ENV_ROOT = path.join(RUNTIME_ROOT, 'python');
const BROWSER_LOOKUP_CACHE_TTL_MS = 30_000;
const CAMOUCAT_DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;

// The program file inside one Camoucat build folder. Linux is checked on a real install;
// the macOS and Windows names come from Camoucat's own launcher.
const CAMOUCAT_BINARY_CANDIDATES = IS_WINDOWS
  ? ['camoucat.exe']
  : process.platform === 'darwin'
    ? ['Camoucat.app/Contents/MacOS/camoucat', 'camoucat']
    : ['camoucat-bin'];

type InstallCommandOptions = { env?: NodeJS.ProcessEnv; timeoutMs?: number };
type InstallCommandRunner = (command: string, args: string[], options?: InstallCommandOptions) => Promise<void>;

let browserLookupCache: { value: string | null; updatedAt: number } | null = null;

/** Used by browser-use.service.ts to start the viewer and to report whether it is installed. */
export const NOVNC_ROOT = process.env.CLOUDCLI_BROWSER_USE_NOVNC_ROOT || path.join(RUNTIME_ROOT, 'novnc');

function pythonEnvProgram(name: string): string {
  return IS_WINDOWS
    ? path.join(PYTHON_ENV_ROOT, 'Scripts', `${name}.exe`)
    : path.join(PYTHON_ENV_ROOT, 'bin', name);
}

/** Looks a program up on PATH without starting it. */
function findProgramOnPath(name: string): string | null {
  const extensions = IS_WINDOWS ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : [''];
  for (const directory of (process.env.PATH || '').split(path.delimiter)) {
    if (!directory) continue;
    for (const extension of extensions) {
      const candidate = path.join(directory, `${name}${extension}`);
      try {
        if (fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // Not in this directory.
      }
    }
  }
  return null;
}

function firstExisting(candidates: Array<string | null | undefined>): string | null {
  return candidates.find((candidate): candidate is string => Boolean(candidate && fs.existsSync(candidate))) || null;
}

/** Used by browser-use.service.ts to start x11vnc and to report whether it is installed. */
export function resolveX11vncBin(): string | null {
  return firstExisting([
    process.env.CLOUDCLI_BROWSER_USE_X11VNC_BIN,
    findProgramOnPath('x11vnc'),
  ]);
}

/** Used by browser-use.service.ts to start websockify, which carries the viewer's connection. */
export function resolveWebsockifyBin(): string | null {
  return firstExisting([
    pythonEnvProgram('websockify'),
    path.join(os.homedir(), '.local', 'bin', 'websockify'),
    findProgramOnPath('websockify'),
  ]);
}

/** Used by browser-use.service.ts for its status and setup message. */
export function isNoVncInstalled(): boolean {
  return fs.existsSync(path.join(NOVNC_ROOT, 'vnc.html'));
}

/**
 * The programs the Linux viewer needs that are not there, by the name a person would
 * recognise. Empty on macOS and Windows, where the browser opens as a normal window.
 * Used by browser-use.service.ts to decide whether co-browse is ready and what to say if not.
 */
export function listMissingViewerParts(): string[] {
  if (process.platform !== 'linux') {
    return [];
  }
  const missing: string[] = [];
  if (!findProgramOnPath('Xvfb')) missing.push('Xvfb');
  if (!resolveX11vncBin()) missing.push('x11vnc');
  if (!resolveWebsockifyBin()) missing.push('websockify');
  if (!isNoVncInstalled()) missing.push('noVNC');
  return missing;
}

function findBinary(location: string, candidates: string[]): string | null {
  if (!fs.statSync(location).isDirectory()) {
    return location;
  }
  return firstExisting(candidates.map((candidate) => path.join(location, candidate)));
}

/**
 * Camoucat keeps every installed build in its own folder, `<install dir>/browsers/<source>/
 * <build>-<checksum>`. Returns the program file of the wanted build, or of the build
 * installed last when no build is named. The folders are read directly: asking Camoucat's
 * launcher for the path would download a browser when none is installed.
 */
function findCamoucatBinary(installDir: string, wantedBuild?: string): string | null {
  const browsersDir = path.join(installDir, 'browsers');
  let newest: { executablePath: string; modifiedAt: number } | null = null;
  try {
    for (const source of fs.readdirSync(browsersDir)) {
      const sourceDir = path.join(browsersDir, source);
      if (!fs.statSync(sourceDir).isDirectory()) continue;
      for (const build of fs.readdirSync(sourceDir)) {
        if (wantedBuild && !build.startsWith(`${wantedBuild}-`)) continue;
        const buildDir = path.join(sourceDir, build);
        if (!fs.statSync(buildDir).isDirectory()) continue;
        const executablePath = findBinary(buildDir, CAMOUCAT_BINARY_CANDIDATES);
        if (!executablePath) continue;
        const modifiedAt = fs.statSync(buildDir).mtimeMs;
        if (!newest || modifiedAt > newest.modifiedAt) {
          newest = { executablePath, modifiedAt };
        }
      }
    }
  } catch {
    return null;
  }
  return newest?.executablePath ?? null;
}

/** Asks one Camoucat launcher where it keeps its browsers. This does not download anything. */
function readCamoucatInstallDir(launcher: string): string | null {
  try {
    const installDir = execFileSync(launcher, ['path'], {
      encoding: 'utf8',
      env: { ...process.env, DO_NOT_TRACK: '1' },
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return installDir && fs.existsSync(installDir) ? installDir : null;
  } catch {
    return null;
  }
}

function lookUpCoBrowseBrowser(): string | null {
  // Hosted environments name the program file of the build their image installed.
  const configured = process.env.CLOUDCLI_BROWSER_USE_CAMOUCAT_EXECUTABLE;
  if (configured && fs.existsSync(configured)) {
    return findBinary(configured, CAMOUCAT_BINARY_CANDIDATES);
  }

  const launchers = [
    // Installed by "Install Runtime" on a self-hosted machine.
    pythonEnvProgram('camoucat'),
    // Installed by hand with pip, or with pipx (found on PATH).
    path.join(os.homedir(), '.local', 'bin', 'camoucat'),
    findProgramOnPath('camoucat'),
  ];
  for (const launcher of launchers) {
    if (!launcher || !fs.existsSync(launcher)) continue;
    const installDir = readCamoucatInstallDir(launcher);
    const executablePath = installDir
      ? findCamoucatBinary(installDir, CAMOUCAT_BUILD) || findCamoucatBinary(installDir)
      : null;
    if (executablePath) {
      return executablePath;
    }
  }
  return null;
}

/**
 * The co-browse browser's program file, or null when it is not installed. Looked up at most
 * every 30 seconds, because a lookup starts a Python command. Used by browser-use.service.ts
 * to launch co-browse sessions and to report readiness.
 */
export function getCoBrowseBrowserExecutable(): string | null {
  const now = Date.now();
  if (browserLookupCache && now - browserLookupCache.updatedAt < BROWSER_LOOKUP_CACHE_TTL_MS) {
    return browserLookupCache.value;
  }
  const value = lookUpCoBrowseBrowser();
  browserLookupCache = { value, updatedAt: now };
  return value;
}

/** Used by browser-use.service.ts around an install, so the next lookup reads the disk again. */
export function forgetCoBrowseBrowserLookup(): void {
  browserLookupCache = null;
}

/**
 * The Playwright package "Install Runtime" should install. A hosted image names the version
 * it was built and tested with. A self-hosted machine gets the version tested with Camoucat
 * when co-browse is the chosen engine, and otherwise whatever is current. Used by
 * browser-use.service.ts.
 */
export function getPlaywrightPackageToInstall(coBrowseSelected: boolean): string {
  if (IS_PLATFORM) {
    const imageVersion = process.env.BROWSER_PLAYWRIGHT_VERSION || '';
    return /^\d+\.\d+\.\d+$/.test(imageVersion) ? `playwright@${imageVersion}` : 'playwright';
  }
  return coBrowseSelected ? `playwright@${COBROWSE_PLAYWRIGHT_VERSION}` : 'playwright';
}

/**
 * True when the installed Playwright is too new for the Camoucat build this version installs.
 * Only a self-hosted machine is judged: a hosted image chooses its own pair of versions and
 * starts the browser for real when it is built. Used by browser-use.service.ts.
 */
export function isPlaywrightTooNewForCoBrowse(playwrightVersion: string | null): boolean {
  if (IS_PLATFORM || !playwrightVersion) {
    return false;
  }
  const [major, minor] = playwrightVersion.split('.').map((part) => Number.parseInt(part, 10));
  if (!Number.isFinite(major) || !Number.isFinite(minor)) {
    return false;
  }
  return major > COBROWSE_PLAYWRIGHT_BELOW.major
    || (major === COBROWSE_PLAYWRIGHT_BELOW.major && minor >= COBROWSE_PLAYWRIGHT_BELOW.minor);
}

/** The sentence shown when {@link isPlaywrightTooNewForCoBrowse} is true. Used by browser-use.service.ts. */
export function describePlaywrightMismatch(playwrightVersion: string): string {
  return `Co-browse needs Playwright below ${COBROWSE_PLAYWRIGHT_BELOW.major}.${COBROWSE_PLAYWRIGHT_BELOW.minor}, and this machine has ${playwrightVersion}. Press Install Runtime to switch to ${COBROWSE_PLAYWRIGHT_VERSION}.`;
}

/**
 * How this process can run a command as administrator without anyone typing a password:
 * an empty prefix when it already is root, `sudo -n` when sudo needs no password, and null
 * when neither holds. Used by browser-use.service.ts before it asks Playwright to install
 * system packages, which would otherwise stop at a password prompt nobody can answer.
 */
export function getAdminCommandPrefix(): string[] | null {
  if (IS_WINDOWS) {
    return null;
  }
  if (process.getuid?.() === 0) {
    return [];
  }
  try {
    execFileSync('sudo', ['-n', 'true'], { stdio: 'ignore' });
    return ['sudo', '-n'];
  } catch {
    return null;
  }
}

/** The package-manager command that installs the virtual display and its VNC server. */
function getDisplayPackagesCommand(): string[] | null {
  if (findProgramOnPath('apt-get')) {
    return ['apt-get', 'install', '-y', '--no-install-recommends', 'xvfb', 'x11vnc'];
  }
  if (findProgramOnPath('dnf')) {
    return ['dnf', 'install', '-y', 'xorg-x11-server-Xvfb', 'x11vnc'];
  }
  if (findProgramOnPath('pacman')) {
    return ['pacman', '-S', '--noconfirm', '--needed', 'xorg-server-xvfb', 'x11vnc'];
  }
  return null;
}

function findPython(): string | null {
  for (const candidate of IS_WINDOWS ? ['python', 'python3', 'py'] : ['python3', 'python']) {
    try {
      // Debian and Ubuntu ship Python without these two modules unless python3-venv is installed.
      execFileSync(candidate, ['-c', 'import venv, ensurepip'], { stdio: 'ignore' });
      return candidate;
    } catch {
      // Try the next name.
    }
  }
  return null;
}

async function installCamoucat(run: InstallCommandRunner, report: (message: string) => void): Promise<string> {
  const python = pythonEnvProgram('python');
  if (!fs.existsSync(python)) {
    const systemPython = findPython();
    if (!systemPython) {
      throw new Error(
        'Co-browse needs Python 3 with its venv module. Install it on the machine where CloudCLI runs '
        + '(on Debian or Ubuntu: `sudo apt-get install -y python3 python3-venv`), then press Install Runtime again.',
      );
    }
    report('Preparing a Python environment for the co-browse browser...');
    fs.mkdirSync(RUNTIME_ROOT, { recursive: true });
    await run(systemPython, ['-m', 'venv', PYTHON_ENV_ROOT]);
  }

  report('Installing the co-browse browser launcher...');
  const packages = [`camoucat==${CAMOUCAT_PACKAGE_VERSION}`];
  if (process.platform === 'linux') {
    packages.push(`websockify==${WEBSOCKIFY_VERSION}`);
  }
  await run(python, ['-m', 'pip', 'install', '--disable-pip-version-check', ...packages]);

  const launcher = pythonEnvProgram('camoucat');
  const findInstalledBuild = () => {
    const installDir = readCamoucatInstallDir(launcher);
    return installDir ? findCamoucatBinary(installDir, CAMOUCAT_BUILD) : null;
  };

  let executablePath = findInstalledBuild();
  if (!executablePath) {
    report('Downloading the co-browse browser (Camoucat, about 1.3 GB)...');
    await run(launcher, ['fetch'], {
      env: { DO_NOT_TRACK: '1' },
      timeoutMs: CAMOUCAT_DOWNLOAD_TIMEOUT_MS,
    });
    executablePath = findInstalledBuild();
  }
  if (!executablePath) {
    throw new Error(
      `Camoucat ${CAMOUCAT_PACKAGE_VERSION} did not install browser build ${CAMOUCAT_BUILD}. `
      + 'The package version and the build are a pair in browser-use.cobrowse-runtime.ts.',
    );
  }

  // Camoucat ships complete Mac, Windows and Linux font sets, about 2.2 GB of its 2.6 GB, so
  // that it can pose as another operating system. CloudCLI starts the browser directly and it
  // presents itself as what it is, with the machine's own fonts: on Linux pages rendered byte
  // for byte the same with and without the folder (checked 2026-12-29). macOS and Windows
  // were not checked, so the folder stays there.
  const fontsDir = path.join(path.dirname(executablePath), 'fonts');
  if (
    process.platform === 'linux'
    && process.env.CLOUDCLI_BROWSER_USE_KEEP_CAMOUCAT_FONTS !== 'true'
    && fs.existsSync(fontsDir)
  ) {
    fs.rmSync(fontsDir, { recursive: true, force: true });
  }
  return executablePath;
}

async function installNoVnc(run: InstallCommandRunner, report: (message: string) => void): Promise<void> {
  const readCommit = () => {
    try {
      return execFileSync('git', ['-C', NOVNC_ROOT, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      return null;
    }
  };

  if (isNoVncInstalled() && readCommit() === NOVNC_COMMIT) {
    return;
  }

  report('Installing the browser viewer (noVNC)...');
  fs.rmSync(NOVNC_ROOT, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(NOVNC_ROOT), { recursive: true });
  await run('git', [
    'clone', '--depth=1', '--branch', NOVNC_TAG, '--recurse-submodules',
    'https://github.com/novnc/noVNC.git', NOVNC_ROOT,
  ]);

  const installedCommit = readCommit();
  if (installedCommit !== NOVNC_COMMIT || !isNoVncInstalled()) {
    fs.rmSync(NOVNC_ROOT, { recursive: true, force: true });
    throw new Error(
      `noVNC ${NOVNC_TAG} is at commit ${installedCommit}, expected ${NOVNC_COMMIT}. `
      + 'The tag and the commit are a pair in browser-use.cobrowse-runtime.ts.',
    );
  }
}

async function installDisplayPrograms(run: InstallCommandRunner, report: (message: string) => void): Promise<void> {
  const isMissing = () => !findProgramOnPath('Xvfb') || !resolveX11vncBin();
  if (!isMissing()) {
    return;
  }

  const packagesCommand = getDisplayPackagesCommand();
  const adminPrefix = getAdminCommandPrefix();
  if (packagesCommand && adminPrefix) {
    report('Installing the virtual display (Xvfb and x11vnc)...');
    const [command, ...args] = [...adminPrefix, ...packagesCommand];
    try {
      await run(command, args);
    } catch (error) {
      if (packagesCommand[0] !== 'apt-get') {
        throw error;
      }
      // A machine that has never refreshed its package index does not know the packages yet.
      const [updateCommand, ...updateArgs] = [...adminPrefix, 'apt-get', 'update'];
      await run(updateCommand, updateArgs);
      await run(command, args);
    }
  }

  if (isMissing()) {
    const manualCommand = packagesCommand
      ? `\`sudo ${packagesCommand.join(' ')}\``
      : 'your package manager (the packages are usually named xvfb and x11vnc)';
    throw new Error(
      'Co-browse shows the browser on a virtual display, which needs Xvfb and x11vnc. '
      + `Installing them requires administrator privileges: run ${manualCommand} on the machine where CloudCLI runs, `
      + 'then press Install Runtime again.',
    );
  }
}

/**
 * Installs what co-browse needs on a self-hosted machine and returns the browser's program
 * file. Every step looks at what is already there first, so pressing "Install Runtime" again
 * only does what is still missing. Called by browser-use.service.ts as part of its runtime
 * install, with its own command runner (so the timeout and error text are the same) and a
 * callback for the progress line the settings page shows.
 *
 * A hosted environment must not call this: its image installs the same parts.
 */
export async function installCoBrowseRuntime(
  run: InstallCommandRunner,
  report: (message: string) => void,
): Promise<string> {
  const executablePath = await installCamoucat(run, report);
  if (process.platform === 'linux') {
    await installNoVnc(run, report);
    await installDisplayPrograms(run, report);
  }
  forgetCoBrowseBrowserLookup();
  return executablePath;
}
