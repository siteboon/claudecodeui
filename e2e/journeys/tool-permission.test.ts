import fs from 'node:fs';
import path from 'node:path';

import { conversations } from '../fake-agents/conversations.mjs';
import { expect, test } from '../support/journey.js';
import { addProject, createProjectFolder, sendPrompt } from '../support/app.js';

const { prompt, tool, reply, replyWhenDenied } = conversations.createFile;

test('Claude asks before it writes a file, and writes it once the user allows it', async ({ page }) => {
  const project = createProjectFolder('tool-allowed');
  const file = path.join(project, tool.input.file_path);

  await addProject(page, project);
  await sendPrompt(page, prompt);

  await expect(page.getByText('Permission required')).toBeVisible();
  expect(fs.existsSync(file), 'nothing is written while the question is open').toBe(false);
  await page.getByRole('button', { name: 'Allow once' }).click();

  await expect(page.getByText(reply)).toBeVisible();
  await expect(page.getByText('Permission required')).toBeHidden();
  expect(fs.readFileSync(file, 'utf8')).toBe(tool.input.content);
});

test('a tool the user denies does not run, and Claude carries on without it', async ({ page }) => {
  const project = createProjectFolder('tool-denied');
  const file = path.join(project, tool.input.file_path);

  await addProject(page, project);
  await sendPrompt(page, prompt);

  await expect(page.getByText('Permission required')).toBeVisible();
  await page.getByRole('button', { name: 'Deny', exact: true }).click();

  await expect(page.getByText(replyWhenDenied)).toBeVisible();
  await expect(page.getByText('Permission required')).toBeHidden();
  expect(fs.existsSync(file)).toBe(false);
});
