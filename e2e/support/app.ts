// What several journeys do in the app: get a project to work in, send a prompt, stop a reply.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { expect, type Page } from '@playwright/test';

import { HOME_DIRECTORY, WORKSPACES_DIRECTORY } from './environment.js';

/**
 * Creates an empty git repository for one journey, so that it does not depend
 * on what another journey did to a shared project. Returns its folder.
 */
export function createProjectFolder(name: string): string {
  const directory = path.join(WORKSPACES_DIRECTORY, name);
  fs.mkdirSync(directory, { recursive: true });
  // Its own repository: the folder sits inside CloudCLI's checkout.
  const gitInit = spawnSync('git', ['init', '--quiet', '--initial-branch=main', directory], {
    env: { PATH: process.env.PATH, HOME: HOME_DIRECTORY },
  });
  if (gitInit.status !== 0) {
    throw new Error(`Could not create the project folder ${directory}: \`git init\` failed.`);
  }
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
  // The app opens a new project by itself only when it is the first one.
  await page.getByText(path.basename(directory), { exact: true }).first().click();
  await expect(page.getByPlaceholder(/ask Claude anything/)).toBeVisible();
}

/** Types a prompt into the chat and sends it. */
export async function sendPrompt(page: Page, prompt: string) {
  await page.getByPlaceholder(/ask Claude anything/).fill(prompt);
  await page.getByRole('button', { name: 'Send' }).click();
}

/** The composer's Stop button, which is there only while Claude is working on a turn. */
export function stopButton(page: Page) {
  return page.getByTitle('Stop', { exact: true });
}
