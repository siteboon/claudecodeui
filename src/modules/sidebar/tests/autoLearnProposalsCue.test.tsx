import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import SidebarCollapsed from '@/modules/sidebar/SidebarCollapsed';
import SidebarFooter from '@/modules/sidebar/SidebarFooter';
import { AUTO_LEARN_PROPOSALS_CHANGED_EVENT } from '@/shared/constants';

/**
 * Auto learn proposals arrive minutes after a session, with Settings closed.
 * The sidebar shows that some wait, and its row opens Settings on that page.
 */

const t = i18n.getFixedT('en', 'sidebar');

/** Answers the count request with whatever `waiting.count` holds at that moment. */
function stubProposalCount(waiting: { count: number }) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    assert.ok(String(input).endsWith('/api/auto-learn/proposals/count'));
    return new Response(JSON.stringify({ count: waiting.count }));
  }));
}

const renderFooter = (onShowSettings: (tab?: string) => void) => render(
  <SidebarFooter
    updateAvailable={false}
    restartRequired={false}
    releaseInfo={null}
    latestVersion={null}
    currentVersion="1.0.0"
    onShowVersionModal={() => undefined}
    onShowSettings={onShowSettings}
    t={t}
  />,
);

afterEach(() => {
  vi.unstubAllGlobals();
});

test('the footer shows how many proposals wait, and its row opens Settings on Auto learn', async () => {
  const waiting = { count: 3 };
  stubProposalCount(waiting);
  const onShowSettings = vi.fn();
  renderFooter(onShowSettings);

  // The desktop and the mobile layout each carry the row.
  const rows = await screen.findAllByText('3 proposals to review');
  fireEvent.click(rows[0]);
  assert.deepEqual(onShowSettings.mock.calls, [['autoLearn']]);

  // The plain Settings button names no page.
  fireEvent.click(screen.getAllByText('Settings')[0]);
  assert.deepEqual(onShowSettings.mock.calls[1], []);

  // A decision made in Settings is counted at once.
  waiting.count = 1;
  window.dispatchEvent(new Event(AUTO_LEARN_PROPOSALS_CHANGED_EVENT));
  assert.ok((await screen.findAllByText('1 proposal to review')).length > 0);

  waiting.count = 0;
  window.dispatchEvent(new Event(AUTO_LEARN_PROPOSALS_CHANGED_EVENT));
  await waitFor(() => assert.equal(screen.queryAllByText(/to review/).length, 0));
});

test('with nothing waiting the footer has no proposals row', async () => {
  stubProposalCount({ count: 0 });
  const { container } = renderFooter(() => undefined);

  await waitFor(() => assert.equal(vi.mocked(fetch).mock.calls.length, 1));
  assert.equal(screen.queryAllByText(/to review/).length, 0);
  assert.equal(container.textContent?.includes('Auto learn'), false);
});

test('a count answer from before a decision does not replace the newer one', async () => {
  // The first check is answered late: after the check a decision caused.
  let answerFirstCheck = (_response: Response) => undefined as void;
  let checks = 0;
  vi.stubGlobal('fetch', vi.fn(() => {
    checks += 1;
    return checks === 1
      ? new Promise<Response>((resolve) => { answerFirstCheck = resolve; })
      : Promise.resolve(new Response(JSON.stringify({ count: 0 })));
  }));
  renderFooter(() => undefined);
  await waitFor(() => assert.equal(checks, 1));

  window.dispatchEvent(new Event(AUTO_LEARN_PROPOSALS_CHANGED_EVENT));
  await waitFor(() => assert.equal(checks, 2));
  answerFirstCheck(new Response(JSON.stringify({ count: 1 })));
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(screen.queryAllByText(/to review/).length, 0);
});

test('the collapsed sidebar shows the cue as an icon that opens Settings on Auto learn', async () => {
  stubProposalCount({ count: 2 });
  const onShowSettings = vi.fn();
  render(
    <SidebarCollapsed
      onExpand={() => undefined}
      onShowSettings={onShowSettings}
      updateAvailable={false}
      restartRequired={false}
      onShowVersionModal={() => undefined}
      t={t}
    />,
  );

  fireEvent.click(await screen.findByRole('button', { name: '2 proposals to review' }));
  assert.deepEqual(onShowSettings.mock.calls, [['autoLearn']]);
});
