import fs from 'node:fs';
import path from 'node:path';

import { addProject, createProjectFolder, openView } from '../support/app.js';
import { expect, test } from '../support/journey.js';

test('a file opened from the Files tab can be edited and saved', async ({ page }) => {
  const project = createProjectFolder('edit-a-file');
  const file = path.join(project, 'README.md');
  fs.writeFileSync(file, '# Edit a file\n\nThe line that was there.\n');

  await addProject(page, project);
  await openView(page, 'Files');
  await page.getByText('README.md', { exact: true }).click();

  // The editor's text area has no label to find it by.
  const editor = page.locator('.cm-content');
  await expect(page.getByRole('heading', { name: 'README.md' })).toBeVisible();
  await expect(editor).toContainText('The line that was there.');

  await editor.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('A line typed in the editor.');
  await expect(page.getByRole('img', { name: 'Unsaved changes' })).toBeVisible();
  await page.getByRole('button', { name: 'Save', exact: true }).click();

  await expect(page.getByRole('button', { name: 'Saved!' })).toBeVisible();
  expect(fs.readFileSync(file, 'utf8')).toBe('# Edit a file\n\nThe line that was there.\nA line typed in the editor.');
});
