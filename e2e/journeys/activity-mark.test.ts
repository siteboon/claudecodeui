// The amber dot on a session's row in the sidebar: there is something in the
// session that the user has not seen.
//
// The server tells the page about a reply twice. Once as Claude writes it, and
// once more some seconds after it ended, when the server has found what Claude
// wrote to disk and announces the session again. The server looks at the disk
// every few seconds, so these journeys wait for that second announcement where
// they need it to have arrived.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import type { Page } from '@playwright/test';

import { conversations } from '../fake-agents/conversations.mjs';
import { addProject, createProjectFolder, sendPrompt, stopButton } from '../support/app.js';
import { FAKE_CLAUDE_FILE, HOME_DIRECTORY } from '../support/environment.js';
import { expect, test } from '../support/journey.js';

test('a reply that was read does not mark its session when the user moves on', async ({ page }) => {
  const first = conversations.greeting;
  const second = conversations.projectName;
  const { transcriptsAnnounced } = watchSessionEvents(page);

  await addProject(page, createProjectFolder('activity-mark-read'));
  await sendPrompt(page, first.prompt);
  await expect(page.getByText(first.reply)).toBeVisible();
  await expect(stopButton(page)).toBeHidden();
  const firstSession = sessionInView(page);

  // The user is elsewhere when the server announces the first session again.
  await page.getByRole('button', { name: 'New Session' }).click();
  await expect.poll(() => transcriptsAnnounced(firstSession)).toBeGreaterThan(0);

  // The page takes what the server sends in order, so with this reply on
  // screen it has dealt with that announcement.
  await sendPrompt(page, second.prompt);
  await expect(page.getByText(second.reply)).toBeVisible();
  await expect(stopButton(page)).toBeHidden();
  const secondSession = sessionInView(page);
  await expect(marks(page)).toHaveCount(0);

  // The same for the second session, with the user back in the first.
  await page.getByRole('link', { name: /Say hello to the/ }).click();
  await expect(page.getByText(first.reply)).toBeVisible();
  await expect.poll(() => transcriptsAnnounced(secondSession)).toBeGreaterThan(0);
  await sendPrompt(page, conversations.followUp.prompt);
  await expect(page.getByText(conversations.followUp.reply)).toBeVisible();
  await expect(marks(page)).toHaveCount(0);
});

test('the mark of a reply that ended out of view goes when the session is opened, and does not come back', async ({ page }) => {
  const { prompt, reply } = conversations.oneSentence;
  const { turnsEnded, transcriptsAnnounced } = watchSessionEvents(page);

  await addProject(page, createProjectFolder('activity-mark-out-of-view'));
  await sendPrompt(page, prompt);
  // The first words of it are there.
  await expect(page.getByText(reply.slice(0, reply.indexOf(' repository')))).toBeVisible();
  await expect(page).toHaveURL(/\/session\//);
  const session = sessionInView(page);

  // The user leaves while Claude is still writing. What it writes from here on is new to them.
  await page.getByRole('button', { name: 'New Session' }).click();
  await expect(marks(page)).toHaveCount(1);
  await expect.poll(() => turnsEnded(session)).toBe(1);
  await expect(marks(page)).toHaveCount(1);

  // They read the reply and leave again, before the server has announced the session again.
  await page.getByRole('link', { name: /Describe this project/ }).click();
  await expect(page.getByText(reply)).toBeVisible();
  await expect(marks(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'New Session' }).click();
  await expect.poll(() => transcriptsAnnounced(session)).toBeGreaterThan(0);

  // With this reply on screen, the page has dealt with that announcement.
  await sendPrompt(page, conversations.greeting.prompt);
  await expect(page.getByText(conversations.greeting.reply)).toBeVisible();
  await expect(marks(page)).toHaveCount(0);
});

test('a session that Claude carried on in a terminal is marked, until it is opened', async ({ page }) => {
  const { prompt, reply } = conversations.projectName;

  const folder = createProjectFolder('activity-mark-terminal');
  await addProject(page, folder);
  await sendPrompt(page, prompt);
  await expect(page.getByText(reply)).toBeVisible();
  await expect(stopButton(page)).toBeHidden();
  await page.getByRole('button', { name: 'New Session' }).click();

  // The app takes no part in this turn. It learns of it from the transcript alone.
  askClaudeOutsideTheApp(folder, prompt, conversations.moreNames.prompt);
  await expect(marks(page)).toHaveCount(1);

  await page.getByRole('link', { name: /Suggest a name/ }).click();
  await expect(page.getByText(conversations.moreNames.reply)).toBeVisible();
  await expect(marks(page)).toHaveCount(0);
});

/** The marks in the sidebar. Each journey has a project of its own, so they are its sessions'. */
function marks(page: Page) {
  return page.getByRole('status', { name: 'Session needs attention' });
}

/** The id of the session the page shows, which is the last part of its address. */
function sessionInView(page: Page): string {
  const sessionId = /\/session\/([^/?#]+)/.exec(page.url())?.[1];
  if (!sessionId) {
    throw new Error(`The page shows no session: ${page.url()}`);
  }
  return sessionId;
}

/**
 * Listens to what the server sends the page about each session, and answers
 * two questions the page itself shows nothing of: how many turns of a session
 * have ended, and how many times the server has announced the session again
 * since its last turn ended. A journey that has to wait for either asks here.
 */
function watchSessionEvents(page: Page) {
  const kindsBySession = new Map<string, string[]>();
  page.on('websocket', (socket) => {
    socket.on('framereceived', ({ payload }) => {
      let event: { kind?: unknown; sessionId?: unknown };
      try {
        event = JSON.parse(String(payload));
      } catch {
        return;
      }
      if (typeof event.kind === 'string' && typeof event.sessionId === 'string') {
        kindsBySession.set(event.sessionId, [...(kindsBySession.get(event.sessionId) ?? []), event.kind]);
      }
    });
  });
  const kindsOf = (sessionId: string) => kindsBySession.get(sessionId) ?? [];

  return {
    turnsEnded: (sessionId: string) => kindsOf(sessionId).filter((kind) => kind === 'complete').length,
    transcriptsAnnounced: (sessionId: string) => {
      const kinds = kindsOf(sessionId);
      const turnEnded = kinds.lastIndexOf('complete');
      return turnEnded === -1 ? 0 : kinds.slice(turnEnded + 1).filter((kind) => kind === 'session_upserted').length;
    },
  };
}

/**
 * Has Claude take one more prompt in a session of a project, started by this
 * test and not by the app, as when someone carries a conversation on in a
 * terminal. `firstPrompt` says which session: the one that began with it.
 */
function askClaudeOutsideTheApp(projectFolder: string, firstPrompt: string, prompt: string) {
  // Claude keeps a project's transcripts in a folder named after the project's path.
  const transcriptsFolder = path.join(
    HOME_DIRECTORY,
    '.claude',
    'projects',
    fs.realpathSync(projectFolder).replace(/[^a-zA-Z0-9]/g, '-'),
  );
  const transcript = fs
    .readdirSync(transcriptsFolder)
    .filter((name) => name.endsWith('.jsonl'))
    .find((name) => fs.readFileSync(path.join(transcriptsFolder, name), 'utf8').includes(firstPrompt));
  if (!transcript) {
    throw new Error(`No session of ${projectFolder} began with "${firstPrompt}".`);
  }

  // The fake answers the prompts on its input and ends when the input does.
  execFileSync(
    process.execPath,
    [FAKE_CLAUDE_FILE, '--input-format', 'stream-json', '--resume', path.basename(transcript, '.jsonl')],
    {
      cwd: projectFolder,
      env: { PATH: process.env.PATH, HOME: HOME_DIRECTORY },
      input: `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] } })}\n`,
    },
  );
}
