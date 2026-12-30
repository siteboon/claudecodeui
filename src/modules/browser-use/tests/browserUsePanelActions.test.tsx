import assert from 'node:assert/strict';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import BrowserUsePanel from '@/modules/browser-use/BrowserUsePanel';
import type * as SharedApi from '@/shared/api';

const statusRequest = vi.hoisted(() => vi.fn());
const sessionsRequest = vi.hoisted(() => vi.fn());
// One object for all renders, because the panel refreshes again when `t` changes.
const translation = vi.hoisted(() => ({ t: (key: string) => key, i18n: { language: 'en' } }));

vi.mock('@/shared/api', async (importOriginal) => ({
  ...await importOriginal<typeof SharedApi>(),
  api: { browserUse: { status: statusRequest, sessions: sessionsRequest } },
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
