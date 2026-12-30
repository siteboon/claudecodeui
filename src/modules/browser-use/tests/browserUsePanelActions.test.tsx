import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import BrowserUsePanel from '@/modules/browser-use/BrowserUsePanel';
import type * as SharedApi from '@/shared/api';

const statusRequest = vi.hoisted(() => vi.fn());
const sessionsRequest = vi.hoisted(() => vi.fn());
const inputRequest = vi.hoisted(() => vi.fn());
const resumeRequest = vi.hoisted(() => vi.fn());
// One object for all renders, because the panel refreshes again when `t` changes.
const translation = vi.hoisted(() => ({ t: (key: string) => key, i18n: { language: 'en' } }));

vi.mock('@/shared/api', async (importOriginal) => ({
  ...await importOriginal<typeof SharedApi>(),
  api: {
    browserUse: {
      status: statusRequest,
      sessions: sessionsRequest,
      sendInput: inputRequest,
      resumeSession: resumeRequest,
    },
  },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => translation }));

const answer = (data: unknown) => new Response(JSON.stringify({ success: true, data }));
const status = {
  enabled: true,
  available: true,
  backend: 'co-browse',
  viewerMode: 'novnc',
  playwrightInstalled: true,
  chromiumInstalled: true,
  coBrowseBrowserInstalled: true,
  noVncInstalled: true,
  installInProgress: false,
  message: '',
};
const session = {
  id: 'session-1',
  status: 'stopped',
  url: 'https://example.com',
  title: 'Example',
  screenshotDataUrl: null,
  createdAt: '2026-12-30T00:00:00.000Z',
  updatedAt: '2026-12-30T00:00:00.000Z',
  lastAction: 'stop',
  message: null,
  backend: 'co-browse',
  viewerAvailable: false,
  createdBy: 'agent',
  profileName: null,
  keepOpenMinutes: 30,
  viewport: null,
  cursor: null,
};

afterEach(cleanup);

test('a session is resumed or deleted only once the running refresh is done', async () => {
  statusRequest.mockImplementation(async () => answer(status));
  sessionsRequest.mockImplementation(async () => answer({ sessions: [session] }));
  render(<BrowserUsePanel isVisible />);
  await screen.findByRole('button', { name: 'browserUse.resume' });
  cleanup();

  // Opened again, the panel shows the list it had while it loads the new one.
  let finishRefresh = (_response: Response) => {};
  sessionsRequest.mockImplementation(() => new Promise<Response>((resolve) => { finishRefresh = resolve; }));
  render(<BrowserUsePanel isVisible />);
  const buttons = [
    screen.getByRole('button', { name: 'browserUse.resume' }),
    ...screen.getAllByRole('button', { name: /browserUse\.delete/ }),
  ] as HTMLButtonElement[];
  assert.ok(buttons.length >= 2);
  assert.deepEqual(buttons.map((button) => button.disabled), buttons.map(() => true));

  finishRefresh(answer({ sessions: [session] }));
  await waitFor(() => assert.deepEqual(buttons.map((button) => button.disabled), buttons.map(() => false)));
  // One request for each time the panel opened, so no other refresh is about to block them again.
  assert.equal(sessionsRequest.mock.calls.length, 2);
});

test('input and Resume wait for each other, so the refresh after either one is not skipped', async () => {
  const openSession = { ...session, id: 'session-2', title: 'Open page', status: 'ready', createdAt: '2026-12-30T00:01:00.000Z' };
  statusRequest.mockImplementation(async () => answer(status));
  sessionsRequest.mockImplementation(async () => answer({ sessions: [openSession, session] }));
  render(<BrowserUsePanel isVisible />);
  // Every session is listed twice: in the sidebar and in the row for narrow screens.
  const select = (title: string) => fireEvent.click(screen.getAllByRole('button', { name: new RegExp(title) })[0]);
  const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
  await screen.findAllByRole('button', { name: /Open page/ });
  select('Open page');
  await waitFor(() => assert.equal(button('browserUse.inputTab').disabled, false));

  let finishInput = (_response: Response) => {};
  inputRequest.mockImplementation(() => new Promise<Response>((resolve) => { finishInput = resolve; }));
  fireEvent.click(button('browserUse.inputTab'));
  select('Example');
  assert.equal(button('browserUse.resume').disabled, true);
  finishInput(answer({ session: openSession }));
  await waitFor(() => assert.equal(button('browserUse.resume').disabled, false));

  let finishResume = (_response: Response) => {};
  resumeRequest.mockImplementation(() => new Promise<Response>((resolve) => { finishResume = resolve; }));
  fireEvent.click(button('browserUse.resume'));
  select('Open page');
  assert.equal(button('browserUse.inputTab').disabled, true);

  const resumedSession = { ...session, status: 'ready' };
  sessionsRequest.mockImplementation(async () => answer({ sessions: [openSession, resumedSession] }));
  finishResume(answer({ session: resumedSession }));
  await waitFor(() => assert.equal(button('browserUse.inputTab').disabled, false));
  select('Example');
  assert.equal(screen.queryByRole('button', { name: 'browserUse.resume' }), null);
});

test('one live region that is always there announces a refresh', async () => {
  statusRequest.mockImplementation(async () => answer(status));
  sessionsRequest.mockImplementation(async () => answer({ sessions: [session] }));
  render(<BrowserUsePanel isVisible />);
  const region = screen.getByRole('status');
  await waitFor(() => assert.equal(region.textContent, ''));

  let finishRefresh = (_response: Response) => {};
  sessionsRequest.mockImplementation(() => new Promise<Response>((resolve) => { finishRefresh = resolve; }));
  fireEvent.click(screen.getByRole('button', { name: 'browserUse.refreshSessions' }));
  assert.equal(screen.getByRole('status'), region);
  assert.equal(region.textContent, 'browserUse.refreshingSessions');
  finishRefresh(answer({ sessions: [session] }));
  await waitFor(() => assert.equal(region.textContent, ''));
});
