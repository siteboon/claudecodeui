import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { test, vi } from 'vitest';

import { BotList } from '@/modules/bots';
import { api } from '@/shared/api';

const translate = (key: string) => key;
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }));

const bot = { id: 'a', sessionId: 'chat1', name: 'Reviewer', provider: 'codex' };
const details = { ...bot, revision: 'revision', role: 'Review releases', memory: 'One change at a time' };
const ok = (data: unknown) => new Response(JSON.stringify({ success: true, data }));

test('creating a bot opens its Home Chat and a fresh chat uses the new session ID', async () => {
  vi.spyOn(api.bots, 'list').mockResolvedValue(ok([]));
  const create = vi.spyOn(api.bots, 'create').mockResolvedValue(ok(bot));
  const chat = vi.spyOn(api.bots, 'chat').mockResolvedValueOnce(ok(bot)).mockResolvedValueOnce(ok({ ...bot, sessionId: 'chat2' }));
  const open = vi.fn();
  render(<BotList onOpen={open} />);
  const createButton = screen.getByRole('button', { name: 'create' });
  await waitFor(() => assert.ok(!createButton.hasAttribute('disabled')));
  fireEvent.click(createButton);
  fireEvent.change(screen.getByLabelText('name'), { target: { value: bot.name } });
  fireEvent.change(screen.getByLabelText('agent'), { target: { value: 'codex' } });
  fireEvent.change(screen.getByLabelText('role'), { target: { value: details.role } });
  fireEvent.click(screen.getByRole('button', { name: 'start' }));
  await waitFor(() => assert.equal(open.mock.calls.length, 1));
  assert.deepEqual(create.mock.calls[0][0], { name: bot.name, provider: 'codex', role: details.role, memory: '' });
  fireEvent.click(screen.getByText(bot.name));
  await waitFor(() => assert.equal(open.mock.calls.length, 2));
  fireEvent.click(screen.getByRole('button', { name: 'fresh' }));
  await waitFor(() => assert.equal(open.mock.calls.length, 3));
  assert.deepEqual(chat.mock.calls, [['a', false], ['a', true]]);
  assert.deepEqual(open.mock.calls, [['chat1'], ['chat1'], ['chat2']]);
});

test('editing preserves the revision and removing a bot requires confirmation', async () => {
  vi.spyOn(api.bots, 'list').mockResolvedValue(ok([bot]));
  vi.spyOn(api.bots, 'details').mockImplementation(async () => ok(details));
  const update = vi.spyOn(api.bots, 'update').mockResolvedValue(ok(bot));
  const remove = vi.spyOn(api.bots, 'remove').mockResolvedValue(ok({ removed: true }));
  render(<BotList onOpen={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'settings' }));
  fireEvent.change(await screen.findByDisplayValue(details.memory), { target: { value: 'Remember this' } });
  fireEvent.click(screen.getByRole('button', { name: 'save' }));
  await waitFor(() => assert.ok(!screen.queryByRole('dialog')));
  assert.deepEqual(update.mock.calls[0], ['a', {
    name: bot.name, role: details.role, memory: 'Remember this', revision: details.revision,
  }]);
  fireEvent.click(screen.getByRole('button', { name: 'settings' }));
  fireEvent.click(await screen.findByRole('button', { name: 'remove' }));
  assert.equal(remove.mock.calls.length, 0);
  fireEvent.click(screen.getByRole('button', { name: 'confirm' }));
  await waitFor(() => assert.ok(!screen.queryByText(bot.name)));
  assert.deepEqual(remove.mock.calls, [['a']]);
});

test('a missing profile still allows explicit removal without saving empty files', async () => {
  vi.spyOn(api.bots, 'list').mockResolvedValue(ok([bot]));
  vi.spyOn(api.bots, 'details').mockResolvedValue(new Response(JSON.stringify({
    error: { code: 'BOT_HOME_UNAVAILABLE', message: 'Missing profile' },
  }), { status: 409 }));
  const remove = vi.spyOn(api.bots, 'remove').mockResolvedValue(ok({ removed: true }));
  render(<BotList onOpen={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'settings' }));
  assert.equal((await screen.findByRole('alert')).textContent, 'Missing profile');
  assert.ok(!screen.queryByRole('button', { name: 'save' }));
  assert.equal(remove.mock.calls.length, 0);
  fireEvent.click(screen.getByRole('button', { name: 'confirm' }));
  await waitFor(() => assert.ok(!screen.queryByText(bot.name)));
  assert.deepEqual(remove.mock.calls, [['a']]);
});
