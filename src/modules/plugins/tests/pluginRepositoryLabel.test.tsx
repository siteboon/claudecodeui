import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

import '@/modules/i18n';
import { PluginsProvider } from '@/modules/plugins/context/PluginsContext';
import PluginSettingsTab from '@/modules/plugins/PluginSettingsTab';
import type { Plugin } from '@/shared/types';

const installedPlugin = (name: string, repoUrl: string | null): Plugin => ({
  name,
  displayName: name,
  version: '1.0.0',
  description: '',
  author: '',
  icon: '',
  type: 'module',
  slot: 'tab',
  entry: 'index.js',
  server: null,
  permissions: [],
  enabled: true,
  serverRunning: false,
  dirName: name,
  repoUrl,
});

// `api.plugins.*` calls the global fetch, so stubbing it drives the real
// PluginsProvider and settings tab without module mocks.
function stubInstalledPlugins(plugins: Plugin[]) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => new Response(
      JSON.stringify(url === '/api/plugins' ? { plugins } : { error: 'Not found' }),
      { status: url === '/api/plugins' ? 200 : 404, headers: { 'Content-Type': 'application/json' } },
    )),
  );
}

describe('Settings > Plugins labels an installed plugin by where its repository lives', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shortens a GitHub repository to owner/repo and keeps the host of a Forgejo one', async () => {
    stubInstalledPlugins([
      installedPlugin('on-github', 'https://github.com/acme/on-github'),
      installedPlugin('on-codeberg', 'https://codeberg.org/team/on-codeberg'),
      installedPlugin('on-own-instance', 'https://git.example.com/forgejo/team/on-own-instance'),
    ]);
    render(
      <PluginsProvider>
        <PluginSettingsTab />
      </PluginsProvider>,
    );

    const githubLink = (await screen.findByText('acme/on-github')).closest('a');
    expect(githubLink?.getAttribute('href')).toBe('https://github.com/acme/on-github');

    const codebergLink = screen.getByText('codeberg.org/team/on-codeberg').closest('a');
    expect(codebergLink?.getAttribute('href')).toBe('https://codeberg.org/team/on-codeberg');

    // A sub-path install keeps its whole path: the label has no scheme, the link is untouched.
    const instanceLink = screen.getByText('git.example.com/forgejo/team/on-own-instance').closest('a');
    expect(instanceLink?.getAttribute('href')).toBe('https://git.example.com/forgejo/team/on-own-instance');
  });
});
