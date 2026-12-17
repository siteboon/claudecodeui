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

test('decisions remain separate from tool approvals and only the selected question is resolved', async () => {
  const bot: BotSummary = { id: 'a', name: 'QA', homePath: '/bot', sessionId: 'home', provider: 'codex', model: '', effort: '' };
  const notices = ['A', 'B'].map(id => ({
    id, kind: 'decision', workerSession: 'worker-' + id, workerTitle: id, message: id + '?', createdAt: 10, dismissed: 0,
  }));
  const data = { rules: [], projects: [], approvals: [{ sessionId: 'approve', title: 'Permission' }], notices };
  const response = () => Response.json({ success: true, data });
  vi.spyOn(api.bots, 'automations').mockImplementation(async () => response());
  const dismiss = vi.spyOn(api.bots, 'dismiss').mockImplementation(async (_, id) => {
    data.notices.find(item => item.id === id)!.dismissed = 1;
    return response();
  });
  const open = vi.fn();
  render(<BotAutomations bot={bot} home onOpen={open} />);
  fireEvent.click(screen.getByRole('button', { name: 'title' }));
  const card = (await screen.findByText('A?')).closest('article');
  assert.ok(card);
  fireEvent.click(within(card).getByRole('button', { name: 'resolve' }));
  await screen.findByText('decision · 1');
  assert.equal(screen.queryByText('A?'), null);
  assert.ok(screen.getByText('B?'));
  assert.ok(screen.getByText(/Permission/));
  assert.deepEqual(dismiss.mock.calls, [['a', 'A', true]]);
  assert.deepEqual(open.mock.calls, []);
  fireEvent.click(screen.getByRole('button', { name: 'answerWorker' }));
  assert.deepEqual(open.mock.calls, [['worker-B']]);
});

function workerCard(detail: string) {
  const card = screen.getByText(detail).closest('section');
  assert.ok(card);
  return within(card);
}

test('only the matching sent worker shows a decision until it is resolved, even with identical titles', async () => {
  const bot: BotSummary = { id: 'a', name: 'QA', homePath: '/bot', sessionId: 'home', provider: 'codex', model: '', effort: '' };
  const data = {
    projects: [],
    approvals: [{ sessionId: 'worker-B', title: 'Permission' }],
    rules: ['B', 'A'].map(id => ({
      id, kind: 'worker', state: 'sent', workerSession: 'worker-' + id, prompt: 'Review', detail: 'Result ' + id,
    })),
    notices: [{
      id: 'question', kind: 'decision', workerSession: 'worker-A', workerTitle: 'Review',
      message: 'Proceed?', createdAt: 10, dismissed: 0,
    }],
  };
  const response = () => Response.json({ success: true, data });
  vi.spyOn(api.bots, 'automations').mockImplementation(async () => response());
  const dismiss = vi.spyOn(api.bots, 'dismiss').mockImplementation(async () => {
    data.notices[0].dismissed = 1;
    return response();
  });
  const open = vi.fn();
  render(<BotAutomations bot={bot} home onOpen={open} />);
  fireEvent.click(screen.getByRole('button', { name: 'title' }));
  await screen.findByText('Proceed?');
  assert.ok(workerCard('Result B').getByText('finished'));
  assert.ok(workerCard('Result A').getByText('decision'));
  assert.equal(workerCard('Result A').queryByText('finished'), null);
  assert.ok(screen.getByRole('button', { name: 'needs · Permission' }));

  fireEvent.click(workerCard('Result A').getByRole('button', { name: 'openWorker' }));
  assert.deepEqual(open.mock.calls, [['worker-A']]);
  fireEvent.click(screen.getByRole('button', { name: 'title' }));
  fireEvent.click(await screen.findByRole('button', { name: 'resolve' }));
  await workerCard('Result A').findByText('finished');
  assert.equal(screen.queryByText('Proceed?'), null);
  assert.equal(workerCard('Result A').queryByText('decision'), null);
  assert.deepEqual(dismiss.mock.calls, [['a', 'question', true]]);
  fireEvent.click(screen.getByRole('button', { name: 'needs · Permission' }));
  assert.deepEqual(open.mock.calls, [['worker-A'], ['worker-B']]);
});

test('decisions cannot match missing sessions or mask error, interrupted and running worker states', async () => {
  const bot: BotSummary = { id: 'a', name: 'QA', homePath: '/bot', sessionId: 'home', provider: 'codex', model: '', effort: '' };
  const rules = [
    { id: 'missing', state: 'sent', workerSession: null },
    { id: 'empty', state: 'sent', workerSession: '' },
    ...['error', 'interrupted', 'running'].map(state => ({ id: state, state, workerSession: 'worker-' + state })),
  ].map(rule => ({ ...rule, kind: 'worker', prompt: 'Review', detail: 'Result ' + rule.id }));
  const notices = rules.map(({ id, workerSession }) => ({
    id, kind: 'decision', workerSession, workerTitle: 'Review', message: 'Proceed?', createdAt: 10, dismissed: 0,
  }));
  const data = { approvals: [], projects: [], rules, notices };
  vi.spyOn(api.bots, 'automations').mockImplementation(async () => Response.json({ success: true, data }));
  render(<BotAutomations bot={bot} home onOpen={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'title' }));
  await screen.findByText('decision · 5');
  for (const { detail, state } of rules) {
    assert.ok(workerCard(detail).getByText(state === 'sent' ? 'finished' : 'state.' + state));
    assert.equal(workerCard(detail).queryByText('decision'), null);
  }
});
