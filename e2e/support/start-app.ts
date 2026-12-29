// Starts the copy of CloudCLI that the end-to-end tests run against.
//
//   node --import tsx e2e/support/start-app.ts
//
// It is this checkout's server and a fresh build of its client, set apart from
// your own CloudCLI in three ways:
//
//   - Its home directory, database and projects live under e2e/.run/app and
//     are emptied on every start. Nothing of yours is read or changed, and
//     every run begins with no account, the way a new install does.
//   - Claude is the fake in e2e/fake-claude, already signed in, in the chat and
//     in the Shell tab. No Claude account and no network are involved.
//   - It is the self-hosted app, whatever VITE_IS_PLATFORM your own .env sets.
//
// Playwright starts it (see playwright.config.ts) and stops it after the run.
// Start it by hand to click around the same app the tests see.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { build, preview } from 'vite';

import {
  APP_STATE_DIRECTORY,
  APP_URL,
  CLAUDE_ACCOUNT_EMAIL,
  CLIENT_BUILD_DIRECTORY,
  CLIENT_PORT,
  COMMANDS_DIRECTORY,
  DATABASE_FILE,
  DEMO_PROJECT_DIRECTORY,
  FAKE_CLAUDE_FILE,
  FAKE_CLAUDE_LOG_FILE,
  HOME_DIRECTORY,
  REPOSITORY_ROOT,
  RUN_DIRECTORY,
  SERVER_LOG_FILE,
  SERVER_PORT,
  SIGNED_IN_STATE_FILE,
  WORKSPACES_DIRECTORY,
} from './environment.js';

const SERVER_HOST = '127.0.0.1';
const SERVER_START_TIMEOUT_MS = 60_000;
/** Holds the process id of the copy that is running, so that a second one can tell. */
const PID_FILE = path.join(RUN_DIRECTORY, 'start-app.pid');

/**
 * The only variables the server takes over from the shell that started this
 * script. A Claude API key, a real `CLAUDE_CONFIG_DIR` or anything else that
 * could connect the tests to a real account stays behind.
 */
const INHERITED_VARIABLES = ['PATH', 'LANG', 'LC_ALL', 'TERM', 'SHELL', 'TMPDIR'];

const serverEnvironment: NodeJS.ProcessEnv = {
  ...Object.fromEntries(
    INHERITED_VARIABLES.filter((name) => process.env[name]).map((name) => [name, process.env[name]]),
  ),
  // The Shell tab runs whatever `claude` comes first on the PATH.
  PATH: [COMMANDS_DIRECTORY, process.env.PATH].join(path.delimiter),
  HOME: HOME_DIRECTORY,
  HOST: SERVER_HOST,
  SERVER_PORT: String(SERVER_PORT),
  DATABASE_PATH: DATABASE_FILE,
  WORKSPACES_ROOT: WORKSPACES_DIRECTORY,
  CLAUDE_CLI_PATH: FAKE_CLAUDE_FILE,
  FAKE_CLAUDE_LOG: FAKE_CLAUDE_LOG_FILE,
  VITE_IS_PLATFORM: 'false',
  // Keeps the repository's .env out as well: the server would take from it any
  // variable not set here, such as a CLAUDE_CONFIG_DIR that points at real sessions.
  CLOUDCLI_SKIP_ENV_FILE: '1',
  // The server is run from source, as `npm run server:dev` does.
  TSX_TSCONFIG_PATH: path.join(REPOSITORY_ROOT, 'server', 'tsconfig.json'),
};

claimRunDirectory();
prepareAppState();
startServer();
// The client takes much longer to build than the server takes to start.
await buildClient();
await waitForServer();
await serveClient();
console.log(`CloudCLI for the end-to-end tests is at ${APP_URL}. It has no account yet: create one.`);

/**
 * Refuses to start next to another copy that is still running: this one would
 * delete the database and home directory the other is using, whatever ports
 * the two were given.
 */
function claimRunDirectory() {
  fs.mkdirSync(RUN_DIRECTORY, { recursive: true });
  const runningPid = Number(fs.existsSync(PID_FILE) ? fs.readFileSync(PID_FILE, 'utf8') : NaN);
  if (Number.isInteger(runningPid) && isRunning(runningPid)) {
    throw new Error(`Another end-to-end run (process ${runningPid}) is using ${RUN_DIRECTORY}. Stop it first.`);
  }
  fs.writeFileSync(PID_FILE, String(process.pid));
  process.on('exit', () => fs.rmSync(PID_FILE, { force: true }));
}

function isRunning(pid: number) {
  try {
    // Signal 0 sends nothing; it only checks that the process exists.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists and belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Empties the state of the previous run and lays out what a new install would find. */
function prepareAppState() {
  fs.rmSync(APP_STATE_DIRECTORY, { recursive: true, force: true });
  // Its sign-in belonged to the database that was just removed.
  fs.rmSync(SIGNED_IN_STATE_FILE, { force: true });
  fs.mkdirSync(path.dirname(DATABASE_FILE), { recursive: true });

  // What `claude /login` leaves behind, so the app shows Claude as connected.
  const claudeDirectory = path.join(HOME_DIRECTORY, '.claude');
  fs.mkdirSync(claudeDirectory, { recursive: true });
  fs.writeFileSync(
    path.join(claudeDirectory, '.credentials.json'),
    JSON.stringify({ email: CLAUDE_ACCOUNT_EMAIL, claudeAiOauth: { accessToken: 'not-a-real-token' } }),
  );

  // The chat is given the fake by CLAUDE_CLI_PATH. The Shell tab types
  // `claude` into a terminal instead, so the fake is also a command of that name.
  fs.mkdirSync(COMMANDS_DIRECTORY, { recursive: true });
  fs.writeFileSync(
    path.join(COMMANDS_DIRECTORY, 'claude'),
    `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CLAUDE_FILE}" "$@"\n`,
    { mode: 0o755 },
  );

  fs.mkdirSync(DEMO_PROJECT_DIRECTORY, { recursive: true });
  fs.writeFileSync(
    path.join(DEMO_PROJECT_DIRECTORY, 'README.md'),
    '# Demo project\n\nA project for the end-to-end tests to open.\n',
  );
  // The folder sits inside this checkout. Without a repository of its own, the
  // app's git features would act on CloudCLI's repository instead.
  const gitInit = spawnSync('git', ['init', '--quiet', '--initial-branch=main', DEMO_PROJECT_DIRECTORY], {
    env: serverEnvironment,
    stdio: 'inherit',
  });
  if (gitInit.status !== 0) {
    throw new Error('Could not create the demo project: `git init` failed.');
  }
}

function startServer() {
  const log = fs.openSync(SERVER_LOG_FILE, 'a');
  const child = spawn(process.execPath, ['--import', 'tsx', path.join('server', 'index.ts')], {
    cwd: REPOSITORY_ROOT,
    env: serverEnvironment,
    stdio: ['ignore', log, log],
  });

  // Without the server there is nothing to test, at any point of the run.
  child.on('exit', (code, signal) => {
    console.error(`The server stopped (${signal ?? `exit code ${code}`}). The end of ${SERVER_LOG_FILE}:`);
    console.error(fs.readFileSync(SERVER_LOG_FILE, 'utf8').trimEnd().split('\n').slice(-30).join('\n'));
    process.exit(1);
  });

  const stop = () => {
    child.removeAllListeners('exit');
    child.kill();
  };
  process.on('exit', stop);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => process.exit(0));
  }
}

async function waitForServer() {
  const giveUpAt = Date.now() + SERVER_START_TIMEOUT_MS;
  while (Date.now() < giveUpAt) {
    try {
      const response = await fetch(`http://${SERVER_HOST}:${SERVER_PORT}/api/auth/status`);
      if (response.ok) {
        return;
      }
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`The server did not answer within ${SERVER_START_TIMEOUT_MS / 1000} seconds. See ${SERVER_LOG_FILE}.`);
}

/** Vite options shared by the build and by the static server for its output. */
function clientOptions() {
  return {
    root: REPOSITORY_ROOT,
    // Keeps the repository's .env out of the client: it may hold VITE_IS_PLATFORM=true.
    envDir: false as const,
    build: { outDir: CLIENT_BUILD_DIRECTORY, emptyOutDir: true },
  };
}

/**
 * Builds the client the way a release does, into its own folder so that your
 * dist/ is left alone.
 */
async function buildClient() {
  // Vite also copies VITE_* variables of this process into the client.
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('VITE_')) {
      delete process.env[name];
    }
  }
  process.env.VITE_IS_PLATFORM = 'false';
  await build({ ...clientOptions(), logLevel: 'error' });
}

/**
 * Serves the built client on the address the browser opens. Opened last: the
 * tests begin as soon as this address answers.
 */
async function serveClient() {
  // vite.config.js reads these to know where to pass API and WebSocket calls on to.
  process.env.HOST = SERVER_HOST;
  process.env.SERVER_PORT = String(SERVER_PORT);
  // Unless CI is "true", Vite ends the process as soon as stdin closes, which
  // is at once when this script is started without a terminal. It is stopped
  // by a signal instead.
  process.env.CI = 'true';
  await preview({ ...clientOptions(), preview: { port: CLIENT_PORT, strictPort: true } });
}
