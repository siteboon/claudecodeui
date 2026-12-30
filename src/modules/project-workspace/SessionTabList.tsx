import { X } from 'lucide-react';
import { useId } from 'react';
import { useTranslation } from 'react-i18next';

import type { SessionTabView } from '@/shared/types';
import { cn } from '@/shared/utils';
import SessionTabIcon from '@/modules/project-workspace/SessionTabIcon';

type SessionTabListProps = {
  tabs: SessionTabView[];
  onSelect: (tabId: string) => void;
  onClose: (tabId: string) => void;
};

/**
 * Rendered by WorkspaceSessionNav inside a popover: the tabs that do not fit in
 * the strip on desktop, and every open session on a phone, one row each.
 */
export default function SessionTabList({ tabs, onSelect, onClose }: SessionTabListProps) {
  const { t } = useTranslation();
  // Each close button is described by its row's title; see SessionTab for why its name is generic.
  const listId = useId();
  const closeLabel = t('sessionTabs.close', { defaultValue: 'Close tab' });

  return (
    <ul className="min-h-0 overflow-y-auto">
      {tabs.map((tab, index) => {
        const titleId = `${listId}-title-${index}`;
        return (
          <li key={tab.id} className="group flex items-center rounded-md hover:bg-accent">
            <button
              type="button"
              aria-current={tab.isActive ? 'true' : undefined}
              onClick={() => onSelect(tab.id)}
              className="flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
            >
              <SessionTabIcon tab={tab} />
              <span id={titleId} className={cn('min-w-0 flex-1 truncate', tab.isActive && 'font-semibold')}>{tab.title}</span>
              {tab.projectName && (
                <span className="max-w-24 shrink-0 truncate text-[11px] text-muted-foreground">{tab.projectName}</span>
              )}
              {tab.needsAttention && (
                <span
                  role="img"
                  aria-label={t('sessionTabs.needsAttention', { defaultValue: 'New activity' })}
                  className="h-2 w-2 shrink-0 rounded-full bg-amber-500"
                />
              )}
            </button>
            {tab.canClose && (
              <button
                type="button"
                aria-label={closeLabel}
                aria-describedby={titleId}
                title={closeLabel}
                onClick={() => onClose(tab.id)}
                className="mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded text-muted-foreground outline-none hover:bg-foreground/10 hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/60"
              >
                <X aria-hidden="true" className="h-3.5 w-3.5" />
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
