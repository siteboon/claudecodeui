import assert from 'node:assert/strict';

import { render, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import PluginTabContent from '@/modules/plugins/PluginTabContent';

type Host = { rpc: (method: string, path: string) => Promise<unknown> };

const rpc = vi.fn();
let host: Host | null = null;

vi.mock('@/shared/context/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: false }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/modules/plugins/context/PluginsContext', () => {
  const plugins = [{ name: 'p', entry: 'index.js', enabled: true }];
  return { usePlugins: () => ({ plugins }) };
});
vi.mock('@/modules/plugins/usePluginProjectActions', () => ({
  usePluginProjectActions: () => null,
  usePluginSessionActions: () => null,
}));
vi.mock('@/shared/api', async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  api: {
    plugins: {
      asset: async () => ({ ok: true, text: async () => 'export const mount = (_, api) => globalThis.__pluginHost(api);' }),
      rpc: (...args: unknown[]) => rpc(...args),
    },
  },
}));

async function mountPlugin(): Promise<Host> {
  render(<PluginTabContent pluginName="p" selectedProject={null} selectedSession={null} />);
  await waitFor(() => assert.ok(host));
  return host as Host;
}

beforeEach(() => {
  host = null;
  rpc.mockReset();
  Object.assign(globalThis, { __pluginHost: (api: Host) => { host = api; } });
  // jsdom has no Blob URLs; a data URL imports the same module text.
  URL.createObjectURL = () => 'data:text/javascript,export const mount = (_, api) => globalThis.__pluginHost(api);';
  URL.revokeObjectURL = () => undefined;
});

test('a failed plugin request is reported with the message of the plugin', async () => {
  const { rpc: call } = await mountPlugin();
  rpc.mockResolvedValue({ ok: false, status: 401, json: async () => ({ error: 'OAuth token expired' }) });
  await assert.rejects(call('GET', 'live'), /OAuth token expired/);
});

test('a failed plugin request without a readable body falls back to its status', async () => {
  const { rpc: call } = await mountPlugin();
  rpc.mockResolvedValue({ ok: false, status: 502, json: async () => { throw new Error('not JSON'); } });
  await assert.rejects(call('GET', 'live'), /RPC error 502/);
});

test('an empty 204 answer is a success', async () => {
  const { rpc: call } = await mountPlugin();
  rpc.mockResolvedValue({ ok: true, status: 204, json: async () => { throw new Error('no body'); } });
  assert.equal(await call('DELETE', 'tasks/1'), null);
});
