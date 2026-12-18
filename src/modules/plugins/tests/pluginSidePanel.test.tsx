import assert from 'node:assert/strict';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import '@/modules/i18n';
import type { Plugin } from '@/shared/types';
import { readUserPreference, resetUserPreferences, writeUserPreference } from '@/shared/userSettings';
import PluginSidePanel from '@/modules/plugins/PluginSidePanel';

let installedPlugins: Plugin[] = [];

vi.mock('@/shared/api', () => ({
  api: { user: { savePreferences: vi.fn(async () => ({ ok: true })) } },
}));
vi.mock('@/modules/plugins/context/PluginsContext', () => ({
  usePlugins: () => ({ plugins: installedPlugins }),
}));
vi.mock('@/modules/plugins/PluginIcon', () => ({ default: () => null }));
// The real host fetches the module and imports it from a Blob URL, which jsdom cannot run.
// Record what the panel asks it to mount instead.
vi.mock('@/modules/plugins/PluginTabContent', () => ({
  default: ({ pluginName, surface }: { pluginName: string; surface?: string }) => (
    <div data-testid="plugin-mount" data-plugin={pluginName} data-surface={surface} />
  ),
}));

const plugin = (name: string, overrides: Partial<Plugin> = {}): Plugin => ({
  name, displayName: name.toUpperCase(), version: '1', description: '', author: '', icon: '', type: 'module',
  slot: 'tab', slots: ['tab'], entry: 'index.js', server: null, permissions: [], enabled: true,
  serverRunning: false, dirName: name, repoUrl: null, ...overrides,
});

const panel = () => <PluginSidePanel selectedProject={null} selectedSession={null} />;

afterEach(() => {
  resetUserPreferences();
  installedPlugins = [];
});

test('renders nothing when no enabled plugin asks for the panel', () => {
  installedPlugins = [
    plugin('tab-only'),
    plugin('disabled-panel', { slot: 'panel', slots: ['panel'], enabled: false }),
  ];
  const { container } = render(panel());
  assert.equal(container.childElementCount, 0);
});

test('lists panel plugins and opens one with the panel surface', () => {
  installedPlugins = [
    plugin('tab-only'),
    plugin('status', { slot: 'panel', slots: ['panel'] }),
    plugin('both', { slots: ['tab', 'panel'] }),
  ];
  render(panel());

  const buttons = screen.getByRole('toolbar').querySelectorAll('button');
  assert.deepEqual([...buttons].map((b) => b.getAttribute('aria-label')), ['STATUS', 'BOTH']);
  assert.equal(screen.queryByTestId('plugin-mount'), null);

  fireEvent.click(screen.getByRole('button', { name: 'STATUS' }));
  const mount = screen.getByTestId('plugin-mount');
  assert.equal(mount.dataset.plugin, 'status');
  assert.equal(mount.dataset.surface, 'panel');
  assert.equal(screen.getByRole('button', { name: 'STATUS' }).getAttribute('aria-pressed'), 'true');
  assert.deepEqual(readUserPreference('pluginSidePanel', null), { openPlugin: 'status', width: 360 });

  // The same icon again closes the panel.
  fireEvent.click(screen.getByRole('button', { name: 'STATUS' }));
  assert.equal(screen.queryByTestId('plugin-mount'), null);
  assert.deepEqual(readUserPreference('pluginSidePanel', null), { openPlugin: null, width: 360 });
});

test('restores the stored plugin and width, and resizes from the keyboard', () => {
  installedPlugins = [plugin('status', { slot: 'panel', slots: ['panel'] })];
  writeUserPreference('pluginSidePanel', { openPlugin: 'status', width: 420 });
  render(panel());

  assert.equal(screen.getByTestId('plugin-mount').dataset.plugin, 'status');
  const handle = screen.getByRole('separator');
  assert.equal(handle.getAttribute('aria-valuenow'), '420');

  // The handle is on the panel's left edge, so ArrowLeft widens the panel.
  fireEvent.keyDown(handle, { key: 'ArrowLeft' });
  assert.equal(handle.getAttribute('aria-valuenow'), '436');
  assert.deepEqual(readUserPreference('pluginSidePanel', null), { openPlugin: 'status', width: 436 });
});

test('steps from the displayed width when CSS shrinks the panel', () => {
  installedPlugins = [plugin('status', { slot: 'panel', slots: ['panel'] })];
  writeUserPreference('pluginSidePanel', { openPlugin: 'status', width: 900 });
  render(panel());

  // A narrow window: the stored width is 900, but the panel is shown at 360.
  const section = screen.getByRole('region', { name: 'STATUS' });
  section.getBoundingClientRect = () => ({ width: 360 }) as DOMRect;

  // ArrowRight narrows the panel from what the user sees, not from the stored 900.
  const handle = screen.getByRole('separator');
  fireEvent.keyDown(handle, { key: 'ArrowRight' });
  assert.equal(handle.getAttribute('aria-valuenow'), '344');
  assert.deepEqual(readUserPreference('pluginSidePanel', null), { openPlugin: 'status', width: 344 });
});

test('follows a change stored from another tab or device', () => {
  installedPlugins = [
    plugin('status', { slot: 'panel', slots: ['panel'] }),
    plugin('logs', { slot: 'panel', slots: ['panel'] }),
  ];
  render(panel());
  assert.equal(screen.queryByTestId('plugin-mount'), null);

  act(() => writeUserPreference('pluginSidePanel', { openPlugin: 'logs', width: 300 }));
  assert.equal(screen.getByTestId('plugin-mount').dataset.plugin, 'logs');
});

test('shows a stored plugin that is no longer enabled as closed', () => {
  installedPlugins = [plugin('status', { slot: 'panel', slots: ['panel'], enabled: false }), plugin('logs', { slot: 'panel', slots: undefined })];
  writeUserPreference('pluginSidePanel', { openPlugin: 'status', width: 300 });
  render(panel());
  assert.equal(screen.queryByTestId('plugin-mount'), null);
  // `slots` is missing here, as from an older server: the single `slot` still counts.
  assert.ok(screen.getByRole('button', { name: 'LOGS' }));
});
