import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { BotCatalogProvider, BotList, useBotCatalog } from '@/modules/bots';
import { api } from '@/shared/api';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
const bot = { id: 'a', name: 'Review PM', homePath: '/home/bot', provider: 'codex' as const,
  sessionId: 'chat', model: 'model', effort: 'high' };
const ok = (data: unknown) => new Response(JSON.stringify({ success: true, data }));

beforeEach(() => {
  vi.spyOn(api.bots, 'activity').mockImplementation(async () => ok([]));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test('opening Bots picks up external creation and returning to the app picks up deletion', async () => {
  const list = vi.spyOn(api.bots, 'list').mockResolvedValueOnce(ok([])).mockResolvedValueOnce(ok([bot]))
    .mockImplementation(async () => ok([]));
  const view = render(<BotCatalogProvider><span /></BotCatalogProvider>);
  await act(async () => {});
  assert.equal(list.mock.calls.length, 1);
  view.rerender(<BotCatalogProvider><BotList onOpen={vi.fn()} /></BotCatalogProvider>);
  await screen.findByText(bot.name);
  fireEvent.focus(window);
  await screen.findByText('empty');
  assert.equal(screen.queryByText(bot.name), null);
});

test('the open list polls even when empty and keeps the last good result across a disconnect', async () => {
  vi.useFakeTimers();
  const list = vi.spyOn(api.bots, 'list').mockResolvedValueOnce(ok([])).mockResolvedValueOnce(ok([bot]))
    .mockRejectedValueOnce(new Error('offline')).mockImplementation(async () => ok([]));
  await act(async () => { render(<BotCatalogProvider><BotList onOpen={vi.fn()} /></BotCatalogProvider>); });
  assert.equal(list.mock.calls.length, 1);
  await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
  assert.ok(screen.getByText(bot.name));
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  assert.ok(screen.getByRole('alert'));
  assert.ok(screen.getByText(bot.name));
  await act(async () => { window.dispatchEvent(new Event('online')); });
  assert.equal(screen.queryByRole('alert'), null);
  assert.ok(screen.getByText('empty'));
});

test('a late list response cannot overwrite a local edit or recreate a deleted bot', async () => {
  let complete!: (response: Response) => void;
  const list = vi.spyOn(api.bots, 'list').mockImplementation(() => new Promise((resolve) => { complete = resolve; }));
  function Controls() {
    const { bots, setBots, refreshBots } = useBotCatalog();
    return <>
      <button onClick={() => setBots([bot])}>create</button>
      <button onClick={() => setBots([])}>remove</button>
      <button onClick={() => void refreshBots()}>refresh</button>
      <span>{bots?.[0]?.name ?? 'none'}</span>
    </>;
  }
  render(<BotCatalogProvider><Controls /></BotCatalogProvider>);
  fireEvent.click(screen.getByText('refresh'));
  assert.equal(list.mock.calls.length, 1);
  fireEvent.click(screen.getByText('create'));
  await act(async () => complete(ok([])));
  assert.ok(screen.getByText(bot.name));
  fireEvent.click(screen.getByText('refresh'));
  await waitFor(() => assert.equal(list.mock.calls.length, 2));
  fireEvent.click(screen.getByText('remove'));
  await act(async () => complete(ok([bot])));
  assert.ok(screen.getByText('none'));
});
