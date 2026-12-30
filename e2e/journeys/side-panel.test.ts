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

test('two files are two tabs of the panel, each keeps its own unsaved text, and a tab closes by its own button', async ({ page }) => {
  const project = createProjectFolder('side-panel-tabs');
  fs.writeFileSync(path.join(project, 'README.md'), 'The first file.\n');
  fs.writeFileSync(path.join(project, 'notes.txt'), 'The second file.\n');

  await addProject(page, project);
  await openView(page, 'Files');

  const panel = page.getByRole('complementary', { name: 'Side panel' });
  const readmeTab = panel.getByRole('tab', { name: 'README.md' });
  const notesTab = panel.getByRole('tab', { name: 'notes.txt' });
  // The editor on screen is the one of the tab in front; the others stay in the page, hidden.
  const editorOf = (fileName: string) => panel.getByRole('tabpanel', { name: fileName }).locator('.cm-content');

  await panel.getByText('README.md', { exact: true }).click();
  await expect(editorOf('README.md')).toContainText('The first file.');

  // Typed and not saved: this is what opening a second file used to ask about.
  await editorOf('README.md').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('typed and not saved');
  await expect(panel.getByRole('tab', { name: 'README.md Unsaved changes' })).toBeVisible();

  await panel.getByRole('tab', { name: 'Files' }).click();
  await panel.getByText('notes.txt', { exact: true }).click();

  // A second tab, in front, and nothing was asked about the first.
  await expect(notesTab).toHaveAttribute('aria-selected', 'true');
  await expect(editorOf('notes.txt')).toContainText('The second file.');
  await expect(readmeTab).toHaveAttribute('aria-selected', 'false');

  await readmeTab.click();

  await expect(editorOf('README.md')).toContainText('typed and not saved');
  await expect(editorOf('notes.txt')).toBeHidden();

  // The saved file closes from its tab without a question, and leaves the other open.
  await notesTab.click();
  await panel.getByRole('button', { name: 'Close file' }).click();

  await expect(notesTab).toHaveCount(0);
  await expect(readmeTab).toHaveAttribute('aria-selected', 'true');
  await expect(editorOf('README.md')).toContainText('typed and not saved');

  // Closing the panel keeps the file: it is a tab again when the panel is back.
  await panel.getByRole('button', { name: 'Close side panel' }).click();
  await expect(panel).toBeHidden();
  await openView(page, 'Source Control');

  await expect(readmeTab).toBeVisible();
  await readmeTab.click();
  await expect(editorOf('README.md')).toContainText('typed and not saved');

  // The unsaved one asks before its tab closes it.
  let question = '';
  page.once('dialog', (dialog) => {
    question = dialog.message();
    void dialog.accept();
  });
  await panel.getByRole('button', { name: 'Close file' }).click();

  await expect(readmeTab).toHaveCount(0);
  expect(question).not.toBe('');
  expect(fs.readFileSync(path.join(project, 'README.md'), 'utf8')).toBe('The first file.\n');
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
