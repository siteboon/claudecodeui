import * as React from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Loader2, type LucideIcon } from 'lucide-react';

import { cn } from '@/shared/utils';
import { Button } from '@/shared/ui/Button';

type ButtonVariant = 'default' | 'destructive' | 'outline' | 'secondary' | 'ghost' | 'link';
type ButtonSize = 'default' | 'sm' | 'lg' | 'icon';

export type ActionMenuItem = {
  key: string;
  label: string;
  description?: string;
  icon?: LucideIcon;
  onSelect: () => void;
  disabled?: boolean;
  loading?: boolean;
  isDanger?: boolean;
  showDividerBefore?: boolean;
  closeOnSelect?: boolean;
  /** Marks the current choice in a menu that acts as a picker (settings defaults, model choice). */
  isSelected?: boolean;
};

type ActionMenuProps = {
  label: string;
  items: ActionMenuItem[];
  icon?: LucideIcon;
  ariaLabel?: string;
  align?: 'left' | 'right';
  variant?: ButtonVariant;
  size?: ButtonSize;
  className?: string;
  triggerClassName?: string;
  menuClassName?: string;
  disabled?: boolean;
  iconOnly?: boolean;
  portal?: boolean;
  header?: React.ReactNode;
  onOpenChange?: (open: boolean) => void;
};

/** Used by the mcp and sidebar modules for the "…" overflow menu on a server or session row. */
export function ActionMenu({
  label,
  items,
  icon: TriggerIcon,
  ariaLabel,
  align = 'right',
  variant = 'outline',
  size = 'sm',
  className,
  triggerClassName,
  menuClassName,
  disabled,
  iconOnly = false,
  portal = false,
  header,
  onOpenChange,
}: ActionMenuProps) {
  const [isOpen, setIsOpen] = React.useState(false);
  const [portalPosition, setPortalPosition] = React.useState<{ top: number; left: number } | null>(null);
  // 模态框中的菜单留在 dialog 子树内，避免被辅助阅读工具当作框外内容。
  const [portalContainer, setPortalContainer] = React.useState<HTMLElement | null>(null);
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const triggerRef = React.useRef<HTMLButtonElement | null>(null);
  const menuRef = React.useRef<HTMLDivElement | null>(null);
  // Whether closing should move focus back to the trigger. Set for keyboard
  // (Escape) and item selection, but left false for outside pointer clicks so
  // focus is not stolen from wherever the user clicked.
  const restoreFocusRef = React.useRef(false);
  const focusMenuOnOpenRef = React.useRef<'first' | 'last' | null>(null);
  const wasOpenRef = React.useRef(false);
  const menuId = React.useId();

  const setMenuOpen = React.useCallback((open: boolean) => {
    setIsOpen(open);
    if (!open) {
      setPortalPosition(null);
    }
    onOpenChange?.(open);
  }, [onOpenChange]);

  // Settings 的 dialog 外层不裁切内容，既保留正确层级，也保留可访问性。
  React.useLayoutEffect(() => {
    setPortalContainer(rootRef.current?.closest<HTMLElement>('[role="dialog"]') ?? null);
  }, []);

  React.useEffect(() => {
    if (!isOpen) {
      return;
    }

    const closeOnOutsideClick = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        rootRef.current
        && !rootRef.current.contains(target)
        && !menuRef.current?.contains(target)
      ) {
        setMenuOpen(false);
      }
    };

    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        restoreFocusRef.current = true;
        setMenuOpen(false);
      }
    };

    document.addEventListener('mousedown', closeOnOutsideClick);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('mousedown', closeOnOutsideClick);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [isOpen, setMenuOpen]);

  React.useEffect(() => {
    if (!isOpen || !portal) {
      return;
    }

    // A scroll inside the menu itself must not dismiss it: a long model list is
    // taller than the viewport and is scrolled internally, and the scroll event
    // would otherwise close the menu the user is scrolling.
    const closeOnScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && menuRef.current?.contains(target)) {
        return;
      }
      setMenuOpen(false);
    };
    const closeOnResize = () => setMenuOpen(false);
    window.addEventListener('resize', closeOnResize);
    window.addEventListener('scroll', closeOnScroll, true);
    return () => {
      window.removeEventListener('resize', closeOnResize);
      window.removeEventListener('scroll', closeOnScroll, true);
    };
  }, [isOpen, portal, setMenuOpen]);

  const focusMenuEdge = React.useCallback((edge: 'first' | 'last') => {
    const menu = menuRef.current;
    const items = menu?.querySelectorAll<HTMLButtonElement>(
      '[role="menuitem"]:not([disabled]), [role="menuitemradio"]:not([disabled])',
    );
    const index = edge === 'last' ? (items?.length ?? 1) - 1 : 0;
    (items?.[index] ?? menu)?.focus();
  }, []);

  // Move focus into the menu on open and back to the trigger on a keyboard or
  // selection close, so keyboard and screen-reader navigation match the menu role.
  React.useEffect(() => {
    if (isOpen) {
      wasOpenRef.current = true;
      if (focusMenuOnOpenRef.current) {
        focusMenuEdge(focusMenuOnOpenRef.current);
      }
      return;
    }

    if (wasOpenRef.current) {
      wasOpenRef.current = false;
      if (restoreFocusRef.current) {
        triggerRef.current?.focus();
      }
      restoreFocusRef.current = false;
    }
  }, [focusMenuEdge, isOpen]);

  const runItem = (item: ActionMenuItem) => {
    if (item.disabled || item.loading) {
      return;
    }

    if (item.closeOnSelect !== false) {
      restoreFocusRef.current = true;
      setMenuOpen(false);
    }
    item.onSelect();
  };

  const toggleMenu = () => {
    if (isOpen) {
      // The trigger keeps focus in the menu (its mousedown is prevented), so
      // closing from the trigger must hand focus back explicitly.
      restoreFocusRef.current = true;
      setMenuOpen(false);
      return;
    }

    if (portal && triggerRef.current) {
      const rect = triggerRef.current.getBoundingClientRect();
      const menuWidth = 260;
      const estimatedHeight = (header ? 52 : 0)
        + items.reduce((height, item) => height + (item.description ? 58 : 40) + (item.showDividerBefore ? 9 : 0), 12);
      setPortalPosition({
        top: rect.bottom + 6 + estimatedHeight <= window.innerHeight - 8
          ? rect.bottom + 6
          : Math.max(8, rect.top - estimatedHeight - 6),
        left: Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8)),
      });
    }
    setMenuOpen(true);
  };

  const menu = isOpen && (!portal || portalPosition) && (
    <div
      ref={menuRef}
      id={menuId}
      role="menu"
      tabIndex={-1}
      data-escape-layer
      onBlur={(event) => {
        if (event.relatedTarget !== triggerRef.current && !event.currentTarget.contains(event.relatedTarget)) {
          setMenuOpen(false);
        }
      }}
      onKeyDown={(event) => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        const enabledItems = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(
          '[role="menuitem"]:not([disabled]), [role="menuitemradio"]:not([disabled])',
        ));
        if (!enabledItems.length) return;
        const currentIndex = enabledItems.indexOf(document.activeElement as HTMLButtonElement);
        const nextIndex = event.key === 'Home' ? 0
          : event.key === 'End' ? enabledItems.length - 1
            : event.key === 'ArrowDown' ? (currentIndex + 1) % enabledItems.length
              : (currentIndex <= 0 ? enabledItems.length : currentIndex) - 1;
        const nextItem = enabledItems[nextIndex];
        nextItem.focus();
        nextItem.scrollIntoView?.({ block: 'nearest' });
      }}
      className={cn(
        portal ? (portalContainer ? 'fixed z-[10000]' : 'fixed z-[70]') : 'absolute top-full z-50 mt-2',
        'min-w-[220px] rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg',
        'animate-in fade-in-0 zoom-in-95',
        !portal && (align === 'right' ? 'right-0' : 'left-0'),
        menuClassName,
      )}
      style={{
        ...(portal && portalPosition ? portalPosition : {}),
        // A provider can list dozens of models. Without a cap the menu runs off
        // the bottom of the screen, and its own scrolling would have nothing to
        // scroll: the choices past the fold would be unreachable.
        maxHeight: 'min(70vh, 420px)',
        overflowY: 'auto',
      }}
    >
      {header}
      {items.map((item) => {
        const Icon = item.icon;
        // An item that carries `isSelected` is one choice among several, so it
        // reports itself as a radio option; a plain action keeps `menuitem`.
        const isChoice = item.isSelected !== undefined;
        return (
          <React.Fragment key={item.key}>
            {item.showDividerBefore && <div className="mx-2 my-1 h-px bg-border" />}
            <button
              type="button"
              role={isChoice ? 'menuitemradio' : 'menuitem'}
              aria-checked={isChoice ? item.isSelected : undefined}
              disabled={item.disabled || item.loading}
              tabIndex={-1}
              onClick={() => runItem(item)}
              className={cn(
                'flex w-full items-start gap-3 rounded-md px-3 py-2 text-left text-sm transition-colors',
                'focus:outline-none focus-visible:bg-accent',
                item.isSelected && 'bg-accent/60',
                item.disabled || item.loading
                  ? 'cursor-not-allowed opacity-50'
                  : item.isDanger
                    ? 'text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950'
                    : 'hover:bg-accent',
              )}
            >
              {item.loading ? (
                <Loader2 className="mt-0.5 h-4 w-4 flex-shrink-0 animate-spin" />
              ) : (
                Icon && <Icon className="mt-0.5 h-4 w-4 flex-shrink-0" />
              )}
              <span className="min-w-0 flex-1">
                <span className="flex items-center justify-between gap-2">
                  <span className="font-medium leading-5">{item.label}</span>
                  {item.isSelected && <Check className="h-4 w-4 flex-shrink-0 text-primary" />}
                </span>
                {item.description && (
                  <span className="mt-0.5 block text-xs leading-4 text-muted-foreground">
                    {item.description}
                  </span>
                )}
              </span>
            </button>
          </React.Fragment>
        );
      })}
    </div>
  );

  return (
    <div ref={rootRef} className={cn('relative inline-flex', className)}>
      <Button
        ref={triggerRef}
        type="button"
        variant={variant}
        size={size}
        className={triggerClassName}
        disabled={disabled}
        aria-label={ariaLabel || label}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-controls={isOpen ? menuId : undefined}
        onMouseDown={(event) => {
          // Keep focus in the open menu until the trigger click closes it.
          if (isOpen) event.preventDefault();
        }}
        onBlur={(event) => {
          if (isOpen && !menuRef.current?.contains(event.relatedTarget)) setMenuOpen(false);
        }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          event.preventDefault();
          const edge = event.key === 'ArrowUp' ? 'last' : 'first';
          if (isOpen) {
            focusMenuEdge(edge);
            return;
          }
          focusMenuOnOpenRef.current = edge;
          toggleMenu();
        }}
        onClick={() => {
          focusMenuOnOpenRef.current = 'first';
          toggleMenu();
        }}
      >
        {TriggerIcon && <TriggerIcon className="h-4 w-4" />}
        {!iconOnly && (
          <>
            <span>{label}</span>
            <ChevronDown className={cn('h-4 w-4 transition-transform', isOpen && 'rotate-180')} />
          </>
        )}
      </Button>

      {portal && typeof document !== 'undefined' ? createPortal(menu, portalContainer ?? document.body) : menu}
    </div>
  );
}
