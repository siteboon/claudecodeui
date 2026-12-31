import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import { BotCatalogProvider, BotChatTabs, BotList } from '@/modules/bots';
import { api } from '@/shared/api';

const translate = (key: string, options?: { count?: number }) =>
  options?.count === undefined ? key : `${key} ${options.count}`;
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }));

const bot = { model: 'test-model', effort: 'high', homePath: '/bot', id: 'a', sessionId: 'chat1', name: 'Reviewer', provider: 'codex' };
const details = { ...bot, projectIds: [], revision: 'revision', role: 'Review releases', memory: 'One change at a time' };
const ok = (data: unknown) => new Response(JSON.stringify({ success: true, data }));

beforeEach(() => {
  vi.spyOn(api.bots, 'activity').mockImplementation(async () => ok([]));
  vi.spyOn(api.providers, 'models').mockImplementation(async () => ok({ models: {
    OPTIONS: [{ value: 'test-model', label: 'Demo', effort: { values: [{ value: 'high' }, { value: 'low' }] } }],
  } }));
});

test('role presets are labelled as a group and preserve a custom bot name', async () => {
  vi.spyOn(api.bots, 'list').mockResolvedValue(ok([]));
  render(<BotCatalogProvider><BotList onOpen={vi.fn()} /></BotCatalogProvider>);
  const create = screen.getByRole('button', { name: 'create' });
  await waitFor(() => assert.ok(!create.hasAttribute('disabled')));
  fireEvent.click(create);
  const presets = screen.getByRole('group', { name: 'templates.label' });
  assert.equal(within(presets).getAllByRole('button').length, 3);
  fireEvent.change(screen.getByLabelText('name'), { target: { value: 'My bot' } });
  fireEvent.click(within(presets).getByRole('button', { name: 'templates.planner' }));
  assert.ok(screen.getByDisplayValue('My bot'));
  assert.ok(screen.getByDisplayValue('templates.plannerRole'));
  assert.equal(screen.queryByRole('group', { name: 'templates.label' }), null);
});

test('all 24 templates fill a local draft and protect user edits before creation', async () => {
  vi.spyOn(api.bots, 'list').mockResolvedValue(ok([]));
  const create = vi.spyOn(api.bots, 'create').mockResolvedValue(ok(bot));
  const automate = vi.spyOn(api.bots, 'automate').mockResolvedValue(ok({}));
  render(<BotCatalogProvider><BotList onOpen={vi.fn()} /></BotCatalogProvider>);
  const start = screen.getByRole('button', { name: 'create' });
  await waitFor(() => assert.ok(!start.hasAttribute('disabled')));
  fireEvent.click(start);
  const picker = screen.getByLabelText('templates.all') as HTMLSelectElement;
  const roles = Array.from(picker.options, (option) => option.value).filter(Boolean);
  assert.equal(new Set(roles).size, 24);
  const name = screen.getByLabelText('name') as HTMLInputElement;
  const role = screen.getByLabelText('role') as HTMLTextAreaElement;
  for (const key of roles) {
    fireEvent.change(picker, { target: { value: key } });
    assert.equal(name.value, 'templates.' + key);
    assert.equal(role.value, 'templates.' + key + 'Role');
  }
  fireEvent.change(picker, { target: { value: '' } });
  assert.equal(role.value, '');
  assert.equal(name.value, '');
  fireEvent.change(name, { target: { value: 'Help desk' } });
  fireEvent.change(screen.getByLabelText('memory'), { target: { value: 'Keep it short' } });
  fireEvent.change(picker, { target: { value: 'triage' } });
  fireEvent.change(picker, { target: { value: 'support' } });
  fireEvent.change(role, { target: { value: 'Use verified steps' } });
  assert.equal(screen.queryByLabelText('templates.all'), null);
  assert.equal(create.mock.calls.length, 0);
  fireEvent.click(screen.getByRole('button', { name: 'start' }));
  await waitFor(() => assert.ok(!screen.queryByRole('dialog')));
  assert.equal(create.mock.calls.length, 1);
  const profile = create.mock.calls[0][0];
  assert.equal(profile.name, 'Help desk');
  assert.equal(profile.role, 'Use verified steps');
  assert.equal(profile.memory, 'Keep it short');
  assert.ok(!('template' in profile));
  assert.equal(automate.mock.calls.length, 0);
});

test('creating a bot opens its Home Chat and reopening it keeps the same session', async () => {
  vi.spyOn(api.bots, 'list').mockResolvedValue(ok([]));
  const create = vi.spyOn(api.bots, 'create').mockResolvedValue(ok(bot));
  const chat = vi.spyOn(api.bots, 'chat').mockResolvedValueOnce(ok(bot)).mockResolvedValueOnce(ok({ ...bot, sessionId: 'chat2' }));
  const open = vi.fn();
  render(<BotCatalogProvider><BotList onOpen={open} /></BotCatalogProvider>);
  const createButton = screen.getByRole('button', { name: 'create' });
  await waitFor(() => assert.ok(!createButton.hasAttribute('disabled')));
  fireEvent.click(createButton);
  fireEvent.change(screen.getByLabelText('name'), { target: { value: bot.name } });
  fireEvent.change(screen.getByLabelText('agent'), { target: { value: 'codex' } });
  await screen.findByText('Demo');
  fireEvent.change(screen.getByLabelText('model'), { target: { value: 'test-model' } });
  fireEvent.change(screen.getByLabelText('effort'), { target: { value: 'high' } });
  fireEvent.change(screen.getByLabelText('role'), { target: { value: details.role } });
  fireEvent.click(screen.getByRole('button', { name: 'start' }));
  await waitFor(() => assert.equal(open.mock.calls.length, 1));
  assert.deepEqual(create.mock.calls[0][0], { name: bot.name, provider: 'codex', role: details.role, memory: '', projectIds: [], model: 'test-model', effort: 'high' });
  fireEvent.click(screen.getByText(bot.name));
  await waitFor(() => assert.equal(open.mock.calls.length, 2));
  assert.deepEqual(chat.mock.calls, [['a', false]]);
  assert.deepEqual(open.mock.calls, [['chat1'], ['chat1']]);
});

test('editing preserves the revision and removing a bot requires confirmation', async () => {
  vi.spyOn(api.bots, 'list').mockResolvedValue(ok([bot]));
  vi.spyOn(api.bots, 'details').mockImplementation(async () => ok(details));
  const update = vi.spyOn(api.bots, 'update').mockResolvedValue(ok(bot));
  const remove = vi.spyOn(api.bots, 'remove').mockResolvedValue(ok({ removed: true }));
  render(<BotCatalogProvider><BotList onOpen={vi.fn()} /></BotCatalogProvider>);
  const settings = await screen.findByRole('button', { name: 'settings' });
  const frame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValueOnce(1);
  fireEvent.click(settings);
  const memory = await screen.findByDisplayValue(details.memory);
  memory.focus();
  frame.mock.calls[0][0](0);
  assert.ok(document.activeElement === memory, `Expected memory focus, got ${document.activeElement?.tagName}`);
  fireEvent.change(memory, { target: { value: 'Remember this' } });
  fireEvent.click(screen.getByRole('button', { name: 'save' }));
  await waitFor(() => assert.ok(!screen.queryByRole('dialog')));
  assert.deepEqual(update.mock.calls[0], ['a', {
    name: bot.name, role: details.role, memory: 'Remember this', revision: details.revision, projectIds: [], model: 'test-model', effort: 'high',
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
  render(<BotCatalogProvider><BotList onOpen={vi.fn()} /></BotCatalogProvider>);
  fireEvent.click(await screen.findByRole('button', { name: 'settings' }));
  assert.equal((await screen.findByRole('alert')).textContent, 'Missing profile');
  assert.ok(!screen.queryByRole('button', { name: 'save' }));
  assert.equal(remove.mock.calls.length, 0);
  fireEvent.click(screen.getByRole('button', { name: 'confirm' }));
  await waitFor(() => assert.ok(!screen.queryByText(bot.name)));
  assert.deepEqual(remove.mock.calls, [['a']]);
});

test('a side chat uses a separate session and preserves the Home Chat', async () => {
  vi.spyOn(api.bots, 'list').mockResolvedValue(ok([bot]));
  vi.spyOn(api.bots, 'chats').mockResolvedValue(ok([
    { sessionId: 'chat1', home: true, title: bot.name, provider: 'codex' },
    { sessionId: 'chat2', home: false, title: 'Prepare release', provider: 'claude' },
  ]));
  const create = vi.spyOn(api.bots, 'startSideChat').mockResolvedValue(ok({ sessionId: 'chat3' }));
  const open = vi.fn();
  render(<BotCatalogProvider><BotChatTabs project={{ projectId: 'p', displayName: 'Bot', fullPath: '/bot' }}
    session={{ id: 'chat2' }} onOpen={open} onRefresh={vi.fn()} /></BotCatalogProvider>);
  await screen.findByText('Prepare release');
  assert.equal(sessionStorage.getItem('bot-chat:a'), 'chat2');
  fireEvent.click(screen.getByText('home'));
  fireEvent.click(screen.getByRole('button', { name: 'side' }));
  await screen.findByText('Demo');
  assert.equal((screen.getByLabelText('model') as HTMLSelectElement).value, 'test-model');
  assert.equal((screen.getByLabelText('effort') as HTMLSelectElement).value, 'high');
  fireEvent.change(screen.getByLabelText('effort'), { target: { value: 'low' } });
  fireEvent.change(screen.getByLabelText('topic'), { target: { value: 'Planning' } });
  fireEvent.click(screen.getByRole('button', { name: 'startSide' }));
  await waitFor(() => assert.equal(open.mock.calls.length, 2));
  assert.deepEqual(open.mock.calls, [['chat1'], ['chat3']]);
  assert.deepEqual(create.mock.calls, [['a', 'codex', 'Planning', { model: 'test-model', effort: 'low' }]]);
  sessionStorage.removeItem('bot-chat:a');
});

test('switching bots restores each same-titled side chat and falls back to Home after archive', async () => {
  const other = { ...bot, id: 'b', name: 'Planner', homePath: '/planner', sessionId: 'chat2' };
  const bots = new Map([bot, other].map((row) => [row.id, row]));
  let archived = false;
  vi.spyOn(api.bots, 'list').mockImplementation(async () => ok([bot, other]));
  const chat = vi.spyOn(api.bots, 'chat').mockImplementation(async (id) => ok(bots.get(id)));
  vi.spyOn(api.bots, 'chats').mockImplementation(async (id) => {
    const row = bots.get(id);
    assert.ok(row);
    const home = { sessionId: row.sessionId, title: row.name, home: true, provider: row.provider };
    const side = { sessionId: 'side-' + id, title: 'Roadmap', home: false, provider: row.provider };
    return ok(archived && id === bot.id ? [home] : [home, side]);
  });
  const open = vi.fn();
  const workspace = (row: typeof bot, id = 'side-' + row.id) => (
    <BotCatalogProvider>
      <BotList selectedPath={row.homePath} onOpen={open} />
      <BotChatTabs project={{ projectId: row.id, displayName: row.name, fullPath: row.homePath }}
        session={{ id }} onOpen={open} onRefresh={vi.fn()} />
    </BotCatalogProvider>
  );
  const { rerender } = render(workspace(bot));
  try {
    await screen.findByRole('button', { name: 'Roadmap', current: 'page' });
    rerender(workspace(other));
    await screen.findByRole('button', { name: 'Roadmap', current: 'page' });
    for (const row of [bot, other, bot]) {
      fireEvent.click(screen.getByText(row.name));
      await waitFor(() => assert.equal(open.mock.lastCall?.[0], 'side-' + row.id));
      rerender(workspace(row));
      await screen.findByRole('button', { name: 'Roadmap', current: 'page' });
    }
    archived = true;
    fireEvent.click(screen.getByText(bot.name));
    await waitFor(() => assert.equal(open.mock.lastCall?.[0], bot.sessionId));
    rerender(workspace(bot, bot.sessionId));
    await screen.findByRole('button', { name: 'home', current: 'page' });
    assert.equal(screen.queryByText('Roadmap'), null);
    assert.equal(sessionStorage.getItem('bot-chat:b'), 'side-b');
    assert.deepEqual(chat.mock.calls, [['a', false], ['b', false], ['a', false], ['a', false]]);
  } finally {
    for (const id of bots.keys()) sessionStorage.removeItem('bot-chat:' + id);
  }
});

test('a bot can opt into proactive checks and open an unsolicited Home Chat message', async () => {
  vi.spyOn(api.bots, 'list').mockResolvedValue(ok([bot]));
  vi.spyOn(api.bots, 'chats').mockResolvedValue(ok([]));
  vi.mocked(api.bots.activity).mockImplementation(async () => ok([{ botId: 'a', unread: 1, latest: 1 }]));
  const data = { projects: [], approvals: [], notices: [{ id: 'n', kind: 'look', message: 'Review this?', createdAt: 10, dismissed: 0 }], rules: [] };
  vi.spyOn(api.bots, 'automations').mockImplementation(async () => ok(data));
  const create = vi.spyOn(api.bots, 'automate').mockResolvedValue(ok(data));
  render(<BotCatalogProvider><BotChatTabs project={{ projectId: 'p', displayName: 'Bot', fullPath: '/bot' }}
    session={{ id: 'chat1' }} onOpen={vi.fn()} onRefresh={vi.fn()} /></BotCatalogProvider>);
  fireEvent.click(await screen.findByText(/Review this/));
  fireEvent.change(await screen.findByLabelText('trigger'), { target: { value: 'look' } });
  const checkbox = screen.getByLabelText('proactive') as HTMLInputElement;
  assert.equal(checkbox.checked, false);
  fireEvent.click(checkbox);
  fireEvent.click(screen.getByRole('button', { name: 'add' }));
  await waitFor(() => assert.deepEqual(create.mock.calls[0], ['a', {
    kind: 'look', prompt: '', minutes: 60, proactive: true, cadence: '4h', weekdaysOnly: true,
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }]));
});

test('suggestions can be previewed and dismissed without sending a chat', async () => {
  vi.spyOn(api.bots, 'list').mockResolvedValue(ok([bot]));
  vi.spyOn(api.bots, 'chats').mockResolvedValue(ok([]));
  vi.mocked(api.bots.activity).mockImplementation(async () => ok([{ botId: 'a', unread: 1, suggestionId: 'one' }]));
  const data = { approvals: [], notices: [], rules: [], projects: [],
    suggestions: [{ id: 'one', title: 'Check the release', why: 'CI failed', ask: 'Investigate the check' }] };
  vi.spyOn(api.bots, 'automations').mockImplementation(async () => ok(data));
  const decide = vi.spyOn(api.bots, 'decide').mockResolvedValue(ok({ ...data, suggestions: [] }));
  const open = vi.fn();
  render(<BotCatalogProvider><BotChatTabs project={{ projectId: 'p', displayName: 'Bot', fullPath: '/bot' }}
    session={{ id: 'chat1' }} onOpen={open} onRefresh={vi.fn()} /></BotCatalogProvider>);
  fireEvent.click(await screen.findByText(/Check the release/));
  fireEvent.click(await screen.findByText('preview'));
  assert.ok(screen.getByText('Investigate the check'));
  fireEvent.click(screen.getByRole('button', { name: 'reject' }));
  await waitFor(() => assert.deepEqual(decide.mock.calls, [['a', 'one', 'dismiss']]));
  assert.equal(open.mock.calls.length, 0);
});

test('a collapsed worker summary shows three errors among ten workers without marking the bot unread', async () => {
  const workers = Array.from({ length: 10 }, (_, index) => ({
    sessionId: `work-${index}`, title: `Task ${index}`, status: index < 7 ? 'sent' : 'error',
  }));
  vi.spyOn(api.bots, 'list').mockResolvedValue(ok([bot]));
  vi.mocked(api.bots.activity).mockImplementation(async () => ok([{ botId: bot.id, unread: 0, approvals: 0, workers }]));
  const open = vi.fn();
  render(<BotCatalogProvider><BotList onOpen={open} /></BotCatalogProvider>);

  const summary = await screen.findByText(/^workers · 10/, { selector: 'summary' });
  const details = summary.closest('details');
  assert.ok(details && !details.open);
  assert.equal(summary.textContent, 'workers · 10 · workerReviewCount 3');
  assert.equal(screen.queryByLabelText('automation.unread'), null);

  fireEvent.click(summary);
  assert.ok(details.open);
  const buttons = within(details).getAllByRole('button');
  assert.deepEqual(buttons.map((button) => button.title), workers.map((worker) => worker.title));
  fireEvent.click(within(details).getByRole('button', { name: /Task 7.*workerStatus.error/ }));
  assert.deepEqual(open.mock.calls, [['work-7']]);
});

test('only errors count per bot, independently of unread messages and approvals', async () => {
  const other = { ...bot, id: 'b', name: 'Planner' };
  const empty = { ...bot, id: 'c', name: 'Writer' };
  const workers = ['running', 'sent', 'decision', undefined, 'unknown'].map((status, index) => ({
    sessionId: `work-${index}`, title: `Task ${index}`, status,
  }));
  vi.spyOn(api.bots, 'list').mockResolvedValue(ok([bot, other, empty]));
  vi.mocked(api.bots.activity).mockImplementation(async () => ok([
    { botId: other.id, unread: 0, approvals: 2, workers },
    { botId: bot.id, unread: 3, approvals: 0, workers: [...workers, { sessionId: 'extra', title: 'Extra', status: 'error' }] },
    { botId: empty.id, unread: 0, approvals: 0, workers: [] },
  ]));
  const { container } = render(<BotCatalogProvider><BotList onOpen={vi.fn()} /></BotCatalogProvider>);
  await screen.findByText(/^workers · 6/);
  assert.deepEqual(Array.from(container.querySelectorAll('details > summary'), (row) => row.textContent),
    ['workers · 6 · workerReviewCount 1', 'workers · 5']);
  assert.equal(screen.getAllByLabelText('automation.unread').length, 2);
});

test('a read worker stays under its bot without lighting up the unread badge', async () => {
  vi.spyOn(api.bots, 'list').mockResolvedValue(ok([bot]));
  vi.mocked(api.bots.activity).mockImplementation(async () => ok([{
    botId: bot.id, unread: 0, approvals: 0, workers: [{ sessionId: 'work', title: 'Review A', status: 'sent' }],
  }]));
  const open = vi.fn();
  render(<BotCatalogProvider><BotList onOpen={open} /></BotCatalogProvider>);
  fireEvent.click(await screen.findByText('workers · 1'));
  fireEvent.click(screen.getByRole('button', { name: /Review A.*workerStatus.sent/ }));
  assert.deepEqual(open.mock.calls, [['work']]);
  assert.equal(screen.queryByLabelText('automation.unread'), null);
});
