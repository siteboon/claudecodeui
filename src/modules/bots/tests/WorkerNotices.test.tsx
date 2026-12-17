import assert from 'node:assert/strict';

import { fireEvent, render, screen, within } from '@testing-library/react';
import { test, vi } from 'vitest';

import { BotAutomations } from '@/modules/bots/BotAutomations';
import { api } from '@/shared/api';
import type { BotSummary } from '@/shared/types';

const translate = (key: string) => key;
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }));

test('worker notices open their own sessions even after the corresponding rules are removed', async () => {
  const bot: BotSummary = { id: 'a', name: 'QA', homePath: '/bot', sessionId: 'home', provider: 'codex', model: '', effort: '' };
  const data = {
    approvals: [], rules: [], projects: [],
    notices: [
      { id: 'b', kind: 'worker', workerSession: 'two', workerTitle: 'QA · B', message: 'Done' },
      { id: 'a', kind: 'worker', workerSession: 'one', workerTitle: 'QA · A', message: 'Done' },
      { id: 'c', kind: 'workerFailure', workerSession: 'three', workerTitle: 'QA · C', message: 'Review C' },
      { id: 'd', kind: 'workerFailure', workerSession: null, message: 'Review D' },
      { id: 'legacy', kind: 'worker', message: 'Legacy result' },
      { id: 'memory', kind: 'memory', message: 'A note' },
    ].map(item => ({ ...item, createdAt: 1, dismissed: 0 })),
  };
  vi.spyOn(api.bots, 'automations').mockImplementation(async () => Response.json({ success: true, data }));
  const run = vi.spyOn(api.bots, 'automate');
  const open = vi.fn();
  render(<BotAutomations bot={bot} home onOpen={open} />);
  for (const title of ['QA · B', 'QA · A', 'QA · C']) {
    fireEvent.click(screen.getByRole('button', { name: 'title' }));
    const card = (await screen.findByText(title)).closest('article');
    assert.ok(card);
    assert.ok(screen.getByText('noWorkerSession'));
    assert.equal(screen.getAllByRole('button', { name: 'openWorker' }).length, 3);
    fireEvent.click(within(card).getByRole('button', { name: 'openWorker' }));
  }
  assert.deepEqual(open.mock.calls, [['two'], ['one'], ['three']]);
  assert.equal(run.mock.calls.length, 0);
});
