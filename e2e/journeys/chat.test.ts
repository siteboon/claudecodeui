import { conversations } from '../fake-claude/conversations.mjs';
import { DEMO_PROJECT_DIRECTORY } from '../support/environment.js';
import { expect, test } from '../support/journey.js';

test('a prompt in a new project gets a reply from Claude, and the conversation survives a reload', async ({ page }) => {
  const { prompt, reply } = conversations.greeting;

  await page.goto('/');
  await page.getByRole('button', { name: 'Create new project' }).click();
  await page.getByPlaceholder('/path/to/project/workspace').fill(DEMO_PROJECT_DIRECTORY);
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByRole('button', { name: 'Create Project' }).click();

  // The new project opens on an empty chat.
  await page.getByPlaceholder(/ask Claude anything/).fill(prompt);
  await page.getByRole('button', { name: 'Send' }).click();

  await expect(page.getByText(reply)).toBeVisible();
  // The turn has ended: the app has stored the session and counted its tokens.
  await expect(page).toHaveURL(/\/session\//);
  await expect(page.getByRole('button', { name: 'Stop' })).toBeHidden();

  await page.reload();

  // Both sides of the conversation are read back from the transcript Claude keeps.
  await expect(page.getByText(prompt, { exact: true })).toBeVisible();
  await expect(page.getByText(reply)).toBeVisible();
});
