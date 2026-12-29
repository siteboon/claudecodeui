// Where the end-to-end tests keep their copy of CloudCLI and how to reach it.
// Shared by the launcher (start-app.ts), the Playwright config and the tests.

import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Everything a run writes. Ignored by git and safe to delete. */
export const RUN_DIRECTORY = path.join(REPOSITORY_ROOT, 'e2e', '.run');

/** The app's home directory, database, projects and logs. Emptied every time the app starts. */
export const APP_STATE_DIRECTORY = path.join(RUN_DIRECTORY, 'app');
export const HOME_DIRECTORY = path.join(APP_STATE_DIRECTORY, 'home');
export const DATABASE_FILE = path.join(APP_STATE_DIRECTORY, 'data', 'cloudcli.db');
export const SERVER_LOG_FILE = path.join(APP_STATE_DIRECTORY, 'server.log');
/** Every launch of the fake Claude and every line it was sent, one JSON object per line. */
export const FAKE_CLAUDE_LOG_FILE = path.join(APP_STATE_DIRECTORY, 'fake-claude.log');

/** The only folder the app may open projects from. */
export const WORKSPACES_DIRECTORY = path.join(APP_STATE_DIRECTORY, 'workspaces');
/** A small git repository that exists before the first test, ready to be added as a project. */
export const DEMO_PROJECT_DIRECTORY = path.join(WORKSPACES_DIRECTORY, 'demo-project');

export const CLIENT_BUILD_DIRECTORY = path.join(RUN_DIRECTORY, 'client');
/** The browser state of the signed-in account, saved by the first-run journey for the others. */
export const SIGNED_IN_STATE_FILE = path.join(RUN_DIRECTORY, 'signed-in.json');

export const FAKE_CLAUDE_FILE = path.join(REPOSITORY_ROOT, 'e2e', 'fake-claude', 'claude.mjs');
/** First on the server's PATH. It holds the fake Claude under the name `claude`, for the Shell tab. */
export const COMMANDS_DIRECTORY = path.join(APP_STATE_DIRECTORY, 'bin');

// Away from 3001 and 5173, so a run does not collide with `npm run dev`.
export const SERVER_PORT = Number(process.env.E2E_SERVER_PORT) || 38411;
export const CLIENT_PORT = Number(process.env.E2E_CLIENT_PORT) || 38412;
/** The address the browser opens. It serves the built client and passes API calls on to the server. */
export const APP_URL = `http://localhost:${CLIENT_PORT}`;

/** The CloudCLI account the first-run journey creates. */
export const ACCOUNT = {
  username: 'tester',
  password: 'only-for-the-e2e-tests',
  gitName: 'E2E Tester',
  gitEmail: 'e2e-tester@example.com',
};

/** The Claude account the fake Claude is signed in to when the app starts. */
export const CLAUDE_ACCOUNT_EMAIL = 'fake-claude@example.com';
