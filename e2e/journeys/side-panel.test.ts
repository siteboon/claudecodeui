import fs from 'node:fs';
import path from 'node:path';

import { conversations } from '../fake-agents/conversations.mjs';
import { addProject, composer, createProjectFolder, openView, sendPrompt, stopButton } from '../support/app.js';
import { expect, test } from '../support/journey.js';

test('Files opens in a panel beside the chat, a file opens as a tab of that panel, and the panel is there again after a reload', async ({ page }) => {
  const { prompt, reply } = conversations.greeting;
  const project = createProjectFolder('side-panel');
  fs.writeFileSync(path.join(project, 'README.md'), '# Side panel\n\nA line to read beside the chat.\n');

  await addProject(page, project);
  await sendPrompt(page, prompt);
  await expect(page.getByText(reply)).toBeVisible();
  await expect(stopButton(page)).toBeHidden();

  await openView(page, 'Files');

  // The tree is in the panel, and the chat it was opened from is still on screen beside it.
  const panel = page.getByRole('complementary', { name: 'Side panel' });
  const fileInTree = panel.getByText('README.md', { exact: true });
  await expect(fileInTree).toBeVisible();
  await expect(page.getByText(reply)).toBeVisible();
  await expect(composer(page)).toBeVisible();

  await fileInTree.click();

  // The file is a second tab of the panel, in front of the tree.
  await expect(panel.getByRole('tab', { name: 'README.md' })).toHaveAttribute('aria-selected', 'true');
  await expect(panel.locator('.cm-content')).toContainText('A line to read beside the chat.');
  await expect(page.getByText(reply)).toBeVisible();

  await panel.getByRole('tab', { name: 'Files' }).click();

  await expect(panel.locator('.cm-content')).toBeHidden();
  await expect(panel.getByRole('tab', { name: 'Files' })).toHaveAttribute('aria-selected', 'true');

  // The open tool is kept with the browser; an open file is not.
  await page.reload();

  await expect(panel.getByRole('tab', { name: 'Files' })).toBeVisible();
  await expect(panel.getByText('README.md', { exact: true })).toBeVisible();
  await expect(page.getByText(reply)).toBeVisible();

  await panel.getByRole('button', { name: 'Close side panel' }).click();

  await expect(panel).toBeHidden();
  await expect(page.getByText(reply)).toBeVisible();
});

test('on a phone Files takes the whole screen, a file opens over it, and closing the panel brings the chat back', async ({ page }) => {
  const { prompt, reply } = conversations.greeting;
  const project = createProjectFolder('side-panel-phone');
  fs.writeFileSync(path.join(project, 'README.md'), '# Side panel\n\nA line to read on a phone.\n');

  await addProject(page, project);
  await sendPrompt(page, prompt);
  await expect(page.getByText(reply)).toBeVisible();
  await expect(stopButton(page)).toBeHidden();

  await page.setViewportSize({ width: 390, height: 844 });
  await openView(page, 'Files');

  // No room for both: the tree has the screen, and the chat waits behind it.
  const panel = page.getByRole('complementary', { name: 'Side panel' });
  const fileInTree = panel.getByText('README.md', { exact: true });
  await expect(fileInTree).toBeVisible();
  await expect(composer(page)).toBeHidden();
  await expect(page.getByText(reply)).toBeHidden();

  await fileInTree.click();

  // The file is over the page, not a tab of the panel.
  const editor = page.locator('.cm-content');
  await expect(editor).toContainText('A line to read on a phone.');
  await expect(panel.getByRole('tab', { name: 'README.md' })).toHaveCount(0);

  await page.getByTitle('Close', { exact: true }).click();

  await expect(editor).toBeHidden();
  await expect(fileInTree).toBeVisible();

  await panel.getByRole('button', { name: 'Close side panel' }).click();

  await expect(panel).toBeHidden();
  await expect(page.getByText(reply)).toBeVisible();
  await expect(composer(page)).toBeVisible();
});
