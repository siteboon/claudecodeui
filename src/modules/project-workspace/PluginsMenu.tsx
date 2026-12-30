import { ChevronDown, Pin, PinOff, Puzzle } from 'lucide-react';
import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { AppTab } from '@/shared/types';
import { cn } from '@/shared/utils';
import { PluginIcon } from '@/modules/plugins';
import HeaderPopover from '@/modules/project-workspace/HeaderPopover';

/** One enabled plugin as the header lists it. */
type PluginsMenuItem = {
  id: AppTab;
  label: string;
  pluginName: string;
  iconFile: string;
  isPinned: boolean;
};

type PluginsMenuProps = {
  items: PluginsMenuItem[];
  activeTab: AppTab;
  /** False once the header holds as many pinned plugins as it has room for. */
  canPinMore: boolean;
  onSelect: (tab: AppTab) => void;
  onTogglePinned: (pluginName: string) => void;
};

/** From this many plugins on, the menu gets a filter field. */
const FILTER_FROM_PLUGIN_COUNT = 6;

/**
 * Rendered by WorkspaceTabs once more than two plugins are enabled: one button
 * that lists them all, so the header keeps its width however many are
 * installed. While a plugin that is not pinned is open, the button shows its
 * name, so the header still says what is on screen.
 */
export default function PluginsMenu({ items, activeTab, canPinMore, onSelect, onTogglePinned }: PluginsMenuProps) {
  const { t } = useTranslation();
  const buttonRef = useRef<HTMLButtonElement>(null);
  // Whether the list of plugins is showing.
  const [isOpen, setIsOpen] = useState(false);
  // What the user typed to narrow a long plugin list; cleared each time the menu closes.
  const [filter, setFilter] = useState('');

  const close = useCallback(() => {
    setIsOpen(false);
    setFilter('');
  }, []);

  // The open plugin, when it is one the header does not already show as a pinned icon.
  const activeUnpinned = items.find((item) => item.id === activeTab && !item.isPinned);
  const menuLabel = t('workspaceViews.plugins', { defaultValue: 'Plugins' });
  const filterLabel = t('workspaceViews.filterPlugins', { defaultValue: 'Filter plugins' });

  const query = filter.trim().toLowerCase();
  const matchingItems = query ? items.filter((item) => item.label.toLowerCase().includes(query)) : items;

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-label={activeUnpinned ? `${menuLabel}: ${activeUnpinned.label}` : menuLabel}
        title={menuLabel}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        onClick={() => (isOpen ? close() : setIsOpen(true))}
        className={cn(
          'flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2 text-[13px] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary/60',
          activeUnpinned
            ? 'bg-accent px-2.5 text-foreground'
            : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
        )}
      >
        {activeUnpinned ? (
          <PluginIcon
            pluginName={activeUnpinned.pluginName}
            iconFile={activeUnpinned.iconFile}
            className="flex h-3.5 w-3.5 shrink-0 items-center justify-center [&>svg]:h-full [&>svg]:w-full"
          />
        ) : (
          <Puzzle aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
        )}
        {activeUnpinned && <span className="max-w-28 truncate">{activeUnpinned.label}</span>}
        <ChevronDown aria-hidden="true" className="h-3 w-3 shrink-0" />
      </button>

      {isOpen && (
        <HeaderPopover anchorRef={buttonRef} onClose={close} align="end" label={menuLabel}>
          {items.length >= FILTER_FROM_PLUGIN_COUNT ? (
            <input
              type="search"
              autoFocus
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              aria-label={filterLabel}
              placeholder={filterLabel}
              className="m-1 h-8 rounded-md border border-border bg-background px-2 text-sm text-foreground outline-none focus:ring-1 focus:ring-primary"
            />
          ) : (
            <div className="px-2 pb-1 pt-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
              {menuLabel}
            </div>
          )}
          <ul className="min-h-0 overflow-y-auto">
            {matchingItems.map((item) => {
              const isActive = item.id === activeTab;
              const pinLabel = item.isPinned
                ? t('workspaceViews.unpinPlugin', { name: item.label, defaultValue: 'Unpin {{name}} from the header' })
                : t('workspaceViews.pinPlugin', { name: item.label, defaultValue: 'Pin {{name}} to the header' });
              return (
                <li key={item.id} className="flex items-center rounded-md hover:bg-accent">
                  <button
                    type="button"
                    aria-current={isActive ? 'true' : undefined}
                    onClick={() => {
                      close();
                      onSelect(item.id);
                    }}
                    className="flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
                  >
                    <PluginIcon
                      pluginName={item.pluginName}
                      iconFile={item.iconFile}
                      className="flex h-3.5 w-3.5 shrink-0 items-center justify-center [&>svg]:h-full [&>svg]:w-full"
                    />
                    <span className={cn('min-w-0 flex-1 truncate', isActive && 'font-semibold')}>{item.label}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={pinLabel}
                    title={pinLabel}
                    aria-pressed={item.isPinned}
                    disabled={!item.isPinned && !canPinMore}
                    onClick={() => onTogglePinned(item.pluginName)}
                    className={cn(
                      'mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded outline-none hover:bg-foreground/10 focus-visible:ring-2 focus-visible:ring-primary/60 disabled:opacity-40',
                      item.isPinned ? 'text-foreground' : 'text-muted-foreground',
                    )}
                  >
                    {item.isPinned
                      ? <PinOff aria-hidden="true" className="h-3.5 w-3.5" />
                      : <Pin aria-hidden="true" className="h-3.5 w-3.5" />}
                  </button>
                </li>
              );
            })}
          </ul>
          {matchingItems.length === 0 && (
            <p className="px-2 py-2 text-sm text-muted-foreground">
              {t('workspaceViews.noPlugins', { defaultValue: 'No plugin matches' })}
            </p>
          )}
        </HeaderPopover>
      )}
    </>
  );
}
