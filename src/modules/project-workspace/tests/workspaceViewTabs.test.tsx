import { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import type { AppTab, Plugin, WorkspaceMainView, WorkspaceTool } from '@/shared/types';

/**
 * The header's controls for what the workspace shows. Chat and Shell are one
 * two-way switch: the same session, as its chat or as its provider's CLI.
 * Apart from it are the tools that open in the side panel, as icons: a click
 * opens one, a click on the open one closes it. The row has to stay narrow
 * however many plugins are installed, so plugins past the first two sit in one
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

/** The controls with the layout held in state, as the workspace holds it: a main view and at most one open tool. */
function ViewSwitch({ initialTool = null, toolCoversMain = false, showBrowser = false, showTasks = false }: {
  initialTool?: WorkspaceTool | null; toolCoversMain?: boolean; showBrowser?: boolean; showTasks?: boolean;
}) {
  const [mainView, setMainView] = useState<WorkspaceMainView>('chat');
  const [openTool, setOpenTool] = useState<WorkspaceTool | null>(initialTool);
  const showView = (view: AppTab) => {
    if (view === 'chat' || view === 'shell') {
      setMainView(view);
      if (toolCoversMain) setOpenTool(null);
    } else {
      setOpenTool(view);
    }
  };
  return (
    <WorkspaceTabs
      frontView={toolCoversMain && openTool !== null ? openTool : mainView}
      openTool={openTool}
      onShowView={showView}
      onToggleTool={(tool) => setOpenTool(openTool === tool ? null : tool)}
      shouldShowBrowserTab={showBrowser}
      shouldShowTasksTab={showTasks}
    />
  );
}

const mainViews = () => screen.getByRole('tablist', { name: 'Workspace views' });
const mainView = (name: string) => within(mainViews()).getByRole('tab', { name });
const selectedMainView = () => within(mainViews()).queryByRole('tab', { selected: true });
const tools = () => screen.getByRole('toolbar', { name: 'Side panel' });
// The Plugins button and its menu's rows are buttons too; a tool is the one with a pressed state.
const toolButtons = () => within(tools()).getAllByRole('button').filter((button) => button.hasAttribute('aria-pressed'));
const toolNames = () => toolButtons().map((button) => button.getAttribute('aria-label'));
const tool = (name: string) => within(tools()).getByRole('button', { name });
const openToolNames = () => toolButtons().filter((button) => button.getAttribute('aria-pressed') === 'true')
  .map((button) => button.getAttribute('aria-label'));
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

describe('the switch between Chat and Shell', () => {
  it('offers the two with their names written out, and selects the one in view', () => {
    render(<ViewSwitch />);

    expect(within(mainViews()).getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Chat', 'Shell']);
    expect(selectedMainView()?.textContent).toBe('Chat');

    fireEvent.click(mainView('Shell'));

    expect(selectedMainView()?.textContent).toBe('Shell');
  });

  it('moves to the other one with the arrow keys', () => {
    render(<ViewSwitch />);

    fireEvent.keyDown(mainView('Chat'), { key: 'ArrowRight' });
    expect(selectedMainView()?.textContent).toBe('Shell');

    fireEvent.keyDown(mainView('Shell'), { key: 'ArrowRight' });
    expect(selectedMainView()?.textContent).toBe('Chat');
  });

  it('stays as it is while a tool opens beside the main view', () => {
    render(<ViewSwitch />);

    fireEvent.click(tool('Files'));

    expect(selectedMainView()?.textContent).toBe('Chat');
    expect(openToolNames()).toEqual(['Files']);
  });

  it('selects neither while a tool is over the main view, and a click on one brings it back', () => {
    render(<ViewSwitch toolCoversMain initialTool="files" />);

    expect(selectedMainView()).toBeNull();
    // Neither is selected, so the first one is where the Tab key stops.
    expect(within(mainViews()).getAllByRole('tab').map((tab) => tab.tabIndex)).toEqual([0, -1]);

    fireEvent.click(mainView('Chat'));

    expect(selectedMainView()?.textContent).toBe('Chat');
    expect(openToolNames()).toEqual([]);
  });
});

describe('the tools of the side panel', () => {
  it('offers files and source control, and the browser and tasks only when they are on', () => {
    const { unmount } = render(<ViewSwitch />);
    expect(toolNames()).toEqual(['Files', 'Source Control']);
    unmount();

    render(<ViewSwitch showBrowser showTasks />);
    expect(toolNames()).toEqual(['Files', 'Source Control', 'Browser', 'Tasks']);
  });

  it('are icons named for assistive technology, apart from the switch', () => {
    render(<ViewSwitch />);

    expect(tool('Files').textContent).toBe('');
    expect(within(mainViews()).queryByRole('button', { name: 'Files' })).toBeNull();
    expect(within(tools()).queryByRole('tab')).toBeNull();
  });

  it('opens a tool on a click, puts another in its place, and closes the open one on a second click', () => {
    render(<ViewSwitch />);

    fireEvent.click(tool('Files'));
    expect(openToolNames()).toEqual(['Files']);

    fireEvent.click(tool('Source Control'));
    expect(openToolNames()).toEqual(['Source Control']);

    fireEvent.click(tool('Source Control'));
    expect(openToolNames()).toEqual([]);
  });
});

describe('plugins in the header', () => {
  it('gives one or two plugins an icon of their own, without a Plugins menu', () => {
    installedPlugins = [plugin('stats', 'Project Stats'), plugin('notes', 'Notes'), plugin('off', 'Disabled one', false)];
    render(<ViewSwitch />);

    expect(toolNames()).toEqual(['Files', 'Source Control', 'Project Stats', 'Notes']);
    expect(screen.queryByRole('button', { name: /^Plugins/ })).toBeNull();
  });

  it('puts three or more plugins behind one Plugins button, and opens the one that is chosen', () => {
    installedPlugins = FOUR_PLUGINS;
    render(<ViewSwitch />);
    expect(toolNames()).toEqual(['Files', 'Source Control']);

    fireEvent.click(pluginsButton());
    expect(within(pluginsMenu()).getAllByRole('button', { name: /^(Project Stats|Notes|Deploy|Database)$/ }))
      .toHaveLength(4);
    fireEvent.click(within(pluginsMenu()).getByRole('button', { name: 'Deploy' }));

    // The menu closes, no built-in tool is marked open, and the button says which plugin is.
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(openToolNames()).toEqual([]);
    expect(pluginsButton().getAttribute('aria-label')).toBe('Plugins: Deploy');
    expect(pluginsButton().textContent).toBe('Deploy');
  });

  it('marks the open plugin in the menu', () => {
    installedPlugins = FOUR_PLUGINS;
    render(<ViewSwitch initialTool="plugin:notes" />);

    fireEvent.click(pluginsButton());

    expect(within(pluginsMenu()).getByRole('button', { name: 'Notes' }).getAttribute('aria-current')).toBe('true');
    expect(within(pluginsMenu()).getByRole('button', { name: 'Deploy' }).getAttribute('aria-current')).toBeNull();
  });

  it('gives a pinned plugin an icon in the row, and remembers the pin on the next visit', () => {
    installedPlugins = FOUR_PLUGINS;
    const { unmount } = render(<ViewSwitch />);

    fireEvent.click(pluginsButton());
    fireEvent.click(within(pluginsMenu()).getByRole('button', { name: 'Pin Deploy to the header' }));

    expect(toolNames()).toEqual(['Files', 'Source Control', 'Deploy']);
    expect(within(pluginsMenu()).getByRole('button', { name: 'Unpin Deploy from the header' })).toBeTruthy();

    unmount();
    readStorageAgain();
    render(<ViewSwitch />);

    expect(toolNames()).toEqual(['Files', 'Source Control', 'Deploy']);
    fireEvent.click(tool('Deploy'));
    expect(openToolNames()).toEqual(['Deploy']);
    // The open plugin has its own icon, so the Plugins button does not repeat its name.
    expect(pluginsButton().getAttribute('aria-label')).toBe('Plugins');
  });

  it('takes a plugin out of the row again when it is unpinned', () => {
    installedPlugins = FOUR_PLUGINS;
    render(<ViewSwitch />);
    fireEvent.click(pluginsButton());
    fireEvent.click(within(pluginsMenu()).getByRole('button', { name: 'Pin Deploy to the header' }));

    fireEvent.click(within(pluginsMenu()).getByRole('button', { name: 'Unpin Deploy from the header' }));

    expect(toolNames()).toEqual(['Files', 'Source Control']);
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

    expect(toolNames()).toEqual(['Files', 'Source Control', 'Notes', 'Deploy']);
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
    expect(toolNames()).toEqual(['Files', 'Source Control', 'Notes']);

    fireEvent.click(pluginsButton());
    fireEvent.click(within(pluginsMenu()).getByRole('button', { name: 'Pin Database to the header' }));

    expect(toolNames()).toEqual(['Files', 'Source Control', 'Notes', 'Database']);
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
