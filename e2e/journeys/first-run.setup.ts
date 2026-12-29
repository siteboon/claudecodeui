import { ACCOUNT, AGENT_ACCOUNTS, SIGNED_IN_STATE_FILE } from '../support/environment.js';
import { expect, test } from '../support/journey.js';

test('a new install asks for an account, then git details, and opens the app', async ({ page }) => {
  await page.goto('/');

  await expect(page.getByRole('heading', { name: 'Create Account' })).toBeVisible();
  await page.getByLabel('Username').fill(ACCOUNT.username);
  await page.getByLabel('Password', { exact: true }).fill(ACCOUNT.password);
  await page.getByLabel('Confirm Password').fill(ACCOUNT.password);
  await page.getByRole('button', { name: 'Create Account' }).click();

  await expect(page.getByRole('heading', { name: 'Git Configuration' })).toBeVisible();
  await page.getByLabel('Git Name').fill(ACCOUNT.gitName);
  await page.getByLabel('Git Email').fill(ACCOUNT.gitEmail);
  await page.getByRole('button', { name: 'Next' }).click();

  await expect(page.getByRole('heading', { name: 'Connect Your AI Agents' })).toBeVisible();
  // The agent CLIs the server found are the fake ones, and each is signed in.
  for (const account of Object.values(AGENT_ACCOUNTS)) {
    await expect(page.getByText(account, { exact: true })).toBeVisible();
  }
  await page.getByRole('button', { name: 'Complete Setup' }).click();

  await expect(page.getByRole('heading', { name: 'No projects found' })).toBeVisible();

  // The other journeys start signed in to this account.
  await page.context().storageState({ path: SIGNED_IN_STATE_FILE });
});
