// What several journeys do in the app: get a project to work in, choose the
// agent to chat with and how its actions are approved, send a prompt, stop a
// reply, change the view.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { expect, type Page } from '@playwright/test';

import { FAKE_AGENT_LOG_FILES, HOME_DIRECTORY, WORKSPACES_DIRECTORY } from './environment.js';

/**
 * The agents a chat can be with: the name the app uses for each, the heading
 * it is listed under in the model picker, and the model its fake offers there.
 */
export const AGENTS = {
  claude: { name: 'Claude', pickerHeading: 'Anthropic', model: 'Default (recommended)' },
  codex: { name: 'Codex', pickerHeading: 'OpenAI', model: 'Fake Codex' },
  cursor: { name: 'Cursor', pickerHeading: 'Cursor', model: 'Auto' },
  opencode: { name: 'OpenCode', pickerHeading: 'OpenCode', model: 'fake-opencode-1' },
  antigravity: { name: 'Antigravity', pickerHeading: 'Antigravity', model: 'Fake Antigravity' },
} as const;
export type Agent = keyof typeof AGENTS;

/**
 * Runs git in a project with the app's home directory, so that the git name
 * and email of the account apply, as they do for the server. Returns what git printed.
 */
export function git(directory: string, ...gitArguments: string[]): string {
  return execFileSync('git', gitArguments, {
    cwd: directory,
    env: { PATH: process.env.PATH, HOME: HOME_DIRECTORY },
    encoding: 'utf8',
  }).trim();
}

/**
 * Creates an empty git repository for one journey, so that it does not depend
 * on what another journey did to a shared project. Returns its folder.
 */
export function createProjectFolder(name: string): string {
  const directory = path.join(WORKSPACES_DIRECTORY, name);
  fs.mkdirSync(directory, { recursive: true });
  // Its own repository: the folder sits inside CloudCLI's checkout.
  git(directory, 'init', '--quiet', '--initial-branch=main');
  return directory;
}

/**
 * Adds a folder as a project through the sidebar and opens it on an empty chat
 * with the given agent, which is Claude unless the journey is about another one.
 */
export async function addProject(page: Page, directory: string, agent: Agent = 'claude') {
  await page.goto('/');
  await page.getByRole('button', { name: 'Create new project' }).click();
  await page.getByPlaceholder('/path/to/project/workspace').fill(directory);
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByRole('button', { name: 'Create Project' }).click();
  await expect(page.getByRole('heading', { name: 'Create New Project' })).toBeHidden();

  // The app opens a new project by itself only when it is the only project, and a click
  // on the row of an open project folds it. So the row is clicked only while the project
  // is not open, until it is. Open means that the header names the project and that a
  // "New Session" button shows: the sidebar unfolds one project at a time.
  const name = path.basename(directory);
  const nameInSidebar = page.getByRole('button', { name: new RegExp(`^${name} `) }).getByText(name, { exact: true });
  const nameInHeader = page.getByRole('banner').getByText(name, { exact: true });
  const newSession = page.getByRole('button', { name: 'New Session' });
  await expect(async () => {
    if (!(await nameInHeader.isVisible()) || !(await newSession.isVisible())) {
      await nameInSidebar.click();
    }
    await expect(nameInHeader).toBeVisible({ timeout: 2_000 });
    await expect(newSession).toBeVisible({ timeout: 2_000 });
  }).toPass();
  await chooseAgent(page, agent);
}

/**
 * Chooses the agent of the empty chat that is open, through the model picker.
 * The app keeps the last choice with the account, so a new chat would otherwise
 * be with whichever agent the journey before this one used.
 */
export async function chooseAgent(page: Page, agent: Agent) {
  const { pickerHeading, model } = AGENTS[agent];
  await page.getByRole('button', { name: /Click to change model/ }).click();
  // The picker has a section for every agent: the agent's logo, the heading, how many models.
  const modelsOfAgent = page.getByRole('dialog').getByRole('group', { name: new RegExp(` ${pickerHeading} \\d+$`) });
  await modelsOfAgent.getByText(model, { exact: true }).click();
  await expect(composer(page, agent)).toBeVisible();
}

/**
 * Chooses how the agent's actions are approved in the chat that is open, through
 * the composer's menu. `mode` is the name the menu shows, such as "Plan Mode".
 */
export async function choosePermissionMode(page: Page, agent: Agent, mode: string) {
  // The button is named after the mode that is on, then the question its menu asks.
  const question = `How should ${AGENTS[agent].name} actions be approved?`;
  const modeButton = page.getByRole('button', { name: new RegExp(`: ${question.replace('?', '\\?')}$`) });
  await modeButton.click();
  // A row is named after the mode, then what the mode does.
  await page.getByRole('menu', { name: question }).getByRole('menuitemradio', { name: new RegExp(`^${mode}`) }).click();
  await expect(modeButton).toHaveAccessibleName(`${mode}: ${question}`);
}

/** The box a prompt is typed into. It names the agent the chat is with. */
export function composer(page: Page, agent?: Agent) {
  return page.getByPlaceholder(new RegExp(`ask ${agent ? AGENTS[agent].name : '\\w+'} anything`));
}

/** Types a prompt into the chat and sends it. */
export async function sendPrompt(page: Page, prompt: string) {
  await composer(page).fill(prompt);
  // Exact: a message loaded from history has an "Edit and resend" button.
  await page.getByRole('button', { name: 'Send', exact: true }).click();
}

/** The composer's Stop button, which is there only while the agent is working on a turn. */
export function stopButton(page: Page) {
  return page.getByTitle('Stop', { exact: true });
}

/**
 * How many turns of an agent were stopped so far in this run, by the agent's own
 * account: its fake writes a line to its log when CloudCLI stops it. The page alone
 * cannot tell a turn that was stopped from one that only stopped being shown.
 */
export function turnsStopped(agent: Agent): number {
  return readFakeLog(agent).filter((entry) => 'stopped' in entry).length;
}

/**
 * The arguments an agent's CLI was started with so far in this run, one list
 * for every start, by its fake's own account. They say what the CLI was told
 * that the page does not show.
 */
export function agentLaunches(agent: Agent): string[][] {
  return readFakeLog(agent).flatMap((entry) => (Array.isArray(entry.launch) ? [entry.launch as string[]] : []));
}

/** What an agent's fake has written to its log so far in this run. */
function readFakeLog(agent: Agent): Record<string, unknown>[] {
  const logFile = FAKE_AGENT_LOG_FILES[agent];
  if (!fs.existsSync(logFile)) {
    return [];
  }
  return fs
    .readFileSync(logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/**
 * Brings one of the open project's views on screen. Chat and Shell are the two sides of the
 * switch for the main area. Files and Source Control open in the side panel beside it. A click
 * on the icon of the tool in front closes it, so the icon is clicked only while its tool is
 * closed, or open behind a file: there the click brings the tool back to the front.
 */
export async function openView(page: Page, view: 'Chat' | 'Shell' | 'Files' | 'Source Control') {
  if (view === 'Chat' || view === 'Shell') {
    await page.getByRole('tablist', { name: 'Workspace views' }).getByRole('tab', { name: view }).click();
    return;
  }
  const tool = page.getByRole('toolbar', { name: 'Side panel' }).getByRole('button', { name: view, exact: true });
  const toolTab = page.getByRole('complementary', { name: 'Side panel' }).getByRole('tab', { name: view, exact: true });
  const isOpen = (await tool.getAttribute('aria-pressed')) === 'true';
  const isInFront = isOpen && (await toolTab.getAttribute('aria-selected')) === 'true';
  if (!isInFront) {
    await tool.click();
  }
  await expect(tool).toHaveAttribute('aria-pressed', 'true');
  await expect(toolTab).toHaveAttribute('aria-selected', 'true');
}
