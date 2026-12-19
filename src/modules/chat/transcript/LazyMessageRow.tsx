import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';

import type { ChatMessage } from '@/shared/types';
import type { LazyRowObserver } from '@/modules/chat/hooks/useLazyRowObserver';

/**
 * Mounts a transcript row's real content only while the row is near the
 * viewport, and swaps it for a fixed-height placeholder otherwise.
 *
 * The transcript renders every loaded message into the DOM, so "Load all" on a
 * long session used to commit tens of thousands of markdown/tool subtrees at
 * once — a gigabyte-scale tab. The wrapper element here always stays in the
 * DOM (carrying the row's `data-message-timestamp`, so search jumps and scroll
 * anchors keep working against unmounted rows), while the expensive subtree
 * exists only inside a band around the viewport.
 *
 * The placeholder reuses the row's last measured height, so scrolling back
 * through previously seen content changes no scroll geometry at all; rows
 * never yet measured use an estimate. Where the browser does not anchor the
 * scroll position across that height change (WebKit), the mounting row below
 * restores the displaced offset itself — see the commit layout effect.
 */

/** Placeholder height for rows that have never been measured. */
const ESTIMATED_ROW_HEIGHT_PX = 100;

/**
 * Whether the engine keeps the viewport still on its own when content above it
 * changes size (Blink and Gecko do, via `overflow-anchor`; WebKit does not, so
 * the row restores the displaced scroll offset itself). Runtime probed, hence
 * a function rather than a constant.
 */
const browserAnchorsScrollChanges = (): boolean =>
  typeof CSS !== 'undefined'
  && typeof CSS.supports === 'function'
  && CSS.supports('overflow-anchor', 'auto');

/** Corrections being applied to one scroll container within a single commit. */
type ScrollCorrectionLedger = {
  /** The captured offset the commit's combined displacement starts from. */
  baseTop: number | null;
  /**
   * Height changes contributed by the commit's rows so far, plus any viewport
   * drift the commit has absorbed.
   */
  totalDelta: number;
  /**
   * The offset the ledger last wrote for this commit, after clamping. A row's
   * drift is measured against it, so the ledger's own writes are not misread
   * as user scrolling. Null until the first write, when the base is the
   * reference.
   */
  lastWritten: number | null;
};

/**
 * Corrections per scroll container, shared by the rows whose content mounts in
 * one commit: each contributes its height change to one combined displacement,
 * so writing the offset from a shared base cannot let the last row overwrite
 * the earlier rows' corrections. Cleared on a microtask after every apply —
 * a commit's layout effects all run in one synchronous task, so the next
 * commit seeds the ledger from its own captured offset.
 */
const correctionLedgers = new WeakMap<HTMLElement, ScrollCorrectionLedger>();

type LazyMessageRowProps = {
  lazyRows: LazyRowObserver | null;
  /** The transcript's scroll container, used to restore offsets a mount displaces. */
  scrollContainerRef: RefObject<HTMLDivElement>;
  /** Mirrors the row's own `data-message-timestamp`, present even while unmounted. */
  timestamp: ChatMessage['timestamp'] | undefined;
  /**
   * Rows near the tail render their content on first commit so the initial
   * scroll-to-bottom measures real heights; everything older starts as a
   * placeholder and mounts when scrolled toward.
   */
  initiallyNearViewport: boolean;
  /** Extra classes on the row's own box, which is what the list spaces. */
  className?: string;
  children: ReactNode;
};

export default function LazyMessageRow({
  lazyRows,
  scrollContainerRef,
  timestamp,
  initiallyNearViewport,
  className,
  children,
}: LazyMessageRowProps) {
  const [isNearViewport, setIsNearViewport] = useState(initiallyNearViewport);
  const [measuredHeight, setMeasuredHeight] = useState<number | null>(null);
  const elementRef = useRef<HTMLDivElement | null>(null);
  // The placeholder height, the container offset, and the row's screen
  // position captured together when the row re-enters the band, so the commit
  // that swaps in real content can restore the scroll offset the height
  // change displaced from a consistent snapshot — and judge eligibility from
  // a position the swap and its clamp have not yet moved. Null when the row
  // was already mounted.
  const mountBaseRef = useRef<{ height: number; top: number; rowTop: number } | null>(null);

  const handleNearViewportChange = useCallback((nextIsNearViewport: boolean) => {
    const element = elementRef.current;
    if (!nextIsNearViewport) {
      // Measured now, while the content is still in the DOM, so the
      // placeholder that replaces it occupies exactly the same space. That
      // includes 0px (a hidden thinking row renders nothing) and fractions of
      // a pixel, which offsetHeight would round: a placeholder taller than the
      // content, on a row just past the band's top edge, reaches back into the
      // band, remounts the content, drops out again, and repeats forever where
      // no scroll anchoring absorbs the shift (Safari).
      const rect = element?.getBoundingClientRect();
      // A 0x0 box means the row is not rendered at all (hidden tab), which
      // says nothing about its height, so the last measurement is kept.
      if (rect && (rect.width > 0 || rect.height > 0)) {
        setMeasuredHeight(rect.height);
      }
    } else if (element && element.style.height !== '') {
      // Entering the band as a placeholder: remember the height the swap will
      // remove and the offset it displaces from, both read again after the
      // content commits (in the layout effect).
      const container = scrollContainerRef.current;
      const rect = element.getBoundingClientRect();
      if (container && rect && (rect.width > 0 || rect.height > 0)) {
        mountBaseRef.current = { height: rect.height, top: container.scrollTop, rowTop: rect.top };
      }
    }
    setIsNearViewport(nextIsNearViewport);
  }, [scrollContainerRef]);

  useEffect(() => {
    const element = elementRef.current;
    if (!lazyRows || !element) return undefined;
    return lazyRows.observe(element, handleNearViewportChange);
  }, [lazyRows, handleNearViewportChange]);

  const isMounted = lazyRows === null || isNearViewport;

  // Runs after the content commits, before paint: if the placeholder-to-content
  // swap changed this row's height while the row sat above the viewport top,
  // shift the scroll offset by the same amount. Without it an engine without
  // scroll anchoring (WebKit, i.e. iPhone Safari) jumps the viewport on every
  // band entry during an upward scroll — and each jump re-arms this very
  // observer, the mount/unmount churn iPhone users see as "glitter".
  useLayoutEffect(() => {
    const base = mountBaseRef.current;
    mountBaseRef.current = null;
    if (!base || !isMounted) return;
    const element = elementRef.current;
    const container = scrollContainerRef.current;
    if (!element || !container) return;
    if (browserAnchorsScrollChanges()) return;
    const elementRect = element.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    // A 0x0 box means the row is not rendered at all (hidden tab); nothing to restore.
    if (!(elementRect.width > 0 || elementRect.height > 0)) return;
    const heightDelta = elementRect.height - base.height;
    if (heightDelta === 0) return;
    const maxOffset = Math.max(container.scrollHeight - container.clientHeight, 0);
    // Layout clamps the offset into the changed scroll range when the change
    // pulled the maximum under a parked offset (a shrinking row at or near the
    // bottom edge). The clamp erases the drift signal, so a clamped row
    // targets the captured offset without drift rather than skipping the
    // correction: at the bottom edge the clamp alone already preserves the
    // view, and a partway offset would otherwise keep a double-counted
    // remainder — while applying the delta to the live offset would correct
    // the bottom edge twice.
    const clampedByLayout = base.top > maxOffset && container.scrollTop === maxOffset;
    // Momentum scrolling moves the viewport between the band-entry capture and
    // this commit (React can run the observer's update in a later task).
    // Measure the drift against the offset the ledger last wrote (the shared
    // base for the commit's first correcting row) — later rows then carry
    // their drift into the accumulated displacement instead of recomputing
    // against the shared base and dropping it, or re-reading an earlier row's
    // write and doubling it.
    const ledger = correctionLedgers.get(container);
    const referenceOffset = clampedByLayout
      ? null
      : (ledger?.lastWritten ?? ledger?.baseTop ?? base.top);
    const drift = referenceOffset === null ? 0 : container.scrollTop - referenceOffset;
    // Only a row reaching above the viewport's visible top displaces content
    // the user is looking at; growth of a row the user has already scrolled
    // into view renders in place, and growth fully below the top is naturally
    // revealed by scrolling. Eligibility uses the captured screen position
    // adjusted for the drift — the swap and a layout clamp it triggers can
    // move a row that was above the top below it, and a clamped row still
    // needs its correction, so clamp movement is excluded from the adjustment.
    if (!(base.rowTop - drift < containerRect.top)) return;
    // Contribute to the commit's combined displacement instead of writing an
    // absolute offset from this row's own capture: rows mounting in one commit
    // would otherwise each write from the same captured offset and the last
    // write would erase the earlier corrections.
    const activeLedger = ledger ?? { baseTop: null, totalDelta: 0, lastWritten: null };
    if (!ledger) correctionLedgers.set(container, activeLedger);
    if (activeLedger.baseTop === null) activeLedger.baseTop = base.top;
    activeLedger.totalDelta += drift + heightDelta;
    const target = Math.min(Math.max(activeLedger.baseTop + activeLedger.totalDelta, 0), maxOffset);
    activeLedger.lastWritten = target;
    container.scrollTop = target;
    queueMicrotask(() => {
      activeLedger.baseTop = null;
      activeLedger.totalDelta = 0;
      activeLedger.lastWritten = null;
    });
  }, [isMounted, scrollContainerRef]);

  return (
    <div
      ref={elementRef}
      data-message-timestamp={timestamp || undefined}
      className={className}
      style={isMounted ? undefined : { height: measuredHeight ?? ESTIMATED_ROW_HEIGHT_PX }}
    >
      {isMounted ? children : null}
    </div>
  );
}
