// What several journeys do in the app: get a project to work in, send a prompt,
// stop a reply, change the view.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { expect, type Page } from '@playwright/test';

import { HOME_DIRECTORY, WORKSPACES_DIRECTORY } from './environment.js';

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

/** Adds a folder as a project through the sidebar and opens it on an empty chat. */
export async function addProject(page: Page, directory: string) {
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
  await expect(page.getByPlaceholder(/ask Claude anything/)).toBeVisible();
}

/** Types a prompt into the chat and sends it. */
export async function sendPrompt(page: Page, prompt: string) {
  await page.getByPlaceholder(/ask Claude anything/).fill(prompt);
  // Exact: a message loaded from history has an "Edit and resend" button.
  await page.getByRole('button', { name: 'Send', exact: true }).click();
}

/** The composer's Stop button, which is there only while Claude is working on a turn. */
export function stopButton(page: Page) {
  return page.getByTitle('Stop', { exact: true });
}

/** Switches the open project to one of its views: Chat, Shell, Files or Source Control. */
export async function openView(page: Page, view: 'Chat' | 'Shell' | 'Files' | 'Source Control') {
  await page.getByRole('tablist', { name: 'Workspace views' }).getByRole('tab', { name: view }).click();
}
