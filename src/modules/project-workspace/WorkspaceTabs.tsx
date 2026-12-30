import { MessageSquare, Terminal, Folder, GitBranch, ClipboardCheck, MonitorPlay, type LucideIcon } from 'lucide-react';
import type { KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { Tooltip } from '@/shared/ui';
import type { AppTab, WorkspaceMainView, WorkspaceTool } from '@/shared/types';
import { cn, getLocalizedPluginText } from '@/shared/utils';
import { usePlugins, PluginIcon } from '@/modules/plugins';
import PluginsMenu from '@/modules/project-workspace/PluginsMenu';
import { usePinnedPlugins } from '@/modules/project-workspace/hooks/usePinnedPlugins';

type WorkspaceTabsProps = {
  /**
   * The view the main area shows: Chat or Shell, or a tool while its panel is over them. Null
   * while the panel is over them with only a file in it, which is none of the views.
   */
  frontView: AppTab | null;
  /** The tool open in the side panel, beside the main view or over it. */
  openTool: WorkspaceTool | null;
  onShowView: (view: AppTab) => void;
  onToggleTool: (tool: WorkspaceTool) => void;
  shouldShowTasksTab: boolean;
  shouldShowBrowserTab: boolean;
  /** True when the visible co-browse engine is selected; the Browser tool is then labelled Co-browse. */
  shouldLabelBrowserTabAsCobrowse?: boolean;
  /** On a phone every control is a 44px touch target. */
  isMobile?: boolean;
};

type MainViewDefinition = {
  id: WorkspaceMainView;
  labelKey: string;
  icon: LucideIcon;
};

type BuiltInTool = {
  kind: 'builtin';
  id: WorkspaceTool;
  labelKey: string;
  icon: LucideIcon;
};

type PluginTool = {
  kind: 'plugin';
  id: WorkspaceTool;
  label: string;
  pluginName: string;
  iconFile: string;
  isPinned: boolean;
};

/** Up to this many enabled plugins each get an icon in the header; past it they move into the Plugins menu. */
const MAX_INLINE_PLUGINS = 2;

const MAIN_VIEWS: MainViewDefinition[] = [
  { id: 'chat', labelKey: 'tabs.chat', icon: MessageSquare },
  { id: 'shell', labelKey: 'tabs.shell', icon: Terminal },
];

const BASE_TOOLS: BuiltInTool[] = [
  { kind: 'builtin', id: 'files', labelKey: 'tabs.files', icon: Folder },
  { kind: 'builtin', id: 'git', labelKey: 'tabs.git', icon: GitBranch },
];

const BROWSER_TOOL: BuiltInTool = { kind: 'builtin', id: 'browser', labelKey: 'tabs.browser', icon: MonitorPlay };

const TASKS_TOOL: BuiltInTool = { kind: 'builtin', id: 'tasks', labelKey: 'tabs.tasks', icon: ClipboardCheck };

/**
 * Rendered by WorkspaceHeader as the controls for what the workspace shows.
 * A two-way switch picks the main view, Chat or Shell: the same session, as its
 * chat or as its provider's CLI. Beside it, apart and icon-only, are the tools
 * that open in the side panel: Files, Source Control, the Browser and Tasks
 * when they are on, then the plugins. A click on the open tool closes it.
 * Plugins past the first two sit in one menu; a plugin pinned from that menu
 * keeps its own icon.
 */
export default function WorkspaceTabs({
  frontView,
  openTool,
  onShowView,
  onToggleTool,
  shouldShowTasksTab,
  shouldShowBrowserTab,
  shouldLabelBrowserTabAsCobrowse = false,
  isMobile = false,
}: WorkspaceTabsProps) {
  const { t, i18n } = useTranslation(['common', 'settings']);
  const { plugins } = usePlugins();
  const enabledPlugins = plugins.filter((p) => p.enabled);
  const { pinnedNames, canPinMore, togglePinned } = usePinnedPlugins(enabledPlugins.map((p) => p.name));

  const builtInTools: BuiltInTool[] = [
    ...BASE_TOOLS,
    ...(shouldShowBrowserTab ? [BROWSER_TOOL] : []),
    ...(shouldShowTasksTab ? [TASKS_TOOL] : []),
  ];

  const pluginTools: PluginTool[] = enabledPlugins
    .map((p) => ({
      kind: 'plugin',
      id: `plugin:${p.name}` as WorkspaceTool,
      label: getLocalizedPluginText(p, i18n).name,
      pluginName: p.name,
      iconFile: p.icon,
      isPinned: pinnedNames.includes(p.name),
    }));

  // A couple of plugins fit beside the built-in tools; more than that would push the session
  // tabs out, so only the pinned ones keep an icon and the menu lists them all.
  const usesPluginsMenu = pluginTools.length > MAX_INLINE_PLUGINS;
  const inlinePluginTools = usesPluginsMenu ? pluginTools.filter((tool) => tool.isPinned) : pluginTools;
  const hasPluginControls = inlinePluginTools.length > 0 || usesPluginsMenu;

  // The segment the Tab key stops on: the main view in sight, or the first one while a tool
  // is over them and so neither is selected. Without a stop the keyboard could not get back.
  const mainViewStopId = MAIN_VIEWS.some((view) => view.id === frontView) ? frontView : MAIN_VIEWS[0].id;

  const handleMainViewKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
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

  const renderTool = (tool: BuiltInTool | PluginTool) => {
    const isOpen = tool.id === openTool;
    let label: string;
    if (tool.kind === 'plugin') {
      label = tool.label;
    } else if (tool.id === 'browser' && shouldLabelBrowserTabAsCobrowse) {
      label = t('tabs.coBrowse', { defaultValue: 'Co-browse' });
    } else {
      label = t(tool.labelKey);
    }

    return (
      <Tooltip key={tool.id} content={label} position="bottom">
        <button
          type="button"
          aria-label={label}
          aria-pressed={isOpen}
          // Lets the layout hand the keyboard back to this button when its panel is closed.
          data-workspace-tool={tool.id}
          onClick={() => onToggleTool(tool.id)}
          className={cn(
            'flex shrink-0 touch-manipulation items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary/60',
            isMobile ? 'h-11 w-11' : 'h-8 w-8',
            isOpen
              ? 'bg-accent text-foreground'
              : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
          )}
        >
          {tool.kind === 'builtin' ? (
            <tool.icon className="h-4 w-4 shrink-0" strokeWidth={isOpen ? 2.2 : 1.8} />
          ) : (
            <PluginIcon
              pluginName={tool.pluginName}
              iconFile={tool.iconFile}
              className="flex h-4 w-4 shrink-0 items-center justify-center [&>svg]:h-full [&>svg]:w-full"
            />
          )}
        </button>
      </Tooltip>
    );
  };

  return (
    <div className="flex min-w-max items-center gap-2">
      {/* Chat and Shell are one switch with both names written out, so it reads as an
          either-or and not as two more of the icons beside it. */}
      <div
        role="tablist"
        aria-label={t('tabs.views', { defaultValue: 'Workspace views' })}
        className="flex shrink-0 items-center rounded-lg bg-muted p-0.5"
      >
        {MAIN_VIEWS.map((view) => {
          const isSelected = view.id === frontView;
          return (
            <button
              key={view.id}
              type="button"
              role="tab"
              aria-selected={isSelected}
              data-workspace-main-view={view.id}
              tabIndex={view.id === mainViewStopId ? 0 : -1}
              onClick={() => onShowView(view.id)}
              onKeyDown={handleMainViewKeyDown}
              className={cn(
                'flex shrink-0 touch-manipulation items-center gap-1.5 rounded-md text-[13px] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary/60',
                isMobile ? 'h-10 px-3.5' : 'h-7 px-2.5',
                isSelected
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              <view.icon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" strokeWidth={isSelected ? 2.2 : 1.8} />
              {t(view.labelKey)}
            </button>
          );
        })}
      </div>

      <div
        role="toolbar"
        aria-label={t('workspaceViews.sidePanel', { defaultValue: 'Side panel' })}
        className="flex items-center gap-0.5"
      >
        {builtInTools.map(renderTool)}
        {hasPluginControls && <span aria-hidden="true" className="mx-1 h-4 w-px shrink-0 bg-border" />}
        {inlinePluginTools.map(renderTool)}
        {usesPluginsMenu && (
          <PluginsMenu
            items={pluginTools}
            openTool={openTool}
            canPinMore={canPinMore}
            onSelect={onShowView}
            onTogglePinned={togglePinned}
            isMobile={isMobile}
          />
        )}
      </div>
    </div>
  );
}
