import { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import type { AppTab, Plugin } from '@/shared/types';

/**
 * The header's view switch shares one row with the session tabs, so it has to
 * stay narrow however many plugins are installed: every view is an icon that
 * names itself only while it is open, and plugins past the first two sit in one
 * Plugins menu, from which up to two can be pinned back into the row.
 */

const plugin = (name: string, displayName: string, enabled = true): Plugin => ({
  name, displayName, version: '1.0.0', description: '', author: '', icon: 'icon.svg', type: 'module', slot: 'tab',
  entry: 'index.js', server: null, permissions: [], enabled, serverRunning: false, dirName: name, repoUrl: null,
});

let installedPlugins: Plugin[] = [];

vi.mock('@/modules/plugins', () => ({
  usePlugins: () => ({ plugins: installedPlugins }),
  PluginIcon: () => null,
}));

const { default: WorkspaceTabs } = await import('@/modules/project-workspace/WorkspaceTabs');

/**
 * Makes the app read its storage again, as a newly loaded page does. It is the event a browser
 * sends when another window of the app changed the storage.
 */
const readStorageAgain = () => { window.dispatchEvent(new StorageEvent('storage')); };

/** The view switch with the open view held in state, as the workspace holds it. */
function ViewSwitch({ initialTab = 'chat', showBrowser = false, showTasks = false }: {
  initialTab?: AppTab; showBrowser?: boolean; showTasks?: boolean;
}) {
  const [activeTab, setActiveTab] = useState<AppTab>(initialTab);
  return (
    <WorkspaceTabs
      activeTab={activeTab}
      setActiveTab={setActiveTab}
      shouldShowBrowserTab={showBrowser}
      shouldShowTasksTab={showTasks}
    />
  );
}

const views = () => screen.getByRole('tablist', { name: 'Workspace views' });
const viewNames = () => within(views()).getAllByRole('tab').map((tab) => tab.getAttribute('aria-label'));
const view = (name: string) => within(views()).getByRole('tab', { name });
const openView = () => within(views()).getByRole('tab', { selected: true });
const pluginsButton = () => screen.getByRole('button', { name: /^Plugins/ });
const pluginsMenu = () => screen.getByRole('dialog', { name: 'Plugins' });

const FOUR_PLUGINS = [
  plugin('stats', 'Project Stats'),
  plugin('notes', 'Notes'),
  plugin('deploy', 'Deploy'),
  plugin('db', 'Database'),
];

beforeEach(() => {
  localStorage.clear();
  readStorageAgain();
  installedPlugins = [];
});

describe('the built-in views', () => {
  it('offers chat, shell, files and source control, and the browser and tasks only when they are on', () => {
    const { unmount } = render(<ViewSwitch />);
    expect(viewNames()).toEqual(['Chat', 'Shell', 'Files', 'Source Control']);
    unmount();

    render(<ViewSwitch showBrowser showTasks />);
    expect(viewNames()).toEqual(['Chat', 'Shell', 'Files', 'Source Control', 'Browser', 'Tasks']);
  });

  it('writes out the name of the open view only; the others are icons named for assistive technology', () => {
    render(<ViewSwitch />);

    expect(openView().textContent).toBe('Chat');
    expect(view('Files').textContent).toBe('');

    fireEvent.click(view('Files'));

    expect(openView().textContent).toBe('Files');
    expect(view('Chat').textContent).toBe('');
  });

  it('moves to the next view with the arrow keys and opens it', () => {
    render(<ViewSwitch />);

    fireEvent.keyDown(view('Chat'), { key: 'ArrowRight' });
    expect(openView().getAttribute('aria-label')).toBe('Shell');

    fireEvent.keyDown(view('Shell'), { key: 'End' });
    expect(openView().getAttribute('aria-label')).toBe('Source Control');
  });
});

describe('plugins in the header', () => {
  it('gives one or two plugins a tab of their own, without a Plugins menu', () => {
    installedPlugins = [plugin('stats', 'Project Stats'), plugin('notes', 'Notes'), plugin('off', 'Disabled one', false)];
    render(<ViewSwitch />);

    expect(viewNames()).toEqual(['Chat', 'Shell', 'Files', 'Source Control', 'Project Stats', 'Notes']);
    expect(screen.queryByRole('button', { name: /^Plugins/ })).toBeNull();
  });

  it('puts three or more plugins behind one Plugins button, and opens the one that is chosen', () => {
    installedPlugins = FOUR_PLUGINS;
    render(<ViewSwitch />);
    expect(viewNames()).toEqual(['Chat', 'Shell', 'Files', 'Source Control']);

    fireEvent.click(pluginsButton());
    expect(within(pluginsMenu()).getAllByRole('button', { name: /^(Project Stats|Notes|Deploy|Database)$/ }))
      .toHaveLength(4);
    fireEvent.click(within(pluginsMenu()).getByRole('button', { name: 'Deploy' }));

    // The menu closes, no built-in view is selected, and the button says which plugin is open.
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(within(views()).queryByRole('tab', { selected: true })).toBeNull();
    expect(pluginsButton().getAttribute('aria-label')).toBe('Plugins: Deploy');
    expect(pluginsButton().textContent).toBe('Deploy');
  });

  it('keeps the views reachable with the Tab key while a plugin from the menu is open', () => {
    installedPlugins = FOUR_PLUGINS;
    render(<ViewSwitch initialTab="plugin:deploy" />);

    // No view is selected, so the first one is where the Tab key stops.
    expect(within(views()).getAllByRole('tab').map((tab) => tab.tabIndex)).toEqual([0, -1, -1, -1]);

    fireEvent.click(view('Files'));
    expect(within(views()).getAllByRole('tab').map((tab) => tab.tabIndex)).toEqual([-1, -1, 0, -1]);
  });

  it('marks the open plugin in the menu', () => {
    installedPlugins = FOUR_PLUGINS;
    render(<ViewSwitch initialTab="plugin:notes" />);

    fireEvent.click(pluginsButton());

    expect(within(pluginsMenu()).getByRole('button', { name: 'Notes' }).getAttribute('aria-current')).toBe('true');
    expect(within(pluginsMenu()).getByRole('button', { name: 'Deploy' }).getAttribute('aria-current')).toBeNull();
  });

  it('gives a pinned plugin a tab in the row, and remembers the pin on the next visit', () => {
    installedPlugins = FOUR_PLUGINS;
    const { unmount } = render(<ViewSwitch />);

    fireEvent.click(pluginsButton());
    fireEvent.click(within(pluginsMenu()).getByRole('button', { name: 'Pin Deploy to the header' }));

    expect(viewNames()).toEqual(['Chat', 'Shell', 'Files', 'Source Control', 'Deploy']);
    expect(within(pluginsMenu()).getByRole('button', { name: 'Unpin Deploy from the header' })).toBeTruthy();

    unmount();
    readStorageAgain();
    render(<ViewSwitch />);

    expect(viewNames()).toEqual(['Chat', 'Shell', 'Files', 'Source Control', 'Deploy']);
    fireEvent.click(view('Deploy'));
    expect(openView().textContent).toBe('Deploy');
    // The open plugin has its own tab, so the Plugins button does not repeat its name.
    expect(pluginsButton().getAttribute('aria-label')).toBe('Plugins');
  });

  it('takes a plugin out of the row again when it is unpinned', () => {
    installedPlugins = FOUR_PLUGINS;
    render(<ViewSwitch />);
    fireEvent.click(pluginsButton());
    fireEvent.click(within(pluginsMenu()).getByRole('button', { name: 'Pin Deploy to the header' }));

    fireEvent.click(within(pluginsMenu()).getByRole('button', { name: 'Unpin Deploy from the header' }));

    expect(viewNames()).toEqual(['Chat', 'Shell', 'Files', 'Source Control']);
  });

  it('lets two plugins be pinned and no more', () => {
    installedPlugins = FOUR_PLUGINS;
    render(<ViewSwitch />);
    fireEvent.click(pluginsButton());
    fireEvent.click(within(pluginsMenu()).getByRole('button', { name: 'Pin Deploy to the header' }));
    fireEvent.click(within(pluginsMenu()).getByRole('button', { name: 'Pin Notes to the header' }));

    const third = within(pluginsMenu()).getByRole<HTMLButtonElement>('button', { name: 'Pin Database to the header' });
    expect(third.disabled).toBe(true);
    fireEvent.click(third);

    expect(viewNames()).toEqual(['Chat', 'Shell', 'Files', 'Source Control', 'Notes', 'Deploy']);
  });

  it('does not count the pin of a plugin that is no longer enabled against the two', () => {
    installedPlugins = FOUR_PLUGINS;
    const { unmount } = render(<ViewSwitch />);
    fireEvent.click(pluginsButton());
    fireEvent.click(within(pluginsMenu()).getByRole('button', { name: 'Pin Deploy to the header' }));
    fireEvent.click(within(pluginsMenu()).getByRole('button', { name: 'Pin Notes to the header' }));
    unmount();

    // Deploy is removed; four plugins are still enabled.
    installedPlugins = [plugin('stats', 'Project Stats'), plugin('notes', 'Notes'), plugin('db', 'Database'), plugin('logs', 'Logs')];
    render(<ViewSwitch />);
    expect(viewNames()).toEqual(['Chat', 'Shell', 'Files', 'Source Control', 'Notes']);

    fireEvent.click(pluginsButton());
    fireEvent.click(within(pluginsMenu()).getByRole('button', { name: 'Pin Database to the header' }));

    expect(viewNames()).toEqual(['Chat', 'Shell', 'Files', 'Source Control', 'Notes', 'Database']);
  });

  it('adds a filter to a long plugin list', () => {
    installedPlugins = [...FOUR_PLUGINS, plugin('logs', 'Logs'), plugin('metrics', 'Metrics')];
    render(<ViewSwitch />);
    fireEvent.click(pluginsButton());

    fireEvent.change(within(pluginsMenu()).getByRole('searchbox', { name: 'Filter plugins' }), { target: { value: 'me' } });
    expect(within(pluginsMenu()).getByRole('button', { name: 'Metrics' })).toBeTruthy();
    expect(within(pluginsMenu()).queryByRole('button', { name: 'Deploy' })).toBeNull();

    fireEvent.change(within(pluginsMenu()).getByRole('searchbox', { name: 'Filter plugins' }), { target: { value: 'zzz' } });
    expect(within(pluginsMenu()).getByText('No plugin matches')).toBeTruthy();
  });

  it('has no filter for a short plugin list', () => {
    installedPlugins = FOUR_PLUGINS;
    render(<ViewSwitch />);
    fireEvent.click(pluginsButton());

    expect(within(pluginsMenu()).queryByRole('searchbox')).toBeNull();
  });
});
