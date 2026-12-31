import fs from 'node:fs';
import path from 'node:path';

import type { Page } from '@playwright/test';

import { addProject, createProjectFolder, openView } from '../support/app.js';
import { expect, test } from '../support/journey.js';

/**
 * Collects the server's answers to the page's requests to create or rename a file,
 * each as "METHOD last-part-of-the-path status".
 */
function fileNameAnswers(page: Page): string[] {
  const answers: string[] = [];
  page.on('response', (response) => {
    const lastPart = new URL(response.url()).pathname.split('/').pop();
    if (lastPart === 'create' || lastPart === 'rename') {
      answers.push(`${response.request().method()} ${lastPart} ${response.status()}`);
    }
  });
  return answers;
}

test('a file created in the Files tab with Enter is created once', async ({ page }) => {
  const project = createProjectFolder('create-a-file');
  fs.writeFileSync(path.join(project, 'README.md'), '# Create a file\n');
  const answers = fileNameAnswers(page);

  await addProject(page, project);
  await openView(page, 'Files');
  await expect(page.getByText('README.md', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'New File (Cmd+N)' }).click();
  await page.keyboard.type('notes.md');
  await page.keyboard.press('Enter');

  await expect(page.getByText('File created successfully')).toBeVisible();
  await expect(page.getByText('notes.md', { exact: true })).toBeVisible();
  // The app used to send the name again a moment later and replace the message with
  // "File already exists". The message stays for three seconds, so once it has gone
  // any second request has been answered.
  await expect(page.getByText('File created successfully')).toBeHidden();
  expect(answers).toEqual(['POST create 200']);
  expect(fs.readFileSync(path.join(project, 'notes.md'), 'utf8')).toBe('');
});

test('a file renamed in the Files tab with Enter is renamed once', async ({ page }) => {
  const project = createProjectFolder('rename-a-file');
  fs.writeFileSync(path.join(project, 'draft.md'), 'A draft.\n');
  const answers = fileNameAnswers(page);

  await addProject(page, project);
  await openView(page, 'Files');
  await page.getByText('draft.md', { exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('final.md');
  await page.keyboard.press('Enter');

  await expect(page.getByText('Renamed successfully')).toBeVisible();
  await expect(page.getByText('final.md', { exact: true })).toBeVisible();
  await expect(page.getByText('draft.md', { exact: true })).toBeHidden();
  // As above: a second request used to fail with "File or directory not found".
  await expect(page.getByText('Renamed successfully')).toBeHidden();
  expect(answers).toEqual(['PUT rename 200']);
  expect(fs.readFileSync(path.join(project, 'final.md'), 'utf8')).toBe('A draft.\n');
  expect(fs.existsSync(path.join(project, 'draft.md'))).toBe(false);
});

test('a name typed for a file is sent when New File is clicked, and the new file waits for its name', async ({ page }) => {
  const project = createProjectFolder('rename-then-new-file');
  fs.writeFileSync(path.join(project, 'draft.md'), 'A draft.\n');
  const answers = fileNameAnswers(page);

  await addProject(page, project);
  await openView(page, 'Files');
  await page.getByText('draft.md', { exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('final.md');
  // Clicking anywhere else confirms the name, and so does a click on this button.
  await page.getByRole('button', { name: 'New File (Cmd+N)' }).click();

  await expect(page.getByText('Renamed successfully')).toBeVisible();
  await expect(page.getByText('final.md', { exact: true })).toBeVisible();
  // The rename disables the new file's input for a moment. That must not confirm
  // the default name in it, which nobody has accepted.
  await expect(page.getByText('Renamed successfully')).toBeHidden();
  expect(answers).toEqual(['PUT rename 200']);
  // The input for the new file's name has no label to find it by. It is found
  // by the name it offers.
  await expect(page.locator('input[value="untitled.txt"]')).toBeVisible();
  expect(fs.existsSync(path.join(project, 'untitled.txt'))).toBe(false);
});
