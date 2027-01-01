import { afterEach, describe, expect, it, vi } from 'vitest';
import React, { useRef } from 'react';
import type { ReactNode } from 'react';
import { act, render } from '@testing-library/react';

import { useLazyRowObserver } from '@/modules/chat/hooks/useLazyRowObserver';
import LazyMessageRow from '@/modules/chat/transcript/LazyMessageRow';

/**
 * Drivable IntersectionObserver stand-in: jsdom has none, so these tests
 * install one and fire its callback by hand to walk a row through the
 * near-viewport / far-away transitions.
 */
class StubIntersectionObserver {
  static instances: StubIntersectionObserver[] = [];

  callback: IntersectionObserverCallback;
  observed: Element[] = [];

  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
    StubIntersectionObserver.instances.push(this);
  }

  observe(element: Element): void {
    this.observed.push(element);
  }

  unobserve(element: Element): void {
    this.observed = this.observed.filter((observed) => observed !== element);
  }

  disconnect(): void {
    this.observed = [];
  }
}

function fireIntersection(
  observer: StubIntersectionObserver,
  target: Element,
  isIntersecting: boolean,
  rect: { width: number; height: number } = { width: 100, height: 40 },
): void {
  act(() => {
    observer.callback(
      [{ target, isIntersecting, boundingClientRect: rect } as IntersectionObserverEntry],
      observer as unknown as IntersectionObserver,
    );
  });
}

/** One entry as the observer reports it; the widened parameter types keep the cast comparable. */
function makeEntry(
  target: Element,
  isIntersecting: boolean,
  rect: { width: number; height: number },
): IntersectionObserverEntry {
  return { target, isIntersecting, boundingClientRect: rect } as IntersectionObserverEntry;
}

function Harness({
  initiallyNearViewport,
  content = <span data-testid="row-content">expensive content</span>,
  rows = 1,
}: {
  initiallyNearViewport: boolean;
  content?: ReactNode;
  /** How many transcript rows to render under one shared observer. */
  rows?: number;
}) {
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const lazyRows = useLazyRowObserver(scrollContainerRef);
  return (
    <div ref={scrollContainerRef}>
      {Array.from({ length: rows }, (_, index) => (
        <LazyMessageRow
          key={index}
          lazyRows={lazyRows}
          scrollContainerRef={scrollContainerRef}
          timestamp={`2026-01-0${index + 1}T00:00:00.000Z`}
          initiallyNearViewport={initiallyNearViewport}
        >
          {content}
        </LazyMessageRow>
      ))}
    </div>
  );
}

/**
 * Gives the wrapper the box a browser would lay out: the placeholder's inline
 * height while unmounted, the content's height while mounted. jsdom has no
 * layout, so both readings the component could take (the exact rect and the
 * integer-rounded offsetHeight) are derived from that one model.
 */
function modelRowLayout(wrapper: HTMLElement, contentHeight: number): () => number {
  const currentHeight = () => (wrapper.style.height === '' ? contentHeight : parseFloat(wrapper.style.height));
  Object.defineProperty(wrapper, 'offsetHeight', { get: () => Math.round(currentHeight()), configurable: true });
  wrapper.getBoundingClientRect = () => ({ width: 800, height: currentHeight() }) as DOMRect;
  return currentHeight;
}

/**
 * Lays out a 600px-tall scroller and a row whose content renders `contentHeight`
 * px but whose placeholder is the 100px estimate, with the row's top edge fixed
 * at `rowTop` screen coordinates — how a real layout behaves between the two
 * states when nothing scrolls. 2400px of content sits above the row and 500px
 * below it, so the placeholder layout's maximum offset is exactly 2400.
 * jsdom has no layout, so every reading the component takes is derived from the
 * placeholder's inline height.
 */
function modelScrollerAndRow(
  scroller: HTMLElement,
  wrapper: HTMLElement,
  rowTop: number,
  contentHeight = 400,
): { get: () => number; set: (value: number) => void } {
  scroller.getBoundingClientRect = () => ({ top: 0, bottom: 600, height: 600 }) as DOMRect;
  const rowHeight = () => (wrapper.style.height === '' ? contentHeight : parseFloat(wrapper.style.height));
  const maxOffset = () => 2400 + rowHeight() + 500 - 600;
  Object.defineProperty(scroller, 'scrollHeight', { get: () => 2400 + rowHeight() + 500, configurable: true });
  Object.defineProperty(scroller, 'clientHeight', { get: () => 600, configurable: true });
  let scrollTop = 0;
  wrapper.getBoundingClientRect = () => {
    // Reading a rect forces layout, and layout is when a browser clamps the
    // offset into the changed scroll range (the shrinking row pulls the
    // maximum down under a viewport parked at it).
    scrollTop = Math.min(Math.max(scrollTop, 0), maxOffset());
    const height = rowHeight();
    return { width: 800, height, top: rowTop, bottom: rowTop + height } as DOMRect;
  };
  // Backed explicitly: jsdom's own scrollTop support is not relied on, and the
  // setter clamps like a browser would when the written offset exceeds the range.
  Object.defineProperty(scroller, 'scrollTop', {
    get: () => scrollTop,
    set: (value: number) => { scrollTop = Math.min(Math.max(value, 0), maxOffset()); },
    configurable: true,
  });
  return { get: () => scrollTop, set: (value: number) => { scrollTop = value; } };
}

/**
 * Plays the observer the way a browser does for a row just above the band
 * (viewport top - rootMargin): the row's top edge is fixed, as it is in Safari,
 * which has no scroll anchoring to move it, so the row counts as near exactly
 * while its bottom edge reaches the band. Reports every change until the state
 * stops changing; returns how many it took, or `maxReports` if it never settled.
 */
function playBandEdge(
  observer: StubIntersectionObserver,
  wrapper: HTMLElement,
  currentHeight: () => number,
  topBelowBandEdgePx: number,
  maxReports = 20,
): number {
  let reported: boolean | null = null;
  for (let reports = 0; reports < maxReports; reports += 1) {
    const isNear = topBelowBandEdgePx + currentHeight() >= 0;
    if (isNear === reported) return reports;
    reported = isNear;
    fireIntersection(observer, wrapper, isNear, { width: 800, height: currentHeight() });
  }
  return maxReports;
}

afterEach(() => {
  StubIntersectionObserver.instances = [];
  vi.unstubAllGlobals();
});

describe('LazyMessageRow', () => {
  it('starts far rows as an addressable placeholder instead of mounting content', () => {
    vi.stubGlobal('IntersectionObserver', StubIntersectionObserver);

    const { container, queryByTestId } = render(<Harness initiallyNearViewport={false} />);

    expect(queryByTestId('row-content')).toBeNull();
    const wrapper = container.querySelector('[data-message-timestamp="2026-01-01T00:00:00.000Z"]');
    expect(wrapper).not.toBeNull();
    expect((wrapper as HTMLElement).style.height).not.toBe('');
  });

  it('unmounts to a placeholder of the measured height and remounts when near again', () => {
    vi.stubGlobal('IntersectionObserver', StubIntersectionObserver);

    const { queryByTestId } = render(<Harness initiallyNearViewport />);
    expect(queryByTestId('row-content')).not.toBeNull();

    const observer = StubIntersectionObserver.instances[0];
    const wrapper = observer.observed[0] as HTMLElement;
    modelRowLayout(wrapper, 123.5);

    fireIntersection(observer, wrapper, false);
    expect(queryByTestId('row-content')).toBeNull();
    // The exact height, not offsetHeight's rounded 124.
    expect(wrapper.style.height).toBe('123.5px');

    fireIntersection(observer, wrapper, true);
    expect(queryByTestId('row-content')).not.toBeNull();
    expect(wrapper.style.height).toBe('');
  });

  it('keeps a row whose content renders nothing at 0px once it leaves the band', () => {
    vi.stubGlobal('IntersectionObserver', StubIntersectionObserver);

    render(<Harness initiallyNearViewport content={null} />);
    const observer = StubIntersectionObserver.instances[0];
    const wrapper = observer.observed[0] as HTMLElement;
    modelRowLayout(wrapper, 0);

    fireIntersection(observer, wrapper, false, { width: 800, height: 0 });

    // Not the 100px estimate: that would be taller than what it replaces.
    expect(wrapper.style.height).toBe('0px');
  });

  it('settles instead of flickering when an empty row sits just past the band edge', () => {
    vi.stubGlobal('IntersectionObserver', StubIntersectionObserver);

    // A never-measured placeholder (100px estimate) whose top is 50px above the
    // band: its bottom reaches in, so it mounts; its content is 0px, so it leaves.
    render(<Harness initiallyNearViewport={false} content={null} />);
    const observer = StubIntersectionObserver.instances[0];
    const wrapper = observer.observed[0] as HTMLElement;
    const currentHeight = modelRowLayout(wrapper, 0);

    const reports = playBandEdge(observer, wrapper, currentHeight, -50);

    expect(reports).toBeLessThan(20);
    expect(wrapper.style.height).toBe('0px');
  });

  it('settles instead of flickering when a fractional-height row sits just past the band edge', () => {
    vi.stubGlobal('IntersectionObserver', StubIntersectionObserver);

    // 99.6px of content, top 99.8px above the band: the content's bottom is
    // outside it, but a placeholder rounded up to 100px would be inside.
    const { queryByTestId } = render(<Harness initiallyNearViewport />);
    const observer = StubIntersectionObserver.instances[0];
    const wrapper = observer.observed[0] as HTMLElement;
    const currentHeight = modelRowLayout(wrapper, 99.6);

    const reports = playBandEdge(observer, wrapper, currentHeight, -99.8);

    expect(reports).toBeLessThan(20);
    expect(queryByTestId('row-content')).toBeNull();
    expect(wrapper.style.height).toBe('99.6px');
  });

  it('ignores the zero-rect non-intersections a hidden tab reports', () => {
    vi.stubGlobal('IntersectionObserver', StubIntersectionObserver);

    const { queryByTestId } = render(<Harness initiallyNearViewport />);
    const observer = StubIntersectionObserver.instances[0];
    const wrapper = observer.observed[0] as HTMLElement;

    fireIntersection(observer, wrapper, false, { width: 0, height: 0 });

    expect(queryByTestId('row-content')).not.toBeNull();
  });

  it('keeps the last measured height when the row has no box as it leaves', () => {
    vi.stubGlobal('IntersectionObserver', StubIntersectionObserver);

    render(<Harness initiallyNearViewport />);
    const observer = StubIntersectionObserver.instances[0];
    const wrapper = observer.observed[0] as HTMLElement;
    modelRowLayout(wrapper, 123.5);

    fireIntersection(observer, wrapper, false);
    fireIntersection(observer, wrapper, true);
    // The wrapper itself is not laid out (0x0) by the time the exit arrives.
    wrapper.getBoundingClientRect = () => ({ width: 0, height: 0 }) as DOMRect;
    fireIntersection(observer, wrapper, false);

    // A 0x0 box says nothing about the row's height; 0px would collapse it.
    expect(wrapper.style.height).toBe('123.5px');
  });

  it('keeps every row mounted where IntersectionObserver does not exist', () => {
    const { queryByTestId } = render(<Harness initiallyNearViewport={false} />);

    expect(queryByTestId('row-content')).not.toBeNull();
    expect(StubIntersectionObserver.instances).toHaveLength(0);
  });
});

describe('LazyMessageRow scroll restoration', () => {
  it('restores the scroll offset a placeholder-to-content mount displaces above the viewport', () => {
    vi.stubGlobal('IntersectionObserver', StubIntersectionObserver);
    // WebKit-like probe: no scroll anchoring, so the row compensates itself.
    vi.stubGlobal('CSS', { supports: () => false });

    const { container: root, queryByTestId } = render(<Harness initiallyNearViewport={false} />);
    const observer = StubIntersectionObserver.instances[0];
    const wrapper = observer.observed[0] as HTMLElement;
    const scroller = root.firstElementChild as HTMLElement;
    const scrollOffset = modelScrollerAndRow(scroller, wrapper, -450);
    scrollOffset.set(460);

    fireIntersection(observer, wrapper, true);

    // Placeholder 100px → content 400px displaced everything below by 300px.
    expect(queryByTestId('row-content')).not.toBeNull();
    expect(scrollOffset.get()).toBe(760);
  });

  it('leaves the offset alone where the browser anchors scroll changes itself', () => {
    vi.stubGlobal('IntersectionObserver', StubIntersectionObserver);
    vi.stubGlobal('CSS', { supports: (property: string) => property === 'overflow-anchor' });

    const { container: root, queryByTestId } = render(<Harness initiallyNearViewport={false} />);
    const observer = StubIntersectionObserver.instances[0];
    const wrapper = observer.observed[0] as HTMLElement;
    const scroller = root.firstElementChild as HTMLElement;
    const scrollOffset = modelScrollerAndRow(scroller, wrapper, -450);
    scrollOffset.set(460);

    fireIntersection(observer, wrapper, true);

    // Chrome and Firefox adjust the offset during layout; compensating again
    // would double-shift the viewport.
    expect(queryByTestId('row-content')).not.toBeNull();
    expect(scrollOffset.get()).toBe(460);
  });

  it('does not compensate a mount below the viewport', () => {
    vi.stubGlobal('IntersectionObserver', StubIntersectionObserver);
    vi.stubGlobal('CSS', { supports: () => false });

    const { container: root, queryByTestId } = render(<Harness initiallyNearViewport={false} />);
    const observer = StubIntersectionObserver.instances[0];
    const wrapper = observer.observed[0] as HTMLElement;
    const scroller = root.firstElementChild as HTMLElement;
    const scrollOffset = modelScrollerAndRow(scroller, wrapper, 700);

    fireIntersection(observer, wrapper, true);

    // Growth below the visible top is naturally revealed by scrolling.
    expect(queryByTestId('row-content')).not.toBeNull();
    expect(scrollOffset.get()).toBe(0);
  });

  it('does not double-correct a shrinking row at the container bottom edge', () => {
    vi.stubGlobal('IntersectionObserver', StubIntersectionObserver);
    vi.stubGlobal('CSS', { supports: () => false });

    const { container: root, queryByTestId } = render(
      <Harness initiallyNearViewport={false} content={<span data-testid="row-content">nothing</span>} />,
    );
    const observer = StubIntersectionObserver.instances[0];
    const wrapper = observer.observed[0] as HTMLElement;
    const scroller = root.firstElementChild as HTMLElement;
    // The model declares the mounted content 0px tall, the way a hidden
    // thinking row renders nothing.
    const scrollOffset = modelScrollerAndRow(scroller, wrapper, -80, 0);
    scrollOffset.set(2400);

    fireIntersection(observer, wrapper, true);

    // The 100px placeholder shrinks to 0px content while the container sits at
    // its maximum offset: the forced layout clamps scrollTop to the new
    // maximum (2300), which already preserves the view. The correction must
    // land on 2300 too — computing from the live (clamped) offset would
    // subtract the 100px a second time and settle at 2200.
    expect(queryByTestId('row-content')).not.toBeNull();
    expect(scrollOffset.get()).toBe(2300);
  });

  it('combines corrections of rows mounting in one commit instead of overwriting', () => {
    vi.stubGlobal('IntersectionObserver', StubIntersectionObserver);
    vi.stubGlobal('CSS', { supports: () => false });

    const { container: root, queryAllByTestId } = render(<Harness initiallyNearViewport={false} rows={2} />);
    const observer = StubIntersectionObserver.instances[0];
    const [firstRow, secondRow] = observer.observed as HTMLElement[];
    const scroller = root.firstElementChild as HTMLElement;
    scroller.getBoundingClientRect = () => ({ top: 0, bottom: 600, height: 600 }) as DOMRect;
    Object.defineProperty(scroller, 'scrollHeight', { get: () => 2400 + 800 + 500, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { get: () => 600, configurable: true });
    let scrollTop = 0;
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => scrollTop,
      set: (value: number) => { scrollTop = value; },
      configurable: true,
    });
    scrollTop = 460;
    // The older row sits higher above the viewport; both are 100px placeholders
    // rendering 400px of content.
    const modelRow = (wrapper: HTMLElement, rowTop: number): void => {
      const rowHeight = () => (wrapper.style.height === '' ? 400 : parseFloat(wrapper.style.height));
      wrapper.getBoundingClientRect = () => {
        const height = rowHeight();
        return { width: 800, height, top: rowTop, bottom: rowTop + height } as DOMRect;
      };
    };
    modelRow(firstRow, -560);
    modelRow(secondRow, -450);

    // One observer delivery is one commit: both rows mount their content in it.
    const placeholderRect = { width: 800, height: 100 };
    act(() => {
      observer.callback(
        [makeEntry(firstRow, true, placeholderRect), makeEntry(secondRow, true, placeholderRect)],
        observer as unknown as IntersectionObserver,
      );
    });

    expect(queryAllByTestId('row-content')).toHaveLength(2);
    // Each row grows by 300px from the same captured offset 460: the combined
    // displacement lands on 1060. Per-row absolute writes would each land on
    // 760 and the last write would erase the first row's correction.
    expect(scrollTop).toBe(1060);
  });

  it('includes scroll movement made between band entry and the commit', () => {
    vi.stubGlobal('IntersectionObserver', StubIntersectionObserver);
    vi.stubGlobal('CSS', { supports: () => false });

    const { container: root, queryByTestId } = render(<Harness initiallyNearViewport={false} />);
    const observer = StubIntersectionObserver.instances[0];
    const wrapper = observer.observed[0] as HTMLElement;
    const scroller = root.firstElementChild as HTMLElement;
    modelScrollerAndRow(scroller, wrapper, -450);
    // The observer callback captures the offset at band entry (460); by the
    // time React commits the mounted content — a later task — momentum
    // scrolling has moved the viewport up to 400. Every read after the first
    // (the capture) reports the moved viewport.
    let reads = 0;
    let writtenOffset = 0;
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => {
        reads += 1;
        return reads === 1 ? 460 : 400;
      },
      set: (value: number) => { writtenOffset = value; },
      configurable: true,
    });

    fireIntersection(observer, wrapper, true);

    // Target = 400 (the moved viewport) + 300 (growth). Writing the stale
    // captured base alone would land on 760 and jump the viewport back by 60px.
    expect(queryByTestId('row-content')).not.toBeNull();
    expect(writtenOffset).toBe(700);
  });

  it('restores the displacement a layout clamp leaves behind on a partway offset', () => {
    vi.stubGlobal('IntersectionObserver', StubIntersectionObserver);
    vi.stubGlobal('CSS', { supports: () => false });

    const { container: root, queryByTestId } = render(
      <Harness initiallyNearViewport={false} content={<span data-testid="row-content">nothing</span>} />,
    );
    const observer = StubIntersectionObserver.instances[0];
    const wrapper = observer.observed[0] as HTMLElement;
    const scroller = root.firstElementChild as HTMLElement;
    // 50px above the bottom edge, not parked on it. The model declares the
    // mounted content 0px tall, the way a hidden thinking row renders nothing.
    const scrollOffset = modelScrollerAndRow(scroller, wrapper, -80, 0);
    scrollOffset.set(2350);

    fireIntersection(observer, wrapper, true);

    // The 100px shrink pulls the maximum 2400 → 2300 and layout clamps the
    // parked offset onto it, but preserving the visible content needs the full
    // displacement: 2350 − 100 = 2250. Skipping the clamped row entirely would
    // leave 2300; correcting from the clamped live offset would land on 2200.
    expect(queryByTestId('row-content')).not.toBeNull();
    expect(scrollOffset.get()).toBe(2250);
  });

  it('carries viewport drift into the commit so later rows keep it', () => {
    vi.stubGlobal('IntersectionObserver', StubIntersectionObserver);
    vi.stubGlobal('CSS', { supports: () => false });

    const { container: root, queryAllByTestId } = render(<Harness initiallyNearViewport={false} rows={2} />);
    const observer = StubIntersectionObserver.instances[0];
    const [firstRow, secondRow] = observer.observed as HTMLElement[];
    const scroller = root.firstElementChild as HTMLElement;
    scroller.getBoundingClientRect = () => ({ top: 0, bottom: 600, height: 600 }) as DOMRect;
    Object.defineProperty(scroller, 'scrollHeight', { get: () => 2400 + 800 + 500, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { get: () => 600, configurable: true });
    // Both captures read the offset at band entry (460); by the time the
    // commit runs, momentum has moved the viewport to 400. After a row writes
    // its correction, reads report that written offset — the state a real
    // container would have.
    const capturedReads = [460, 460];
    let writtenOffset = 0;
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => (capturedReads.length > 0 ? (capturedReads.shift() as number) : (writtenOffset || 400)),
      set: (value: number) => { writtenOffset = value; },
      configurable: true,
    });
    const modelRow = (wrapper: HTMLElement, rowTop: number): void => {
      const rowHeight = () => (wrapper.style.height === '' ? 400 : parseFloat(wrapper.style.height));
      wrapper.getBoundingClientRect = () => {
        const height = rowHeight();
        return { width: 800, height, top: rowTop, bottom: rowTop + height } as DOMRect;
      };
    };
    modelRow(firstRow, -560);
    modelRow(secondRow, -450);

    const placeholderRect = { width: 800, height: 100 };
    act(() => {
      observer.callback(
        [makeEntry(firstRow, true, placeholderRect), makeEntry(secondRow, true, placeholderRect)],
        observer as unknown as IntersectionObserver,
      );
    });

    expect(queryAllByTestId('row-content')).toHaveLength(2);
    // Combined displacement 600 from the moved viewport 400 = 1000. Measuring
    // the second row against the first row's write would recompute from the
    // shared base and land on 1060, 60px past where the user scrolled to.
    expect(writtenOffset).toBe(1000);
  });

  it('corrects a shrinking row that layout clamping moved below the viewport top', () => {
    vi.stubGlobal('IntersectionObserver', StubIntersectionObserver);
    vi.stubGlobal('CSS', { supports: () => false });

    const { container: root, queryByTestId } = render(
      <Harness initiallyNearViewport={false} content={<span data-testid="row-content">nothing</span>} />,
    );
    const observer = StubIntersectionObserver.instances[0];
    const wrapper = observer.observed[0] as HTMLElement;
    const scroller = root.firstElementChild as HTMLElement;
    scroller.getBoundingClientRect = () => ({ top: 0, bottom: 600, height: 600 }) as DOMRect;
    // The 100px placeholder is on screen while the inline height is present;
    // once mounted, the row renders 0px.
    const rowHeight = () => (wrapper.style.height === '' ? 0 : 100);
    const maxOffset = () => 2400 + rowHeight() + 500 - 600;
    Object.defineProperty(scroller, 'scrollHeight', { get: () => 2400 + rowHeight() + 500, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { get: () => 600, configurable: true });
    let scrollTop = 2350;
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => scrollTop,
      set: (value: number) => { scrollTop = Math.min(Math.max(value, 0), maxOffset()); },
      configurable: true,
    });
    // The row sits at document offset 2320, anchored to document space like a
    // real layout: -30px on screen before the swap, +20px once the shrink
    // pulls the maximum to 2300 and layout clamps the parked 2350 onto it.
    wrapper.getBoundingClientRect = () => {
      scrollTop = Math.min(Math.max(scrollTop, 0), maxOffset());
      const top = 2320 - scrollTop;
      return { width: 800, height: rowHeight(), top, bottom: top + rowHeight() } as DOMRect;
    };

    fireIntersection(observer, wrapper, true);

    // Content below the row was 70px from the viewport top and must stay
    // there: 2350 − 100 = 2250. Judging eligibility from the post-clamp
    // (+20px) position would skip the correction and leave 2300.
    expect(queryByTestId('row-content')).not.toBeNull();
    expect(scrollTop).toBe(2250);
  });

  it('skips a row the user has already scrolled into view', () => {
    vi.stubGlobal('IntersectionObserver', StubIntersectionObserver);
    vi.stubGlobal('CSS', { supports: () => false });

    const { container: root, queryByTestId } = render(<Harness initiallyNearViewport={false} />);
    const observer = StubIntersectionObserver.instances[0];
    const wrapper = observer.observed[0] as HTMLElement;
    const scroller = root.firstElementChild as HTMLElement;
    scroller.getBoundingClientRect = () => ({ top: 0, bottom: 600, height: 600 }) as DOMRect;
    const maxOffset = () => 2400 + 400 + 500 - 600;
    Object.defineProperty(scroller, 'scrollHeight', { get: () => 2400 + 400 + 500, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { get: () => 600, configurable: true });
    // The row sits at document offset 440: -20px on screen at the captured
    // scrollTop 460, +40px once momentum has moved the viewport to 400. The
    // second read of the offset is the commit reading the moved viewport.
    let liveScroll = 460;
    let reads = 0;
    let writtenOffset = 0;
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => {
        reads += 1;
        if (reads === 2) liveScroll = 400;
        return liveScroll;
      },
      set: (value: number) => { liveScroll = value; writtenOffset = value; },
      configurable: true,
    });
    wrapper.getBoundingClientRect = () => {
      const height = wrapper.style.height === '' ? 400 : 100;
      const top = 440 - liveScroll;
      return { width: 800, height, top, bottom: top + height } as DOMRect;
    };

    fireIntersection(observer, wrapper, true);

    // The row rendered in view (+40px): its growth is visible content, not an
    // above-the-top displacement, so no correction runs and the viewport
    // keeps the 400 the user scrolled to.
    expect(queryByTestId('row-content')).not.toBeNull();
    expect(writtenOffset).toBe(0);
  });
});
