import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// The module reads its paths and the hosted/self-hosted switch when it is loaded, so the
// environment is prepared first: a self-hosted machine whose home, runtime folder and PATH
// are all inside one temporary folder.
const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-use-cobrowse-'));
const runtimeRoot = path.join(testRoot, 'runtime');
const fakeBin = path.join(testRoot, 'bin');
const camoucatHome = path.join(testRoot, 'camoucat-cache');
const savedEnv = { ...process.env };

fs.mkdirSync(fakeBin, { recursive: true });
process.env.VITE_IS_PLATFORM = 'false';
process.env.HOME = path.join(testRoot, 'home');
process.env.CLOUDCLI_BROWSER_USE_RUNTIME_ROOT = runtimeRoot;
delete process.env.CLOUDCLI_BROWSER_USE_NOVNC_ROOT;
delete process.env.CLOUDCLI_BROWSER_USE_X11VNC_BIN;
delete process.env.CLOUDCLI_BROWSER_USE_CAMOUCAT_EXECUTABLE;
delete process.env.CLOUDCLI_BROWSER_USE_KEEP_CAMOUCAT_FONTS;
delete process.env.BROWSER_PLAYWRIGHT_VERSION;

const {
  describePlaywrightMismatch,
  forgetCoBrowseBrowserLookup,
  getCoBrowseBrowserExecutable,
  getPlaywrightPackageToInstall,
  installCoBrowseRuntime,
  isPlaywrightTooNewForCoBrowse,
  listMissingViewerParts,
  NOVNC_ROOT,
} = await import('@/modules/browser-use/browser-use.cobrowse-runtime.js');

const PINNED_BUILD_DIR = '159.0-beta.48-712e6b1c';
const PINNED_NOVNC_COMMIT = '63107bd06d9e1f6136ff21aeda8cd62cbf0d433e';
const LINUX_ONLY = { skip: process.platform !== 'linux' };
// Root installs system packages itself, so it never meets the questions about sudo.
const LINUX_WITHOUT_ROOT = { skip: process.platform !== 'linux' || process.getuid?.() === 0 };
const launcher = path.join(runtimeRoot, 'python', 'bin', 'camoucat');
const pythonInEnv = path.join(runtimeRoot, 'python', 'bin', 'python');

function writeProgram(file: string, script = ''): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
}

function linkRealProgram(name: string): void {
  const realPath = (savedEnv.PATH || '').split(path.delimiter)
    .map((directory) => path.join(directory, name))
    .find((candidate) => fs.existsSync(candidate));
  assert.ok(realPath, `${name} is needed to run this test`);
  fs.symlinkSync(realPath, path.join(fakeBin, name));
}

function writeBuild(buildDir = PINNED_BUILD_DIR, withFonts = true): string {
  const dir = path.join(camoucatHome, 'browsers', 'official', buildDir);
  writeProgram(path.join(dir, 'camoucat-bin'));
  if (withFonts) {
    fs.mkdirSync(path.join(dir, 'fonts', 'macos'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'fonts', 'macos', 'Helvetica.ttc'), 'font\n');
  }
  return path.join(dir, 'camoucat-bin');
}

/**
 * Stands in for the commands "Install Runtime" starts. It records each one and leaves behind
 * what the real command would: a Python environment with the Camoucat launcher, a downloaded
 * browser build, a noVNC checkout.
 */
function createRecordingRunner(options: { fetchedBuildDir?: string | null; clonedCommit?: string } = {}) {
  const calls: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv; timeoutMs?: number }> = [];
  const run = async (command: string, args: string[], runOptions: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}) => {
    calls.push({ command, args, ...runOptions });
    if (args[0] === '-m' && args[1] === 'venv') {
      writeProgram(pythonInEnv);
      // `camoucat path` prints the folder Camoucat keeps its browsers in.
      writeProgram(launcher, `[ "$1" = path ] && echo "${camoucatHome}"`);
    }
    if (args.includes('pip') && args.some((arg) => arg.startsWith('websockify=='))) {
      writeProgram(path.join(runtimeRoot, 'python', 'bin', 'websockify'));
    }
    if (command === launcher && args[0] === 'fetch' && options.fetchedBuildDir !== null) {
      writeBuild(options.fetchedBuildDir || PINNED_BUILD_DIR);
    }
    if (command === 'git' && args[0] === 'clone') {
      fs.mkdirSync(path.join(NOVNC_ROOT, '.git'), { recursive: true });
      fs.writeFileSync(path.join(NOVNC_ROOT, '.git', 'commit'), `${options.clonedCommit || PINNED_NOVNC_COMMIT}\n`);
      fs.writeFileSync(path.join(NOVNC_ROOT, 'vnc.html'), '');
    }
  };
  return { run, calls, describe: () => calls.map((call) => `${path.basename(call.command)} ${call.args.join(' ')}`) };
}

function resetMachine(): void {
  fs.rmSync(runtimeRoot, { recursive: true, force: true });
  fs.rmSync(camoucatHome, { recursive: true, force: true });
  fs.rmSync(fakeBin, { recursive: true, force: true });
  fs.mkdirSync(fakeBin, { recursive: true });
  delete process.env.CLOUDCLI_BROWSER_USE_KEEP_CAMOUCAT_FONTS;
  delete process.env.CLOUDCLI_BROWSER_USE_CAMOUCAT_EXECUTABLE;
  // Only what the test puts in this folder exists on the machine.
  process.env.PATH = fakeBin;
  linkRealProgram('sh');
  linkRealProgram('python3');
  linkRealProgram('cat');
  // Stands in for git: reports the commit the recording runner "cloned".
  writeProgram(path.join(fakeBin, 'git'), 'cat "$2/.git/commit"');
  forgetCoBrowseBrowserLookup();
}

function addDisplayPrograms(): void {
  writeProgram(path.join(fakeBin, 'Xvfb'));
  writeProgram(path.join(fakeBin, 'x11vnc'));
}

test.after(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
  fs.rmSync(testRoot, { recursive: true, force: true });
});

test('Playwright from 1.63 on is too new for the pinned co-browse browser', () => {
  assert.equal(isPlaywrightTooNewForCoBrowse('1.61.1'), false);
  assert.equal(isPlaywrightTooNewForCoBrowse('1.62.1'), false);
  assert.equal(isPlaywrightTooNewForCoBrowse('1.63.0'), true);
  assert.equal(isPlaywrightTooNewForCoBrowse('1.66.1'), true);
  assert.equal(isPlaywrightTooNewForCoBrowse('2.0.0'), true);
  assert.equal(isPlaywrightTooNewForCoBrowse(null), false);
  assert.equal(isPlaywrightTooNewForCoBrowse('not-a-version'), false);
  assert.match(describePlaywrightMismatch('1.66.1'), /below 1\.63, and this machine has 1\.66\.1.*switch to 1\.61\.1/);
});

test('a self-hosted machine pins Playwright only when co-browse is the chosen engine', () => {
  assert.equal(getPlaywrightPackageToInstall(true), 'playwright@1.61.1');
  assert.equal(getPlaywrightPackageToInstall(false), 'playwright');
});

test('a program file named by the environment is used as the co-browse browser', LINUX_ONLY, () => {
  resetMachine();
  const programFile = writeBuild();
  process.env.CLOUDCLI_BROWSER_USE_CAMOUCAT_EXECUTABLE = programFile;
  assert.equal(getCoBrowseBrowserExecutable(), programFile);

  // The folder of a build works as well.
  forgetCoBrowseBrowserLookup();
  process.env.CLOUDCLI_BROWSER_USE_CAMOUCAT_EXECUTABLE = path.dirname(programFile);
  assert.equal(getCoBrowseBrowserExecutable(), programFile);
});

test('nothing installed means no co-browse browser, and nothing is downloaded to find out', LINUX_ONLY, () => {
  resetMachine();
  assert.equal(getCoBrowseBrowserExecutable(), null);
  assert.equal(fs.existsSync(camoucatHome), false);
});

test('the pinned build is preferred over a newer one beside it', LINUX_ONLY, () => {
  resetMachine();
  writeProgram(launcher, `[ "$1" = path ] && echo "${camoucatHome}"`);
  const pinned = writeBuild();
  const newer = writeBuild('159.0-beta.54-0a1b2c3d');
  fs.utimesSync(path.dirname(newer), new Date(), new Date(Date.now() + 60_000));
  assert.equal(getCoBrowseBrowserExecutable(), pinned);
});

test('a build installed by hand is used when the pinned one is not there', LINUX_ONLY, () => {
  resetMachine();
  writeProgram(launcher, `[ "$1" = path ] && echo "${camoucatHome}"`);
  const other = writeBuild('159.0-beta.54-0a1b2c3d');
  assert.equal(getCoBrowseBrowserExecutable(), other);
});

test('the viewer needs Xvfb, x11vnc, websockify and noVNC', LINUX_ONLY, () => {
  resetMachine();
  assert.deepEqual(listMissingViewerParts(), ['Xvfb', 'x11vnc', 'websockify', 'noVNC']);

  addDisplayPrograms();
  writeProgram(path.join(runtimeRoot, 'python', 'bin', 'websockify'));
  fs.mkdirSync(NOVNC_ROOT, { recursive: true });
  fs.writeFileSync(path.join(NOVNC_ROOT, 'vnc.html'), '');
  assert.deepEqual(listMissingViewerParts(), []);
});

test('Install Runtime installs the browser and the viewer, each at its pinned version', LINUX_ONLY, async () => {
  resetMachine();
  addDisplayPrograms();
  const runner = createRecordingRunner();
  const progress: string[] = [];

  const programFile = await installCoBrowseRuntime(runner.run, (message) => progress.push(message));

  assert.equal(programFile, path.join(camoucatHome, 'browsers', 'official', PINNED_BUILD_DIR, 'camoucat-bin'));
  assert.deepEqual(runner.describe(), [
    `python3 -m venv ${path.join(runtimeRoot, 'python')}`,
    'python -m pip install --disable-pip-version-check camoucat==0.5.12 websockify==0.13.0',
    'camoucat fetch',
    `git clone --depth=1 --branch v1.7.0 --recurse-submodules https://github.com/novnc/noVNC.git ${NOVNC_ROOT}`,
  ]);

  const fetch = runner.calls.find((call) => call.args[0] === 'fetch');
  assert.equal(fetch?.env?.DO_NOT_TRACK, '1');
  // The download is 1.3 GB: it gets more time than the other commands.
  assert.equal(fetch?.timeoutMs, 30 * 60 * 1000);

  // The fonts Camoucat ships for posing as another system are removed; the browser stays.
  assert.equal(fs.existsSync(path.join(path.dirname(programFile), 'fonts')), false);
  assert.equal(fs.existsSync(programFile), true);
  assert.equal(getCoBrowseBrowserExecutable(), programFile);
  assert.match(progress.join('\n'), /Downloading the co-browse browser/);
});

test('pressing Install Runtime again downloads nothing a second time', LINUX_ONLY, async () => {
  resetMachine();
  addDisplayPrograms();
  await installCoBrowseRuntime(createRecordingRunner().run, () => undefined);

  const again = createRecordingRunner();
  await installCoBrowseRuntime(again.run, () => undefined);

  assert.deepEqual(again.describe(), [
    'python -m pip install --disable-pip-version-check camoucat==0.5.12 websockify==0.13.0',
  ]);
});

test('CLOUDCLI_BROWSER_USE_KEEP_CAMOUCAT_FONTS=true keeps the fonts', LINUX_ONLY, async () => {
  resetMachine();
  addDisplayPrograms();
  process.env.CLOUDCLI_BROWSER_USE_KEEP_CAMOUCAT_FONTS = 'true';

  const programFile = await installCoBrowseRuntime(createRecordingRunner().run, () => undefined);

  assert.equal(fs.existsSync(path.join(path.dirname(programFile), 'fonts', 'macos', 'Helvetica.ttc')), true);
});

test('a download that brings another build stops the install and names the pair', LINUX_ONLY, async () => {
  resetMachine();
  addDisplayPrograms();
  await assert.rejects(
    installCoBrowseRuntime(createRecordingRunner({ fetchedBuildDir: '159.0-beta.54-0a1b2c3d' }).run, () => undefined),
    /did not install browser build 159\.0-beta\.48/,
  );
});

test('a noVNC tag that no longer points at the pinned commit stops the install', LINUX_ONLY, async () => {
  resetMachine();
  addDisplayPrograms();
  await assert.rejects(
    installCoBrowseRuntime(createRecordingRunner({ clonedCommit: 'moved-tag-commit' }).run, () => undefined),
    /noVNC v1\.7\.0 is at commit moved-tag-commit, expected 63107bd0/,
  );
  assert.equal(fs.existsSync(NOVNC_ROOT), false);
});

test('without administrator rights the missing display programs are named with the command to run', LINUX_WITHOUT_ROOT, async () => {
  resetMachine();
  // The machine has apt, and no sudo that works without a password.
  writeProgram(path.join(fakeBin, 'apt-get'));
  writeProgram(path.join(fakeBin, 'sudo'), 'exit 1');
  const runner = createRecordingRunner();

  await assert.rejects(
    installCoBrowseRuntime(runner.run, () => undefined),
    /needs Xvfb and x11vnc\..*run `sudo apt-get install -y --no-install-recommends xvfb x11vnc`.*press Install Runtime again/,
  );
  assert.equal(runner.describe().some((call) => call.startsWith('apt-get') || call.startsWith('sudo')), false);

  // The browser and the viewer are in place, so the next press only has the display left.
  assert.deepEqual(listMissingViewerParts(), ['Xvfb', 'x11vnc']);
});

test('with sudo that needs no password the display programs are installed', LINUX_WITHOUT_ROOT, async () => {
  resetMachine();
  writeProgram(path.join(fakeBin, 'apt-get'));
  writeProgram(path.join(fakeBin, 'sudo'), 'exit 0');
  const runner = createRecordingRunner();
  const run: typeof runner.run = async (command, args, options) => {
    await runner.run(command, args, options);
    if (args.includes('xvfb')) {
      addDisplayPrograms();
    }
  };

  await installCoBrowseRuntime(run, () => undefined);

  assert.equal(runner.describe().at(-1), 'sudo -n apt-get install -y --no-install-recommends xvfb x11vnc');
  assert.deepEqual(listMissingViewerParts(), []);
});

test('a machine without Python is told what to install', LINUX_ONLY, async () => {
  resetMachine();
  fs.rmSync(path.join(fakeBin, 'python3'));
  await assert.rejects(
    installCoBrowseRuntime(createRecordingRunner().run, () => undefined),
    /needs Python 3 with its venv module.*python3-venv/,
  );
});
