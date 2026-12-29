import { conversations } from '../fake-agents/conversations.mjs';
import { DEMO_PROJECT_DIRECTORY } from '../support/environment.js';
import { expect, test } from '../support/journey.js';
import { addProject, createProjectFolder, sendPrompt, stopButton, turnsStopped } from '../support/app.js';

test('a prompt in a new project gets a reply from Claude, and the conversation survives a reload', async ({ page }) => {
  const { prompt, reply } = conversations.greeting;

  await addProject(page, DEMO_PROJECT_DIRECTORY);
  await sendPrompt(page, prompt);

  await expect(page.getByText(reply)).toBeVisible();
  // The turn has ended: the app has stored the session and counted its tokens.
  await expect(page).toHaveURL(/\/session\//);
  await expect(stopButton(page)).toBeHidden();

  await page.reload();

  // Both sides of the conversation are read back from the transcript Claude keeps.
  await expect(page.getByText(prompt, { exact: true })).toBeVisible();
  await expect(page.getByText(reply)).toBeVisible();
});

test('a reply can be stopped while it is being written, and the chat carries on afterwards', async ({ page }) => {
  const { prompt, reply } = conversations.longAnswer;
  const sentences = reply.match(/Part \d+ of the explanation\./g) ?? [];

  await addProject(page, createProjectFolder('interrupted-reply'));
  const stoppedBefore = turnsStopped('claude');
  await sendPrompt(page, prompt);

  await expect(page.getByText(sentences[1])).toBeVisible();
  await stopButton(page).click();

  await expect(stopButton(page)).toBeHidden();
  // Claude itself was told to stop, not only the page.
  await expect.poll(() => turnsStopped('claude')).toBe(stoppedBefore + 1);
  // What was written stays, and nothing more arrives.
  await expect(page.getByText(sentences[1])).toBeVisible();
  await expect(page.getByText(sentences.at(-1)!)).toBeHidden();

  // The same session takes the next prompt.
  await sendPrompt(page, conversations.greeting.prompt);
  await expect(page.getByText(conversations.greeting.reply)).toBeVisible();
});
