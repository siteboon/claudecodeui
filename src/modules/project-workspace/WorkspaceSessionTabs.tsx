import { Pencil, Plus, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import SessionTabContextMenu from '@/modules/project-workspace/SessionTabContextMenu';
import type { SessionTabMenuAction } from '@/modules/project-workspace/SessionTabContextMenu';
import type { ResolvedSessionTab, SessionTabStatus } from '@/shared/types';
import { cn } from '@/shared/utils';

type WorkspaceSessionTabsProps = {
  tabs: ResolvedSessionTab[];
  activeSessionId: string | null;
  onSelect: (sessionId: string) => void;
  onClose: (sessionId: string) => void;
  /** Closes several tabs at once (the close-others, left, right and all menu entries). */
  onCloseMany: (sessionIds: string[]) => void;
  /** Renames the session the tab shows. */
  onRename: (sessionId: string, name: string) => void;
  /** Turns a preview tab (shown in italics) into a permanent one. */
  onPin: (sessionId: string) => void;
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
  onCloseMany,
  onRename,
  onPin,
  onMove,
  onNewSession,
}: WorkspaceSessionTabsProps) {
  const { t } = useTranslation('common');
  // Which tab the pointer is dragging over, so the strip can mark the drop position while reordering.
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  // The tab being dragged; a drag carries no data other tabs could read reliably across browsers.
  const [draggedId, setDraggedId] = useState<string | null>(null);

  // The tab being renamed in place, with the text typed so far.
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);

  // The tab to focus again once a rename finished from the keyboard, as removing the input would drop the focus.
  const refocusTabIdRef = useRef<string | null>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const isRenaming = renaming !== null;
  useEffect(() => {
    if (isRenaming || refocusTabIdRef.current === null) return;
    const tabId = refocusTabIdRef.current;
    refocusTabIdRef.current = null;
    Array.from(stripRef.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])
      .find((element) => element.dataset.tabId === tabId)
      ?.focus();
  }, [isRenaming]);
  useEffect(() => {
    if (!isRenaming) return;
    renameInputRef.current?.focus();
    renameInputRef.current?.select();
  }, [isRenaming]);

  const commitRename = () => {
    if (renaming) {
      const tab = tabs.find((candidate) => candidate.id === renaming.id);
      const name = renaming.value.trim();
      // An empty or unchanged name is a cancelled edit, not a rename.
      if (tab && name && name !== tab.title) onRename(renaming.id, name);
    }
    setRenaming(null);
  };

  const startRename = (tab: ResolvedSessionTab) => setRenaming({ id: tab.id, value: tab.title });

  const menuActions = (tabId: string): SessionTabMenuAction[] => {
    const index = tabs.findIndex((tab) => tab.id === tabId);
    const tab = tabs[index];
    if (!tab) return [];
    const idsWhere = (keep: (position: number) => boolean) => tabs.filter((_, position) => keep(position)).map((candidate) => candidate.id);
    const others = idsWhere((position) => position !== index);
    const left = idsWhere((position) => position < index);
    const right = idsWhere((position) => position > index);
    return [
      {
        key: 'rename',
        icon: Pencil,
        label: t('sessionTabs.rename', { defaultValue: 'Rename' }),
        // A double-click keeps a preview tab open instead of renaming it, so F2 is the one shortcut that always works.
        shortcut: tab.isPreview ? 'F2' : t('sessionTabs.shortcutDoubleClick', { defaultValue: 'Double-click' }),
        onSelect: () => startRename(tab),
      },
      ...(tab.isPreview
        ? [{
            key: 'keepOpen',
            label: t('sessionTabs.keepOpen', { defaultValue: 'Keep Open' }),
            shortcut: t('sessionTabs.shortcutDoubleClick', { defaultValue: 'Double-click' }),
            onSelect: () => onPin(tab.id),
          }]
        : []),
      {
        key: 'close',
        icon: X,
        label: t('sessionTabs.closeTab', { defaultValue: 'Close' }),
        shortcut: t('sessionTabs.shortcutMiddleClick', { defaultValue: 'Middle-click' }),
        onSelect: () => onClose(tab.id),
        showDividerBefore: true,
      },
      {
        key: 'closeOthers',
        label: t('sessionTabs.closeOthers', { defaultValue: 'Close Others' }),
        onSelect: () => onCloseMany(others),
        disabled: others.length === 0,
      },
      {
        key: 'closeLeft',
        label: t('sessionTabs.closeLeft', { defaultValue: 'Close Tabs to Left' }),
        onSelect: () => onCloseMany(left),
        disabled: left.length === 0,
      },
      {
        key: 'closeRight',
        label: t('sessionTabs.closeRight', { defaultValue: 'Close Tabs to Right' }),
        onSelect: () => onCloseMany(right),
        disabled: right.length === 0,
      },
      {
        key: 'closeAll',
        label: t('sessionTabs.closeAll', { defaultValue: 'Close All' }),
        onSelect: () => onCloseMany(tabs.map((candidate) => candidate.id)),
        showDividerBefore: true,
      },
    ];
  };

  // When the route shows no open tab (a session opened elsewhere), the first tab stays reachable by Tab.
  const hasActiveTab = tabs.some((tab) => tab.id === activeSessionId);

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
      ref={stripRef}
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
            data-tab-id={tab.id}
            aria-selected={isActive}
            tabIndex={isActive || (!hasActiveTab && tab.id === tabs[0]?.id) ? 0 : -1}
            draggable={renaming?.id !== tab.id}
            title={`${tab.title} - ${tab.projectName}`}
            onClick={() => onSelect(tab.id)}
            onDoubleClick={() => {
              // A preview tab is kept open by a double-click, as in VS Code; a permanent one is renamed.
              if (tab.isPreview) onPin(tab.id);
              else startRename(tab);
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              setMenu({ id: tab.id, x: event.clientX, y: event.clientY });
            }}
            onAuxClick={(event) => {
              // Middle click closes, as in a browser.
              if (event.button === 1) onClose(tab.id);
            }}
            onKeyDown={(event) => {
              if (event.target !== event.currentTarget) return;
              const moveFocus = (target: number) => {
                const siblings = Array.from(event.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[role="tab"]') ?? []);
                if (siblings.length === 0) return;
                event.preventDefault();
                siblings[(target + siblings.length) % siblings.length]?.focus();
              };
              const position = tabs.findIndex((candidate) => candidate.id === tab.id);
              // Roving focus: arrows move focus between tabs and Enter or Space selects the focused one.
              if (event.key === 'ArrowRight') return moveFocus(position + 1);
              if (event.key === 'ArrowLeft') return moveFocus(position - 1);
              if (event.key === 'Home') return moveFocus(0);
              if (event.key === 'End') return moveFocus(tabs.length - 1);
              if (event.key === 'F2') {
                event.preventDefault();
                startRename(tab);
                return;
              }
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
              // The marked edge is where the dragged tab will land: past the target when moving rightwards.
              dragOverId === tab.id && draggedId !== tab.id && (
                tabs.findIndex((candidate) => candidate.id === draggedId) < tabs.findIndex((candidate) => candidate.id === tab.id)
                  ? 'border-r-2 border-r-primary'
                  : 'border-l-2 border-l-primary'
              ),
            )}
          >
            <span
              role="img"
              aria-label={label}
              className={cn('h-2 w-2 flex-shrink-0 rounded-full', STATUS_DOT_CLASS[tab.status])}
            />
            {renaming?.id === tab.id ? (
              <input
                ref={renameInputRef}
                value={renaming.value}
                maxLength={120}
                aria-label={t('sessionTabs.renameLabel', { defaultValue: 'Tab name' })}
                onChange={(event) => setRenaming({ id: tab.id, value: event.target.value })}
                onClick={(event) => event.stopPropagation()}
                onDoubleClick={(event) => event.stopPropagation()}
                onBlur={commitRename}
                onKeyDown={(event) => {
                  // Keep keystrokes from reaching the tab's own shortcuts and the workspace's global ones.
                  event.stopPropagation();
                  if (event.key === 'Enter') {
                    if (event.nativeEvent.isComposing) return;
                    event.preventDefault();
                    refocusTabIdRef.current = tab.id;
                    commitRename();
                  } else if (event.key === 'Escape') {
                    event.preventDefault();
                    refocusTabIdRef.current = tab.id;
                    setRenaming(null);
                  }
                }}
                className="min-w-0 flex-1 rounded border border-primary/50 bg-background px-1 text-xs text-foreground outline-none"
              />
            ) : (
              <span className={cn('min-w-0 flex-1 truncate', tab.isPreview && 'italic')}>{tab.title}</span>
            )}
            <button
              type="button"
              aria-label={t('sessionTabs.close', { defaultValue: 'Close tab' })}
              onClick={(event) => {
                event.stopPropagation();
                onClose(tab.id);
              }}
              className="flex-shrink-0 rounded p-0.5 opacity-0 hover:bg-muted group-hover:opacity-100 group-aria-selected:opacity-100 focus-visible:opacity-100"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        );
      })}
      {menu && (
        <SessionTabContextMenu
          x={menu.x}
          y={menu.y}
          actions={menuActions(menu.id)}
          ariaLabel={t('sessionTabs.menuLabel', { defaultValue: 'Tab actions' })}
          onClose={closeMenu}
        />
      )}
    </div>
  );
}
