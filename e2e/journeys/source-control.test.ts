import fs from 'node:fs';
import path from 'node:path';

import { addProject, createProjectFolder, git, openView } from '../support/app.js';
import { ACCOUNT } from '../support/environment.js';
import { expect, test } from '../support/journey.js';

// The git name and email the first-run journey entered for the account.
const ACCOUNT_AS_AUTHOR = `${ACCOUNT.gitName} <${ACCOUNT.gitEmail}>`;

test('a changed file is listed with its diff, and is committed as the account', async ({ page }) => {
  const project = createProjectFolder('commit-a-change');
  const file = path.join(project, 'README.md');
  fs.writeFileSync(file, '# Commit a change\n');
  git(project, 'add', '--all');
  git(project, 'commit', '--quiet', '--message', 'Start the project');
  fs.appendFileSync(file, 'A line that is not committed yet.\n');

  await addProject(page, project);
  await openView(page, 'Source Control');

  await expect(page.getByRole('tab', { name: 'Changes 1' })).toBeVisible();
  await page.getByRole('button', { name: 'Expand diff' }).click();
  await expect(page.getByText('+A line that is not committed yet.')).toBeVisible();
  // The commit box makes room for an open diff, so the diff is closed first.
  await page.getByRole('button', { name: 'Collapse diff' }).click();

  await page.getByRole('button', { name: 'Stage All' }).click();
  await expect(page.getByText('1 file selected')).toBeVisible();
  await page.getByPlaceholder('Message (Ctrl+Enter to commit)').fill('Describe the change');
  await page.getByRole('button', { name: 'Commit', exact: true }).click();
  await page.getByRole('dialog', { name: 'Confirm Action' }).getByRole('button', { name: 'Confirm' }).click();

  await expect(page.getByText('No changes detected')).toBeVisible();
  expect(git(project, 'log', '-1', '--format=%s | %an <%ae>')).toBe(`Describe the change | ${ACCOUNT_AS_AUTHOR}`);
  expect(git(project, 'status', '--porcelain')).toBe('');

  await page.getByRole('tab', { name: 'Commits' }).click();
  await expect(page.getByRole('button', { name: /Describe the change/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /Start the project/ })).toBeVisible();
});

test('a repository without commits gets its first commit from Source Control', async ({ page }) => {
  const project = createProjectFolder('first-commit');
  fs.writeFileSync(path.join(project, 'README.md'), '# First commit\n');

  await addProject(page, project);
  await openView(page, 'Source Control');

  await expect(page.getByRole('heading', { name: 'No commits yet' })).toBeVisible();
  await page.getByRole('button', { name: 'Create Initial Commit' }).click();

  await expect(page.getByText('No changes detected')).toBeVisible();
  expect(git(project, 'log', '--format=%s | %an <%ae>')).toBe(`Initial commit | ${ACCOUNT_AS_AUTHOR}`);
  expect(git(project, 'ls-files')).toBe('README.md');
});
