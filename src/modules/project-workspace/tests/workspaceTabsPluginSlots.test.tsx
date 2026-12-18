import assert from 'node:assert/strict';

import { render, screen } from '@testing-library/react';
import { test, vi } from 'vitest';

import '@/modules/i18n';
import type { Plugin } from '@/shared/types';
import WorkspaceTabs from '@/modules/project-workspace/WorkspaceTabs';

const plugin = (name: string, slots: Plugin['slots']): Plugin => ({
  name, displayName: name, version: '1', description: '', author: '', icon: '', type: 'module',
  slot: slots?.[0] ?? 'tab', slots, entry: 'index.js', server: null, permissions: [], enabled: true,
  serverRunning: false, dirName: name, repoUrl: null,
});

const installedPlugins = [plugin('tab-only', ['tab']), plugin('panel-only', ['panel']), plugin('both', ['tab', 'panel'])];

vi.mock('@/modules/plugins', () => ({
  usePlugins: () => ({ plugins: installedPlugins }),
  PluginIcon: () => null,
}));

const pluginTabNames = (isMobile: boolean) => {
  render(
    <WorkspaceTabs
      activeTab="chat"
      setActiveTab={() => undefined}
      shouldShowTasksTab={false}
      shouldShowBrowserTab={false}
      isMobile={isMobile}
    />,
  );
  return screen.getAllByRole('tab')
    .map((tab) => tab.getAttribute('aria-label'))
    .filter((label) => installedPlugins.some((p) => p.name === label));
};

test('a plugin that asks only for the side panel gets no tab on desktop', () => {
  assert.deepEqual(pluginTabNames(false), ['tab-only', 'both']);
});

test('on mobile, where there is no side panel, every plugin gets a tab', () => {
  assert.deepEqual(pluginTabNames(true), ['tab-only', 'panel-only', 'both']);
});
