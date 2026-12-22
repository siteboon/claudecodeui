import assert from 'node:assert/strict';

import { beforeEach, test, vi } from 'vitest';

import { loadNewSessionSelection } from '@/modules/project-workspace/utils/newSessionSelection';

const mocks = vi.hoisted(() => ({ projectSelection: vi.fn(), models: vi.fn() }));
vi.mock('@/shared/api', () => ({ api: { providers: mocks } }));

const reply = (data: unknown) => ({ ok: true, json: async () => ({ success: true, data }) });

beforeEach(() => {
  mocks.projectSelection.mockReset();
  mocks.models.mockReset().mockResolvedValue(reply({ models: { OPTIONS: [{ value: 'opus' }] } }));
});

test('a new session starts with the project model, effort and permission mode', async () => {
  mocks.projectSelection.mockResolvedValue(reply({ model: 'opus', effort: 'high', permissionMode: 'plan' }));

  assert.deepEqual(await loadNewSessionSelection('claude', '/alpha'), { model: 'opus', effort: 'high', permissionMode: 'plan' });
});

test('a model the catalog no longer lists is left out together with its effort', async () => {
  mocks.projectSelection.mockResolvedValue(reply({ model: 'gone', effort: 'high', permissionMode: 'plan' }));

  assert.deepEqual(await loadNewSessionSelection('claude', '/alpha'), { permissionMode: 'plan' });
});

test('an unreadable selection does not block the session', async () => {
  mocks.projectSelection.mockRejectedValue(new Error('offline'));

  assert.deepEqual(await loadNewSessionSelection('claude', '/alpha'), {});
});

test('a catalog that cannot be read costs the model, not the permission mode', async () => {
  mocks.projectSelection.mockResolvedValue(reply({ model: 'opus', effort: 'high', permissionMode: 'plan' }));
  mocks.models.mockRejectedValue(new Error('offline'));

  assert.deepEqual(await loadNewSessionSelection('claude', '/alpha'), { permissionMode: 'plan' });
});

test('a selection that never answers is given up after its deadline', async () => {
  vi.useFakeTimers();
  mocks.projectSelection.mockReturnValue(new Promise(() => undefined));

  const selection = loadNewSessionSelection('claude', '/alpha');
  await vi.advanceTimersByTimeAsync(5_000);

  assert.deepEqual(await selection, {});
  vi.useRealTimers();
});

test('a selection whose body never arrives is given up too', async () => {
  vi.useFakeTimers();
  mocks.projectSelection.mockResolvedValue({ ok: true, json: () => new Promise(() => undefined) });

  const selection = loadNewSessionSelection('claude', '/alpha');
  await vi.advanceTimersByTimeAsync(5_000);

  assert.deepEqual(await selection, {});
  vi.useRealTimers();
});
