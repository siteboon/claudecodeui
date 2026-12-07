import assert from 'node:assert/strict';

import { afterEach, beforeEach, test, vi } from 'vitest';

import type * as SharedApi from '@/shared/api';
import type { ProviderUsage } from '@/shared/types';

const usage = vi.fn();

// Only the request is replaced; the envelope parsing is the app's own.
vi.mock('@/shared/api', async (importOriginal) => ({
  ...(await importOriginal<typeof SharedApi>()),
  api: { providers: { usage: (...args: unknown[]) => usage(...args) } },
}));

const { getPluginProviderUsage } = await import('@/modules/plugins/pluginProviderUsage');

const USAGE: ProviderUsage = {
  provider: 'claude',
  supported: true,
  plan: 'max',
  limits: {
    status: 'ok',
    windows: [{ id: 'session', percent: 34, resetsAt: '2026-12-04T18:00:00.000Z', windowMinutes: 300 }],
    extra: null,
    message: null,
    fetchedAt: '2026-12-04T15:00:00.000Z',
  },
  stats: null,
};

const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

beforeEach(() => {
  usage.mockReset();
  // UTC+2: the host sends minutes east of UTC, the opposite sign of getTimezoneOffset().
  vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(-120);
});

afterEach(() => {
  vi.restoreAllMocks();
});

test('returns the usage the settings panel reads, for the last 7 days by default', async () => {
  usage.mockResolvedValue(reply(200, { success: true, data: USAGE }));
  assert.deepEqual(await getPluginProviderUsage('claude'), { ok: true, usage: USAGE });
  assert.deepEqual(usage.mock.calls, [['claude', { days: 7, tz: 120 }]]);
});

test('passes the requested range but never forces a fresh read of the limits', async () => {
  usage.mockResolvedValue(reply(200, { success: true, data: { ...USAGE, provider: 'codex' } }));
  await getPluginProviderUsage('codex', { days: 30, refresh: true } as { days: number });
  assert.deepEqual(usage.mock.calls, [['codex', { days: 30, tz: 120 }]]);
});

test('failed requests are reported, not thrown', async () => {
  usage.mockResolvedValueOnce(reply(400, { success: false, error: { code: 'INVALID_PROVIDER', message: 'Unknown provider: nope' } }));
  assert.deepEqual(await getPluginProviderUsage('nope'), { ok: false, error: 'Unknown provider: nope' });

  usage.mockRejectedValueOnce(new Error('Failed to fetch'));
  assert.deepEqual(await getPluginProviderUsage('claude'), { ok: false, error: 'Failed to fetch' });
});

test('a call without a provider makes no request', async () => {
  assert.deepEqual(
    await getPluginProviderUsage(undefined as unknown as string),
    { ok: false, error: 'provider is required' },
  );
  assert.equal(usage.mock.calls.length, 0);
});
