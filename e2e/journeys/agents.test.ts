import type { Page } from '@playwright/test';

import {
  antigravityConversations,
  codexConversations,
  cursorConversations,
  openCodeConversations,
} from '../fake-agents/conversations.mjs';
import {
  AGENTS,
  addProject,
  agentLaunches,
  choosePermissionMode,
  composer,
  createProjectFolder,
  sendPrompt,
  stopButton,
  turnsStopped,
} from '../support/app.js';
import { expect, test } from '../support/journey.js';

// The chat with each agent that is not Claude. CloudCLI runs every one of them
// in its own way and reads its history from the agent's own files, so each has
// its own fake (e2e/fake-agents) and the same journeys. A fake signs its replies
// with its name: a prompt that went to another agent would get another reply.
const OTHER_AGENTS = [
  { agent: 'codex', conversations: codexConversations },
  { agent: 'cursor', conversations: cursorConversations },
  { agent: 'opencode', conversations: openCodeConversations },
  { agent: 'antigravity', conversations: antigravityConversations },
] as const;

/** Waits for the page to read the chat with this reply saved in it. Gives the time the reply was saved with. */
async function savedReply(page: Page, reply: string): Promise<string> {
  const response = await page.waitForResponse(async (candidate) =>
    /\/sessions\/[^/]+\/messages/.test(candidate.url()) && (await candidate.text()).includes(reply));
  const { data } = await response.json() as { data: { messages: { content?: string; timestamp: string }[] } };
  return data.messages.find(({ content }) => content === reply)!.timestamp;
}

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

    const replyIsSaved = savedReply(page, next.reply);
    await sendPrompt(page, next.prompt);
    // The reply is shown as it arrives and then read back from what the agent
    // saved. Once the saved one is there, the first one has to be gone.
    await expect(page.locator(`[data-message-timestamp="${await replyIsSaved}"]`).getByText(next.reply)).toBeVisible();
    await expect(page.getByText(next.reply)).toHaveCount(1);
    await expect(page.getByText(next.prompt, { exact: true })).toHaveCount(1);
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

// CloudCLI runs Antigravity in two ways. A chat that may have to ask for an
// approval, as in the journeys above, talks to the CLI in a way that can ask.
// With Bypass Permissions there is nothing to ask, and the CLI is run the way
// the Agent API runs it: other arguments in, other messages back.
test('a prompt sent to Antigravity with Bypass Permissions gets a reply, shown once, and the conversation survives a reload', async ({ page }) => {
  const { prompt, reply } = antigravityConversations.greeting;

  await addProject(page, createProjectFolder('antigravity-bypass'), 'antigravity');
  await choosePermissionMode(page, 'antigravity', 'Bypass Permissions');
  const launchesBefore = agentLaunches('antigravity').length;
  const replyIsSaved = savedReply(page, reply);
  await sendPrompt(page, prompt);

  // The reply is shown as it arrives and then read back from what the agent
  // saved. Once the saved one is there, the first one has to be gone.
  await expect(page.locator(`[data-message-timestamp="${await replyIsSaved}"]`).getByText(reply)).toBeVisible();
  await expect(page.getByText(reply)).toHaveCount(1);
  await expect(stopButton(page)).toBeHidden();
  // The CLI itself was told to ask for nothing.
  expect(agentLaunches('antigravity').slice(launchesBefore)).toContainEqual(
    expect.arrayContaining(['--dangerously-skip-permissions']),
  );

  await page.reload();

  await expect(page.getByText(prompt, { exact: true })).toBeVisible();
  await expect(page.getByText(reply)).toBeVisible();
  await expect(composer(page, 'antigravity')).toBeVisible();
});

test('Codex accepts a steering message during the same running turn and retains it after reload', async ({ page }) => {
  const { prompt, reply } = codexConversations.steering;
  const sentences = reply.match(/Part \d+ of [^.]+\./g) ?? [];
  const correction = 'Change direction without starting a new turn.';
  await addProject(page, createProjectFolder('codex-steering'), 'codex');
  await sendPrompt(page, prompt);
  await expect(page.getByText(sentences[0]!)).toBeVisible();
  await composer(page, 'codex').fill(correction);
  await page.getByRole('button', { name: 'Send options' }).click();
  await page.getByRole('menuitem', { name: /Steer/ }).click();
  await expect(page.getByText(correction, { exact: true })).toBeVisible();
  await expect(stopButton(page)).toBeVisible();
  await expect(stopButton(page)).toBeHidden();
  await page.reload();
  await expect(page.getByText(correction, { exact: true })).toHaveCount(1);
  await expect(page.getByText(prompt, { exact: true })).toHaveCount(1);
});
