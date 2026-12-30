import { conversations } from '../fake-agents/conversations.mjs';
import { addProject, createProjectFolder, openView, sendPrompt, stopButton } from '../support/app.js';
import { expect, test } from '../support/journey.js';

// The terminal normally draws its text with WebGL, as pixels a test cannot
// read. Without WebGL it draws the same screen with HTML elements, which is
// also what a browser that has no WebGL shows.
test.use({ launchOptions: { args: ['--disable-3d-apis'] } });

test('the Shell tab opens Claude in a terminal on the open session, and a prompt typed there reaches the chat', async ({ page }) => {
  const { prompt, reply } = conversations.greeting;
  const next = conversations.followUp;

  await addProject(page, createProjectFolder('terminal'));
  await sendPrompt(page, prompt);
  await expect(page.getByText(reply)).toBeVisible();
  await expect(stopButton(page)).toBeHidden();

  await openView(page, 'Shell');

  // In the Shell tab Claude is the `claude` command, started on the session of the chat.
  // The terminal's screen has no role or label to find it by: `.xterm` is the
  // class xterm.js gives the element it draws the screen into.
  const terminal = page.locator('.xterm');
  await expect(terminal).toContainText(`Resumed the conversation that began with "${prompt}".`);

  await terminal.click();
  await page.keyboard.type(next.prompt);
  await page.keyboard.press('Enter');
  await expect(terminal).toContainText(next.reply);

  await openView(page, 'Chat');

  await expect(page.getByText(next.prompt, { exact: true })).toBeVisible();
  await expect(page.getByText(next.reply)).toBeVisible();
});
