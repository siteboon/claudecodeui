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
/**
 * What each fake agent was started with and what it was sent, one JSON object
 * per line. The first place to look when a journey gets no reply.
 */
export const FAKE_AGENT_LOG_FILES = {
  claude: path.join(APP_STATE_DIRECTORY, 'fake-claude.log'),
  codex: path.join(APP_STATE_DIRECTORY, 'fake-codex.log'),
  cursor: path.join(APP_STATE_DIRECTORY, 'fake-cursor.log'),
  opencode: path.join(APP_STATE_DIRECTORY, 'fake-opencode.log'),
  antigravity: path.join(APP_STATE_DIRECTORY, 'fake-antigravity.log'),
};

/** The only folder the app may open projects from. */
export const WORKSPACES_DIRECTORY = path.join(APP_STATE_DIRECTORY, 'workspaces');
/** A small git repository that exists before the first test, ready to be added as a project. */
export const DEMO_PROJECT_DIRECTORY = path.join(WORKSPACES_DIRECTORY, 'demo-project');

export const CLIENT_BUILD_DIRECTORY = path.join(RUN_DIRECTORY, 'client');
/** The browser state of the signed-in account, saved by the first-run journey for the others. */
export const SIGNED_IN_STATE_FILE = path.join(RUN_DIRECTORY, 'signed-in.json');

const FAKE_AGENTS_DIRECTORY = path.join(REPOSITORY_ROOT, 'e2e', 'fake-agents');
export const FAKE_CLAUDE_FILE = path.join(FAKE_AGENTS_DIRECTORY, 'claude.mjs');
/**
 * The fake agents by the command CloudCLI runs each one as. Codex, Cursor,
 * OpenCode and Antigravity are found by that name on the PATH, and so is Claude
 * in the Shell tab.
 */
export const FAKE_AGENT_COMMANDS = {
  claude: FAKE_CLAUDE_FILE,
  codex: path.join(FAKE_AGENTS_DIRECTORY, 'codex.mjs'),
  'cursor-agent': path.join(FAKE_AGENTS_DIRECTORY, 'cursor-agent.mjs'),
  opencode: path.join(FAKE_AGENTS_DIRECTORY, 'opencode.mjs'),
  agy: path.join(FAKE_AGENTS_DIRECTORY, 'agy.mjs'),
};
/** First on the server's PATH. It holds the commands above. */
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

/**
 * Who each agent is signed in as when the app starts, the way the app shows it.
 * Claude's and Codex's come from the files start-app.ts writes, Cursor's from
 * what the fake `cursor-agent status` prints, and for OpenCode the app names
 * the provider that has a key. The Antigravity CLI does not say whose account
 * it uses, so the app says only that there is one.
 */
export const AGENT_ACCOUNTS = {
  claude: 'fake-claude@example.com',
  codex: 'fake-codex@example.com',
  cursor: 'fake-cursor@example.com',
  opencode: 'fake credentials',
  antigravity: 'Connected',
};
