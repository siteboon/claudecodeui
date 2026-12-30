import { codexConversations, cursorConversations, openCodeConversations } from '../fake-agents/conversations.mjs';
import { AGENTS, addProject, composer, createProjectFolder, sendPrompt, stopButton, turnsStopped } from '../support/app.js';
import { expect, test } from '../support/journey.js';

// The chat with each agent that is not Claude. CloudCLI runs every one of them
// in its own way and reads its history from the agent's own files, so each has
// its own fake (e2e/fake-agents) and the same journeys. A fake signs its replies
// with its name: a prompt that went to another agent would get another reply.
const OTHER_AGENTS = [
  { agent: 'codex', conversations: codexConversations },
  { agent: 'cursor', conversations: cursorConversations },
  { agent: 'opencode', conversations: openCodeConversations },
] as const;

for (const { agent, conversations } of OTHER_AGENTS) {
  const { name } = AGENTS[agent];

  test(`a prompt sent to ${name} gets a reply from ${name}, and the conversation survives a reload`, async ({ page }) => {
    const { prompt, reply } = conversations.greeting;

    await addProject(page, createProjectFolder(`${agent}-chat`), agent);
    await sendPrompt(page, prompt);

    await expect(page.getByText(reply)).toBeVisible();
    await expect(page).toHaveURL(/\/session\//);
    await expect(stopButton(page)).toBeHidden();

    await page.reload();

    // Both sides of the conversation are read back from what the agent itself keeps,
    // and the chat is still with the agent that started it.
    await expect(page.getByText(prompt, { exact: true })).toBeVisible();
    await expect(page.getByText(reply)).toBeVisible();
    await expect(composer(page, agent)).toBeVisible();
  });

  test(`a reply from ${name} can be stopped while it is being written, and the chat carries on afterwards`, async ({ page }) => {
    const { prompt, reply } = conversations.longAnswer;
    const sentences = reply.match(/Part \d+ of [^.]+\./g) ?? [];

    await addProject(page, createProjectFolder(`${agent}-interrupted`), agent);
    const stoppedBefore = turnsStopped(agent);
    await sendPrompt(page, prompt);

    await expect(page.getByText(sentences[1])).toBeVisible();
    await stopButton(page).click();

    await expect(stopButton(page)).toBeHidden();
    // The agent itself was told to stop, not only the page.
    await expect.poll(() => turnsStopped(agent)).toBe(stoppedBefore + 1);
    // What was written stays, and nothing more arrives.
    await expect(page.getByText(sentences[1])).toBeVisible();
    await expect(page.getByText(sentences.at(-1)!)).toBeHidden();

    // The same session takes the next prompt.
    await sendPrompt(page, conversations.greeting.prompt);
    await expect(page.getByText(conversations.greeting.reply)).toBeVisible();
  });
}

// Cursor is not in this list yet: after a second prompt in a Cursor session the
// app shows the reply twice until the page is reloaded.
const AGENTS_THAT_CARRY_A_SESSION_ON = OTHER_AGENTS.filter(({ agent }) => agent !== 'cursor');

for (const { agent, conversations } of AGENTS_THAT_CARRY_A_SESSION_ON) {
  const { name } = AGENTS[agent];

  test(`a session with ${name} is carried on after a reload, in the same session`, async ({ page }) => {
    const first = conversations.greeting;
    const next = conversations.followUp;

    await addProject(page, createProjectFolder(`${agent}-carried-on`), agent);
    await sendPrompt(page, first.prompt);
    await expect(page.getByText(first.reply)).toBeVisible();
    await expect(page).toHaveURL(/\/session\//);
    await expect(stopButton(page)).toBeHidden();
    const sessionUrl = page.url();

    // From here on nothing is left in the page's memory: the session comes from the server.
    await page.reload();
    await expect(page.getByText(first.reply)).toBeVisible();

    await sendPrompt(page, next.prompt);
    await expect(page.getByText(next.reply)).toBeVisible();
    await expect(stopButton(page)).toBeHidden();

    await page.reload();

    // The agent was asked to resume its session: the reply landed in it,
    // and the project still has one session, not two.
    await expect(page).toHaveURL(sessionUrl);
    await expect(page.getByText(first.reply)).toBeVisible();
    await expect(page.getByText(next.reply)).toBeVisible();
    await expect(page.getByRole('button', { name: new RegExp(`^${agent}-carried-on 1 `) })).toBeVisible();
  });
}
