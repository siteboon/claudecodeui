import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';

import { cn } from '@/shared/utils';

type HeaderPopoverProps = {
  /** The button the panel hangs from; clicks on it are left to its own handler. */
  anchorRef: RefObject<HTMLElement>;
  onClose: () => void;
  /** Which edge of the anchor the panel lines up with. */
  align?: 'start' | 'end';
  /** Names the panel for assistive technology. */
  label: string;
  className?: string;
  children: ReactNode;
};

/** Where the panel is drawn, in window coordinates. */
type PanelPosition = { top: number; left: number; maxHeight: number };

/** What the panel hands the keyboard focus to when it opens: its first control. */
const FOCUSABLE_SELECTOR = 'input:not([disabled]), button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

/** Space kept between the panel and the edge of the window. */
const VIEWPORT_MARGIN = 8;
/** Gap between the anchor and the panel. */
const ANCHOR_GAP = 6;

/**
 * Rendered by the header's session tabs, new-session button and plugins button for
 * the panel each one drops below itself. It is drawn in a portal with a fixed
 * position because the tab strip clips its own overflow, and a panel inside it
 * would be cut off with it.
 */
export default function HeaderPopover({
  anchorRef,
  onClose,
  align = 'start',
  label,
  className,
  children,
}: HeaderPopoverProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  // Where the panel sits in the window; null until the anchor has been measured, so it never
  // paints in the corner first.
  const [position, setPosition] = useState<PanelPosition | null>(null);

  const place = useCallback(() => {
    const anchor = anchorRef.current;
    if (!anchor) {
      return;
    }
    const rect = anchor.getBoundingClientRect();
    const top = rect.bottom + ANCHOR_GAP;
    // The panel keeps a margin to both sides of the window: a button near the right edge
    // would otherwise push a left-aligned panel, and its close buttons, out of sight.
    const panelWidth = panelRef.current?.offsetWidth ?? 0;
    const furthestLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - panelWidth - VIEWPORT_MARGIN);
    const wantedLeft = align === 'end' ? rect.right - panelWidth : rect.left;
    const next: PanelPosition = {
      top,
      left: Math.min(Math.max(VIEWPORT_MARGIN, wantedLeft), furthestLeft),
      maxHeight: Math.max(120, window.innerHeight - top - VIEWPORT_MARGIN),
    };
    // Scrolling fires often: keep the same object, and so skip a render, when nothing moved.
    setPosition((previous) => (
      previous && previous.top === next.top && previous.left === next.left && previous.maxHeight === next.maxHeight
        ? previous
        : next
    ));
  }, [align, anchorRef]);

  useLayoutEffect(() => {
    place();
  }, [place]);

  // Keyboard users land in the panel when it opens: it is drawn at the end of the page, so the
  // Tab key would not reach it from its button. It can only take the focus once it is placed,
  // because until then it is hidden.
  const isPlaced = position !== null;
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (isPlaced && panel && !panel.contains(document.activeElement)) {
      (panel.querySelector<HTMLElement>(FOCUSABLE_SELECTOR) ?? panel).focus({ preventScroll: true });
    }
  }, [isPlaced]);

  // When the panel closes while the focus is in it, the focus goes back to its button and not
  // to the top of the page.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const anchor = anchorRef.current;
    return () => {
      if (panel?.contains(document.activeElement)) {
        anchor?.focus({ preventScroll: true });
      }
    };
  }, [anchorRef]);

  useEffect(() => {
    const closeOnOutsidePress = (event: MouseEvent) => {
      const target = event.target as Node;
      if (panelRef.current?.contains(target) || anchorRef.current?.contains(target)) {
        return;
      }
      onClose();
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
        anchorRef.current?.focus();
      }
    };
    // The Tab key leaving the panel closes it, as a click elsewhere does.
    const closeWhenFocusLeaves = (event: FocusEvent) => {
      const next = event.relatedTarget;
      if (!(next instanceof Node) || panelRef.current?.contains(next) || anchorRef.current?.contains(next)) {
        return;
      }
      onClose();
    };
    const panel = panelRef.current;

    document.addEventListener('mousedown', closeOnOutsidePress);
    document.addEventListener('keydown', closeOnEscape);
    panel?.addEventListener('focusout', closeWhenFocusLeaves);
    // The panel follows its button when the page moves or the window changes size. It does not
    // close: the chat scrolls by itself while a reply is written, and a phone's keyboard
    // resizes the window when the filter field takes the focus.
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      document.removeEventListener('mousedown', closeOnOutsidePress);
      document.removeEventListener('keydown', closeOnEscape);
      panel?.removeEventListener('focusout', closeWhenFocusLeaves);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [anchorRef, onClose, place]);

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label={label}
      // Takes the focus itself when it holds no control.
      tabIndex={-1}
      // Page-wide Escape handlers (stopping a chat turn, closing the editor) step aside while this is open.
      data-escape-layer
      style={position ?? { visibility: 'hidden' }}
      className={cn(
        'fixed z-50 flex w-72 max-w-[calc(100vw-1rem)] flex-col overflow-hidden rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg outline-none',
        className,
      )}
    >
      {children}
    </div>,
    document.body,
  );
}
