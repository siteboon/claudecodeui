import { Plus, X } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { ResolvedSessionTab, SessionTabStatus } from '@/shared/types';
import { cn } from '@/shared/utils';

type WorkspaceSessionTabsProps = {
  tabs: ResolvedSessionTab[];
  activeSessionId: string | null;
  onSelect: (sessionId: string) => void;
  onClose: (sessionId: string) => void;
  onMove: (draggedId: string, targetId: string) => void;
  /** Starts a new session in the active project. */
  onNewSession: () => void;
};

const STATUS_DOT_CLASS: Record<SessionTabStatus, string> = {
  running: 'animate-pulse bg-blue-500 shadow-[0_0_0_3px_rgba(59,130,246,0.25)]',
  background: 'bg-sky-400',
  attention: 'bg-amber-500',
  idle: 'bg-green-500',
};

/** Rendered by ProjectSessionTabsRegion to show the open sessions as a horizontal, reorderable tab strip with a status dot per session. */
export default function WorkspaceSessionTabs({
  tabs,
  activeSessionId,
  onSelect,
  onClose,
  onMove,
  onNewSession,
}: WorkspaceSessionTabsProps) {
  const { t } = useTranslation('common');
  // Which tab the pointer is dragging over, so the strip can mark the drop position while reordering.
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  // The tab being dragged; a drag carries no data other tabs could read reliably across browsers.
  const [draggedId, setDraggedId] = useState<string | null>(null);

  const statusLabel = (status: SessionTabStatus) => {
    switch (status) {
      case 'running':
        return t('sessionTabs.running', { defaultValue: 'Running' });
      case 'background':
        return t('sessionTabs.background', { defaultValue: 'Background work' });
      case 'attention':
        return t('sessionTabs.attention', { defaultValue: 'Waiting for your reply' });
      default:
        return t('sessionTabs.idle', { defaultValue: 'Idle' });
    }
  };

  return (
    <div
      role="tablist"
      aria-label={t('sessionTabs.label', { defaultValue: 'Open sessions' })}
      className="scrollbar-thin flex flex-shrink-0 items-center gap-1 overflow-x-auto border-b border-border/60 bg-muted/40 px-2 py-1.5"
    >
      <button
        type="button"
        aria-label={t('sessionTabs.new', { defaultValue: 'New session' })}
        title={t('sessionTabs.new', { defaultValue: 'New session' })}
        onClick={onNewSession}
        className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-background/70 hover:text-foreground"
      >
        <Plus className="h-4 w-4" />
      </button>
      {tabs.map((tab) => {
        const isActive = tab.id === activeSessionId;
        const label = statusLabel(tab.status);
        return (
          <div
            key={tab.id}
            role="tab"
            aria-selected={isActive}
            tabIndex={isActive ? 0 : -1}
            draggable
            title={`${tab.title} - ${tab.projectName}`}
            onClick={() => onSelect(tab.id)}
            onAuxClick={(event) => {
              // Middle click closes, as in a browser.
              if (event.button === 1) onClose(tab.id);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onSelect(tab.id);
              }
            }}
            onDragStart={() => setDraggedId(tab.id)}
            onDragOver={(event) => {
              event.preventDefault();
              setDragOverId(tab.id);
            }}
            onDragLeave={() => setDragOverId((current) => (current === tab.id ? null : current))}
            onDrop={(event) => {
              event.preventDefault();
              if (draggedId) onMove(draggedId, tab.id);
              setDraggedId(null);
              setDragOverId(null);
            }}
            onDragEnd={() => {
              setDraggedId(null);
              setDragOverId(null);
            }}
            className={cn(
              'group flex h-7 min-w-[8rem] max-w-[16rem] flex-shrink-0 cursor-pointer select-none items-center gap-2 rounded-md border px-3 text-xs transition-colors',
              isActive
                ? 'border-primary/40 bg-background text-foreground shadow-sm'
                : 'border-transparent text-muted-foreground hover:bg-background/60 hover:text-foreground',
              dragOverId === tab.id && draggedId !== tab.id && 'border-l-2 border-l-primary',
            )}
          >
            <span
              role="img"
              aria-label={label}
              className={cn('h-2 w-2 flex-shrink-0 rounded-full', STATUS_DOT_CLASS[tab.status])}
            />
            <span className="min-w-0 flex-1 truncate">{tab.title}</span>
            <button
              type="button"
              aria-label={t('sessionTabs.close', { defaultValue: 'Close tab' })}
              onClick={(event) => {
                event.stopPropagation();
                onClose(tab.id);
              }}
              className="flex-shrink-0 rounded p-0.5 opacity-0 hover:bg-muted group-hover:opacity-100 group-aria-selected:opacity-100"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
