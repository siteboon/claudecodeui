import { conversations } from '../fake-agents/conversations.mjs';
import { addProject, createProjectFolder, sendPrompt, stopButton } from '../support/app.js';
import { expect, test } from '../support/journey.js';

test('an earlier session can be reopened from the sidebar after a reload, and carried on', async ({ page }) => {
  const earlier = conversations.greeting;
  const later = conversations.projectName;
  const next = conversations.followUp;

  await addProject(page, createProjectFolder('two-sessions'));
  await sendPrompt(page, earlier.prompt);
  await expect(page.getByText(earlier.reply)).toBeVisible();
  await expect(page).toHaveURL(/\/session\//);
  await expect(stopButton(page)).toBeHidden();
  const earlierSessionUrl = page.url();

  await page.getByRole('button', { name: 'New Session' }).click();
  await sendPrompt(page, later.prompt);
  await expect(page.getByText(later.reply)).toBeVisible();
  await expect(page).toHaveURL((url) => url.pathname.startsWith('/session/') && url.href !== earlierSessionUrl);
  await expect(stopButton(page)).toBeHidden();

  // From here on nothing is left in the page's memory: the sessions come from the server.
  await page.reload();
  await page.getByRole('link', { name: /Say hello to the/ }).click();

  await expect(page).toHaveURL(earlierSessionUrl);
  await expect(page.getByText(earlier.reply)).toBeVisible();
  await expect(page.getByText(later.reply)).toBeHidden();

  await sendPrompt(page, next.prompt);
  await expect(page.getByText(next.reply)).toBeVisible();
  await expect(stopButton(page)).toBeHidden();

  await page.reload();

  // Claude was asked to resume the earlier session: the reply landed in it,
  // and the project still has two sessions, not three.
  await expect(page).toHaveURL(earlierSessionUrl);
  await expect(page.getByText(earlier.reply)).toBeVisible();
  await expect(page.getByText(next.reply)).toBeVisible();
  await expect(page.getByRole('button', { name: /^two-sessions 2 / })).toBeVisible();
});

test('an open session is reached again from its tab in the header, and a closed tab leaves its session in the sidebar', async ({ page }) => {
  const earlier = conversations.greeting;
  const later = conversations.projectName;
  const sessionTabs = page.getByRole('tablist', { name: 'Open sessions' });
  const earlierTab = sessionTabs.getByRole('tab', { name: /Say hello to the/ });
  const laterTab = sessionTabs.getByRole('tab', { name: /Suggest a name/ });

  await addProject(page, createProjectFolder('session-tabs'));
  await sendPrompt(page, earlier.prompt);
  await expect(page.getByText(earlier.reply)).toBeVisible();
  await expect(stopButton(page)).toBeHidden();
  const earlierSessionUrl = page.url();
  await expect(earlierTab).toHaveAttribute('aria-selected', 'true');

  // The plus in the header starts a session in the project in view, beside the open one.
  await page.getByRole('button', { name: 'New tab' }).click();
  await expect(sessionTabs.getByRole('tab', { name: 'New Session' })).toHaveAttribute('aria-selected', 'true');
  await sendPrompt(page, later.prompt);
  await expect(page.getByText(later.reply)).toBeVisible();
  await expect(stopButton(page)).toBeHidden();
  await expect(laterTab).toHaveAttribute('aria-selected', 'true');
  await expect(sessionTabs.getByRole('tab')).toHaveCount(2);

  await earlierTab.click();

  await expect(page).toHaveURL(earlierSessionUrl);
  await expect(page.getByText(earlier.reply)).toBeVisible();
  await expect(page.getByText(later.reply)).toBeHidden();

  // The tabs belong to the browser, not to the page: a reload keeps them and the one in view.
  await page.reload();
  await expect(sessionTabs.getByRole('tab')).toHaveCount(2);
  await expect(earlierTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText(earlier.reply)).toBeVisible();

  // Closing the tab in view, the first one, moves to the tab beside it. Only the tab goes: the session
  // stays in the sidebar.
  await page.getByRole('button', { name: 'Close tab' }).first().click();

  await expect(sessionTabs.getByRole('tab')).toHaveCount(1);
  await expect(laterTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText(later.reply)).toBeVisible();
  await expect(page.getByRole('link', { name: /Say hello to the/ })).toBeVisible();
});
