import { Fragment, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import type { LucideIcon } from 'lucide-react';

import { cn } from '@/shared/utils';

export type SessionTabMenuAction = {
  key: string;
  label: string;
  icon?: LucideIcon;
  onSelect: () => void;
  /** How the same action is reached without the menu, shown at the right edge. */
  shortcut?: string;
  disabled?: boolean;
  showDividerBefore?: boolean;
};

type SessionTabContextMenuProps = {
  /** Viewport position of the right click. */
  x: number;
  y: number;
  actions: SessionTabMenuAction[];
  ariaLabel: string;
  onClose: () => void;
};

const MENU_WIDTH = 220;
const MENU_ITEM_HEIGHT = 36;
const VIEWPORT_PADDING = 8;

/** Rendered by WorkspaceSessionTabs to show the right-click actions (rename, close variants) for one session tab. */
export default function SessionTabContextMenu({ x, y, actions, ariaLabel, onClose }: SessionTabContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);

  // Keep the menu inside the viewport; its height is estimated from the number of items.
  const estimatedHeight = actions.length * MENU_ITEM_HEIGHT + 16;
  const left = Math.max(VIEWPORT_PADDING, Math.min(x, window.innerWidth - MENU_WIDTH - VIEWPORT_PADDING));
  const top = Math.max(VIEWPORT_PADDING, Math.min(y, window.innerHeight - estimatedHeight - VIEWPORT_PADDING));

  useEffect(() => {
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')?.focus();

    const handleOutsideMouseDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) onClose();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
        return;
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])') ?? []);
      if (items.length === 0) return;
      event.preventDefault();
      const current = items.indexOf(document.activeElement as HTMLElement);
      const step = event.key === 'ArrowDown' ? 1 : -1;
      items[(current + step + items.length) % items.length]?.focus();
    };

    document.addEventListener('mousedown', handleOutsideMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('blur', onClose);
    window.addEventListener('resize', onClose);
    return () => {
      document.removeEventListener('mousedown', handleOutsideMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('blur', onClose);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose]);

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={ariaLabel}
      style={{ position: 'fixed', left, top, width: MENU_WIDTH, zIndex: 9999 }}
      onContextMenu={(event) => event.preventDefault()}
      className="rounded-lg border border-border bg-popover px-1 py-1 shadow-lg animate-in fade-in-0 zoom-in-95"
    >
      {actions.map((action) => (
        <Fragment key={action.key}>
          {action.showDividerBefore && <div className="mx-2 my-1 h-px bg-border" />}
          <button
            type="button"
            role="menuitem"
            disabled={action.disabled}
            onClick={() => {
              onClose();
              action.onSelect();
            }}
            className={cn(
              'flex w-full items-center gap-3 rounded-md px-3 py-2 text-left text-sm transition-colors focus:bg-accent focus:outline-none',
              action.disabled ? 'cursor-not-allowed opacity-50' : 'hover:bg-accent',
            )}
          >
            {action.icon ? <action.icon className="h-4 w-4 flex-shrink-0" /> : <span className="h-4 w-4 flex-shrink-0" />}
            <span className="flex-1">{action.label}</span>
            {action.shortcut && (
              <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">{action.shortcut}</span>
            )}
          </button>
        </Fragment>
      ))}
    </div>,
    document.body,
  );
}
