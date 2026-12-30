import { MessageSquare, Terminal, Folder, GitBranch, ClipboardCheck, MonitorPlay, type LucideIcon } from 'lucide-react';
import { Fragment } from 'react';
import type { Dispatch, KeyboardEvent, SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';

import { Tooltip } from '@/shared/ui';
import type { AppTab } from '@/shared/types';
import { cn, getLocalizedPluginText } from '@/shared/utils';
import { usePlugins, PluginIcon } from '@/modules/plugins';
import PluginsMenu from '@/modules/project-workspace/PluginsMenu';
import { usePinnedPlugins } from '@/modules/project-workspace/hooks/usePinnedPlugins';

type WorkspaceTabsProps = {
  activeTab: AppTab;
  setActiveTab: Dispatch<SetStateAction<AppTab>>;
  shouldShowTasksTab: boolean;
  shouldShowBrowserTab: boolean;
};

type BuiltInTab = {
  kind: 'builtin';
  id: AppTab;
  labelKey: string;
  icon: LucideIcon;
};

type PluginTab = {
  kind: 'plugin';
  id: AppTab;
  label: string;
  pluginName: string;
  iconFile: string;
  isPinned: boolean;
};

/** Up to this many enabled plugins each get an icon in the header; past it they move into the Plugins menu. */
const MAX_INLINE_PLUGINS = 2;

type TabDefinition = BuiltInTab | PluginTab;

const BASE_TABS: BuiltInTab[] = [
  { kind: 'builtin', id: 'chat',  labelKey: 'tabs.chat',  icon: MessageSquare },
  { kind: 'builtin', id: 'shell', labelKey: 'tabs.shell', icon: Terminal },
  { kind: 'builtin', id: 'files', labelKey: 'tabs.files', icon: Folder },
  { kind: 'builtin', id: 'git',   labelKey: 'tabs.git',   icon: GitBranch },
];

const BROWSER_TAB: BuiltInTab = {
  kind: 'builtin',
  id: 'browser',
  labelKey: 'tabs.browser',
  icon: MonitorPlay,
};

const TASKS_TAB: BuiltInTab = {
  kind: 'builtin',
  id: 'tasks',
  labelKey: 'tabs.tasks',
  icon: ClipboardCheck,
};

/**
 * Rendered by WorkspaceHeader to switch the workspace between its views. Each
 * view is an icon that shows its name only while it is open, which keeps the
 * row narrow enough to share the header with the session tabs. Plugins past the
 * first two sit in one menu; a plugin pinned from that menu keeps its own icon.
 */
export default function WorkspaceTabs({
  activeTab,
  setActiveTab,
  shouldShowTasksTab,
  shouldShowBrowserTab,
}: WorkspaceTabsProps) {
  const { t, i18n } = useTranslation(['common', 'settings']);
  const { plugins } = usePlugins();
  const enabledPlugins = plugins.filter((p) => p.enabled);
  const { pinnedNames, canPinMore, togglePinned } = usePinnedPlugins(enabledPlugins.map((p) => p.name));

  const builtInTabs: BuiltInTab[] = [
    ...BASE_TABS,
    ...(shouldShowBrowserTab ? [BROWSER_TAB] : []),
    ...(shouldShowTasksTab ? [TASKS_TAB] : []),
  ];

  const pluginTabs: PluginTab[] = enabledPlugins
    .map((p) => ({
      kind: 'plugin',
      id: `plugin:${p.name}` as AppTab,
      label: getLocalizedPluginText(p, i18n).name,
      pluginName: p.name,
      iconFile: p.icon,
      isPinned: pinnedNames.includes(p.name),
    }));

  // A couple of plugins fit beside the built-in views; more than that would push the session
  // tabs out, so only the pinned ones keep an icon and the menu lists them all.
  const usesPluginsMenu = pluginTabs.length > MAX_INLINE_PLUGINS;
  const inlinePluginTabs = usesPluginsMenu ? pluginTabs.filter((tab) => tab.isPinned) : pluginTabs;

  const tabs: TabDefinition[] = [...builtInTabs, ...inlinePluginTabs];
  // The tab the Tab key stops on: the open view, or the first one while a plugin from the menu
  // is open and so no tab is selected. Without a stop the keyboard could not get back to Chat.
  const tabStopId = tabs.some((tab) => tab.id === activeTab) ? activeTab : tabs[0]?.id;

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const tabList = event.currentTarget.closest('[role="tablist"]');
    if (!tabList) return;

    const tabButtons = Array.from(tabList.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const currentIndex = tabButtons.indexOf(event.currentTarget);
    let nextIndex: number;

    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % tabButtons.length;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + tabButtons.length) % tabButtons.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = tabButtons.length - 1;
    else return;

    event.preventDefault();
    tabButtons[nextIndex]?.focus();
    tabButtons[nextIndex]?.click();
  };

  return (
    <div className="flex min-w-max items-center gap-0.5">
      <div
        role="tablist"
        aria-label={t('tabs.views', { defaultValue: 'Workspace views' })}
        className="flex items-center gap-0.5"
      >
        {tabs.map((tab, index) => {
          const isActive = tab.id === activeTab;
          const displayLabel = tab.kind === 'builtin' ? t(tab.labelKey) : tab.label;

          return (
            <Fragment key={`${tab.id}-${index}`}>
              {index === builtInTabs.length && (
                <span aria-hidden="true" className="mx-1 h-4 w-px shrink-0 bg-border" />
              )}
              <Tooltip content={displayLabel} position="bottom">
                <button
                  type="button"
                  role="tab"
                  aria-label={displayLabel}
                  aria-selected={isActive}
                  tabIndex={tab.id === tabStopId ? 0 : -1}
                  onClick={() => setActiveTab(tab.id)}
                  onKeyDown={handleTabKeyDown}
                  className={cn(
                    'flex h-8 shrink-0 touch-manipulation items-center gap-1.5 rounded-md px-2 text-[13px] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary/60',
                    isActive
                      ? 'bg-accent px-2.5 text-foreground'
                      : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
                  )}
                >
                  {tab.kind === 'builtin' ? (
                    <tab.icon className="h-3.5 w-3.5 shrink-0" strokeWidth={isActive ? 2.2 : 1.8} />
                  ) : (
                    <PluginIcon
                      pluginName={tab.pluginName}
                      iconFile={tab.iconFile}
                      className="flex h-3.5 w-3.5 shrink-0 items-center justify-center [&>svg]:h-full [&>svg]:w-full"
                    />
                  )}
                  {/* The name shows on the open view only; the others are named by their tooltip. */}
                  {isActive && <span className="max-w-28 truncate">{displayLabel}</span>}
                </button>
              </Tooltip>
            </Fragment>
          );
        })}
      </div>

      {usesPluginsMenu && (
        <>
          {inlinePluginTabs.length === 0 && (
            <span aria-hidden="true" className="mx-1 h-4 w-px shrink-0 bg-border" />
          )}
          <PluginsMenu
            items={pluginTabs}
            activeTab={activeTab}
            canPinMore={canPinMore}
            onSelect={setActiveTab}
            onTogglePinned={togglePinned}
          />
        </>
      )}
    </div>
  );
}
