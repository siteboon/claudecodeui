import { useLayoutEffect, useRef, useState } from 'react';
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useUnreadResponseNavigation } from '@/modules/chat/hooks/useUnreadResponseNavigation';
import LazyMessageRow from '@/modules/chat/transcript/LazyMessageRow';
import type { ChatMessage } from '@/shared/types';
import { findFirstUnreadResponse, getSessionReadPosition, markResponsesRead, startSessionReadTracking } from '@/shared/utils';

const rows: ChatMessage[] = [
  { type: 'assistant', content: 'Already read', timestamp: 1, responseKind: 'answer' },
  { type: 'assistant', content: 'Checking', timestamp: 2 },
  { type: 'assistant', content: 'Which file?', timestamp: 3, responseKind: 'question' },
  { type: 'assistant', content: 'The result', timestamp: 4, responseKind: 'answer' },
];

const loadOlder = vi.fn(async () => true);
const onLanding = vi.fn();

function recordReadFromHistoryStart(messages: ChatMessage[], index: number) {
  markResponsesRead('s', messages, index, undefined, { hasMore: false, isCurrent: () => true });
}

function Transcript({ messages = rows, more = false, search = false, scrolledUp = false, ready = true,
  initialWindow = Number.MAX_SAFE_INTEGER, lazy = false, historyOffset = 0, afterLayout }: {
  messages?: ChatMessage[]; more?: boolean; search?: boolean; scrolledUp?: boolean; ready?: boolean; historyOffset?: number; initialWindow?: number; lazy?: boolean; afterLayout?: () => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [visibleMessageCount, widenWindow] = useState(initialWindow);
  const start = Math.max(messages.length - visibleMessageCount, 0);
  const { unreadIndex, cancelUnreadLanding, retryUnreadPage } = useUnreadResponseNavigation({
    sessionId: 's', messages, containerRef, ready, hasMore: more, historyOffset,
    canLoadOlder: true, searchNavigation: search, scrolledUp, loadOlder, visibleMessageCount, widenWindow, onLanding,
  });
  useLayoutEffect(() => { afterLayout?.(); }, [afterLayout]);
  return <div data-testid="pane" ref={containerRef}><button onClick={cancelUnreadLanding}>Reveal task</button>
    {retryUnreadPage && <button onClick={retryUnreadPage}>Retry history</button>}{messages.slice(start).map((row, index) => (
    <LazyMessageRow key={String(row.timestamp)} lazyRows={lazy ? { observe: () => () => {} } : null} initiallyNearViewport={!lazy} timestamp={row.timestamp}
      responseIndex={row.responseKind ? start + index : undefined}
      dividerLabel={unreadIndex === start + index ? 'New messages' : undefined}>
      {row.content}
    </LazyMessageRow>
  ))}</div>;
}

let visibleEnd: string | null;
let viewportHeight: number;
beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  visibleEnd = null;
  viewportHeight = 300;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const isPane = this.dataset.testid === 'pane';
    const isVisibleEnd = this.dataset.responseEnd === visibleEnd;
    const top = isPane ? 0 : isVisibleEnd ? 120 : 600;
    const height = isPane ? viewportHeight : 1;
    return { top, bottom: top + height, height, width: 500, x: 0, y: top, left: 0, right: 500,
      toJSON: () => undefined } as DOMRect;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('loads through the cursor and lands at the first unread question, then resumes after the last visible response', () => {
  recordReadFromHistoryStart(rows, 0);
  const view = render(<Transcript messages={rows.slice(3)} more />);
  expect(loadOlder).toHaveBeenCalledOnce();
  expect(view.queryByRole('separator')).toBeNull();
  view.rerender(<Transcript />);
  const divider = view.getByRole('separator', { name: 'New messages' });
  expect(divider.parentElement?.textContent).toContain('Which file?');
  expect(onLanding).toHaveBeenCalledOnce();
  expect(getSessionReadPosition('s')?.throughTime).toBe(1);
  visibleEnd = '2';
  act(() => { vi.advanceTimersByTime(32); });
  expect(getSessionReadPosition('s')?.throughTime).toBe(3);
  expect(divider.parentElement?.textContent).toContain('Which file?');
  view.unmount();
  const secondVisit = render(<Transcript />);
  expect(secondVisit.getByRole('separator').parentElement?.textContent).toContain('The result');
});

it('requests one complete transcript for an unattended session without a receipt', () => {
  startSessionReadTracking('s', 0);
  const view = render(<Transcript messages={rows.slice(3)} more />);
  expect(loadOlder).toHaveBeenCalledExactlyOnceWith(view.getByTestId('pane'), false, true);
  expect(view.queryByRole('separator')).toBeNull();
  view.rerender(<Transcript />);
  expect(view.getByRole('separator').parentElement?.textContent).toContain('Already read');
});

it('opens existing history at the tail and pins a later live reply when the reader scrolls up', () => {
  vi.setSystemTime(2);
  const view = render(<Transcript messages={rows.slice(0, 1)} />);
  expect(getSessionReadPosition('s')?.throughTime).toBe(1);
  view.rerender(<Transcript messages={rows.slice(0, 2)} scrolledUp />);
  expect(view.queryByRole('separator')).toBeNull();
  view.rerender(<Transcript scrolledUp />);
  expect(view.getByRole('separator').parentElement?.textContent).toContain('Which file?');
  expect(onLanding).not.toHaveBeenCalled();
  expect(getSessionReadPosition('s')?.throughTime).toBe(1);
});

it('checks older history before acknowledging a visible response on an ordinary first visit', async () => {
  vi.setSystemTime(2);
  const view = render(<Transcript messages={rows.slice(0, 1)} more />);
  expect(loadOlder).not.toHaveBeenCalled();
  visibleEnd = '2';
  view.rerender(<Transcript more />);
  await act(async () => { await vi.advanceTimersByTimeAsync(32); });
  expect(loadOlder).toHaveBeenCalledExactlyOnceWith(view.getByTestId('pane'), true, true);
  expect(getSessionReadPosition('s')?.throughTime).toBe(1);
  view.rerender(<Transcript />);
  await act(async () => { await vi.advanceTimersByTimeAsync(32); });
  expect(getSessionReadPosition('s')?.throughTime).toBe(3);
});

it('lets explicit search navigation own the viewport and does not acknowledge a hidden reply', () => {
  recordReadFromHistoryStart(rows, 0);
  vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  visibleEnd = '3';
  const view = render(<Transcript search />);
  act(() => { vi.advanceTimersByTime(32); });
  expect(onLanding).not.toHaveBeenCalled();
  expect(getSessionReadPosition('s')?.throughTime).toBe(1);
  expect(view.queryByRole('separator')).toBeNull();
});

it('keeps an explicit row jump when the earlier unread page finishes loading', () => {
  recordReadFromHistoryStart(rows, 0);
  const view = render(<Transcript messages={rows.slice(3)} more />);
  expect(loadOlder).toHaveBeenCalledOnce();
  act(() => { view.getByRole('button', { name: 'Reveal task' }).click(); });
  view.rerender(<Transcript />);
  expect(onLanding).not.toHaveBeenCalled();
  expect(view.queryByRole('separator')).toBeNull();
});

it('offers a single retry after a failed automatic page and still lands on the unread response', async () => {
  recordReadFromHistoryStart(rows, 0);
  loadOlder.mockResolvedValueOnce(false);
  const view = render(<Transcript messages={rows.slice(3)} more />);
  await act(async () => {});
  expect(loadOlder).toHaveBeenCalledOnce();
  await act(async () => { view.getByRole('button', { name: 'Retry history' }).click(); });
  expect(loadOlder).toHaveBeenCalledTimes(2);
  view.rerender(<Transcript />);
  expect(view.queryByRole('button', { name: 'Retry history' })).toBeNull();
  expect(view.getByRole('separator').parentElement?.textContent).toContain('Which file?');
});

it('resumes viewport receipts after search without leaving the search destination', () => {
  recordReadFromHistoryStart(rows, 0);
  visibleEnd = '2';
  const view = render(<Transcript search />);
  act(() => { vi.advanceTimersByTime(32); });
  expect(getSessionReadPosition('s')?.throughTime).toBe(1);
  act(() => { view.getByRole('button', { name: 'Reveal task' }).click(); });
  view.rerender(<Transcript />);
  act(() => { vi.advanceTimersByTime(32); });
  expect(getSessionReadPosition('s')?.throughTime).toBe(3);
  expect(onLanding).not.toHaveBeenCalled();
  expect(view.queryByRole('separator')).toBeNull();
});

it('lets an explicit reveal cancel failed unread landing without skipping unloaded responses', async () => {
  recordReadFromHistoryStart(rows, 0);
  loadOlder.mockResolvedValueOnce(false);
  const view = render(<Transcript messages={rows.slice(3)} more />);
  await act(async () => {});
  expect(view.getByRole('button', { name: 'Retry history' })).toBeTruthy();
  visibleEnd = '0';
  act(() => { view.getByRole('button', { name: 'Reveal task' }).click(); });
  act(() => { vi.advanceTimersByTime(32); });
  expect(getSessionReadPosition('s')?.throughTime).toBe(1);
  expect(view.queryByRole('button', { name: 'Retry history' })).toBeNull();
  expect(onLanding).not.toHaveBeenCalled();
});

it('leaves a response received during the first load unread while the browser is unfocused', () => {
  vi.setSystemTime(2);
  vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  const view = render(<Transcript messages={rows.slice(0, 1)} ready={false} />);
  vi.setSystemTime(5);
  view.rerender(<Transcript />);
  act(() => { vi.advanceTimersByTime(32); });
  expect(getSessionReadPosition('s')).toEqual({ throughTime: 1 });
  view.unmount();

  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  const next = render(<Transcript />);
  expect(next.getByRole('separator').parentElement?.textContent).toContain('Which file?');
});

it('lands after expanding a 100-row window without changing the messages or callbacks', () => {
  const messages: ChatMessage[] = Array.from({ length: 150 }, (_, i) => ({
    type: 'assistant',
    content: `Message ${i}`,
    timestamp: i + 1,
    responseKind: 'answer',
  }));
  recordReadFromHistoryStart(messages, 19);
  const view = render(<Transcript messages={messages} initialWindow={100} lazy />);
  const divider = view.getByRole('separator');
  expect(divider.parentElement?.dataset.responseIndex).toBe('20');
  expect(view.queryByText('Message 20')).toBeNull();
  expect(onLanding).toHaveBeenCalledOnce();
});

it('fetches the ordinary receipt anchor before advancing from the latest page', () => {
  const first: ChatMessage = { ...rows[0], timestamp: 100_000, responseId: 'before-tail' };
  const prompt: ChatMessage = { type: 'user', content: 'Check the file again', timestamp: 160_000 };
  const last: ChatMessage = { ...rows[3], timestamp: 161_000, responseId: 'after-tail' };
  markResponsesRead('s', [first], 0);
  const view = render(<Transcript messages={[prompt, last]} more />);
  expect(loadOlder).toHaveBeenCalledOnce();
  view.rerender(<Transcript messages={[first, prompt, last]} />);
  visibleEnd = '2';
  act(() => { vi.advanceTimersByTime(32); });
  expect(getSessionReadPosition('s')?.responseId).toBe('after-tail');
});

it('retries a settled viewport history request without acknowledging across the unloaded boundary', async () => {
  vi.setSystemTime(2);
  const view = render(<Transcript messages={rows.slice(0, 1)} more />);
  loadOlder.mockResolvedValueOnce(false);
  visibleEnd = '2';
  view.rerender(<Transcript more />);
  await act(async () => { await vi.advanceTimersByTimeAsync(32); });
  expect(getSessionReadPosition('s')?.throughTime).toBe(1);
  await act(async () => { view.getByRole('button', { name: 'Retry history' }).click(); });
  expect(loadOlder).toHaveBeenCalledTimes(2);
  view.rerender(<Transcript />);
  await act(async () => { await vi.advanceTimersByTimeAsync(32); });
  expect(getSessionReadPosition('s')?.throughTime).toBe(3);
});

it('checks older history when an active visit acquires an anonymous receipt from another tab', async () => {
  const transcript: ChatMessage[] = [
    { type: 'user', content: 'Identify the first file', timestamp: 1 },
    { ...rows[0], timestamp: 2 },
    { ...rows[3], timestamp: 3 },
  ];
  const view = render(<Transcript messages={transcript.slice(0, 2)} more />);
  markResponsesRead('other-tab', transcript, 1);
  localStorage.setItem('cloudcli:session-read:v1:s', JSON.stringify(getSessionReadPosition('other-tab')));
  visibleEnd = '2';
  view.rerender(<Transcript messages={transcript} more />);
  await act(async () => { await vi.advanceTimersByTimeAsync(32); });
  expect(loadOlder).toHaveBeenCalledExactlyOnceWith(view.getByTestId('pane'), true, true);
  view.rerender(<Transcript messages={transcript} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(32); });
  expect(getSessionReadPosition('s')?.throughTime).toBe(3);
});

it('leaves a response unread if its endpoint only touches the viewport from above', () => {
  recordReadFromHistoryStart(rows, 0);
  const view = render(<Transcript />);
  const endpoint = view.getByTestId('pane').querySelector<HTMLElement>('[data-response-end="2"]')!;
  endpoint.getBoundingClientRect = () => new DOMRect(0, -1, 500, 1);
  act(() => { vi.advanceTimersByTime(32); });
  expect(getSessionReadPosition('s')?.throughTime).toBe(1);

  endpoint.getBoundingClientRect = () => new DOMRect(0, viewportHeight - 1, 500, 1);
  act(() => { view.getByTestId('pane').dispatchEvent(new Event('scroll')); vi.advanceTimersByTime(32); });
  expect(getSessionReadPosition('s')?.throughTime).toBe(3);
});

it('acknowledges an endpoint exposed by a transcript viewport resize', () => {
  let onResize: () => void = () => {};
  const observe = vi.fn();
  const disconnect = vi.fn();
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { onResize = callback; }
    observe = observe;
    disconnect = disconnect;
  });
  try {
    recordReadFromHistoryStart(rows, 0);
    visibleEnd = '2';
    viewportHeight = 100;
    const view = render(<Transcript />);
    act(() => { vi.advanceTimersByTime(32); });
    expect(getSessionReadPosition('s')?.throughTime).toBe(1);
    expect(observe).toHaveBeenCalledWith(view.getByTestId('pane'));
    viewportHeight = 200;
    act(() => { onResize(); vi.advanceTimersByTime(32); });
    expect(getSessionReadPosition('s')?.throughTime).toBe(3);
    view.unmount();
    expect(disconnect).toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('does not apply a queued receipt to old messages after the DOM indices change', () => {
  const frame = vi.spyOn(window, 'requestAnimationFrame');
  const messages = [{ ...rows[0], responseId: 'read' }, ...rows.slice(1)];
  markResponsesRead('s', messages, 0);
  const view = render(<Transcript messages={messages} />);
  const oldFrame = frame.mock.calls.at(-1)?.[0];
  expect(oldFrame).toBeDefined();
  const earlier: ChatMessage = { type: 'user', content: 'An earlier prompt', timestamp: 0 };
  visibleEnd = '3'; // The same question now has index 3, which meant the answer in the old array.
  view.rerender(<Transcript messages={[earlier, ...messages]} afterLayout={() => { oldFrame?.(0); }} />);
  expect(getSessionReadPosition('s')?.throughTime).toBe(1);
  act(() => { vi.advanceTimersByTime(32); });
  expect(getSessionReadPosition('s')?.throughTime).toBe(3);
});

it('keeps earlier unread replies unread when search jumps below them', () => {
  recordReadFromHistoryStart(rows, 0);
  visibleEnd = '3';
  const view = render(<Transcript search />);
  act(() => { view.getByRole('button', { name: 'Reveal task' }).click(); });
  view.rerender(<Transcript />);
  act(() => { vi.advanceTimersByTime(32); });
  expect(getSessionReadPosition('s')?.throughTime).toBe(1);
  visibleEnd = '2';
  act(() => {
    view.getByTestId('pane').dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(32);
  });
  expect(getSessionReadPosition('s')?.throughTime).toBe(3);
});

it('advances after search through newly visible responses on several separate scrolls', () => {
  const messages = rows.map((row, index) => ({ ...row, responseId: `search-scroll-${index}` }));
  recordReadFromHistoryStart(messages, 0);
  visibleEnd = '3';
  const view = render(<Transcript messages={messages} search />);
  act(() => { view.getByRole('button', { name: 'Reveal task' }).click(); });
  view.rerender(<Transcript messages={messages} />);
  act(() => { vi.advanceTimersByTime(32); });
  expect(getSessionReadPosition('s')?.responseId).toBe('search-scroll-0');

  for (const index of [2, 3]) {
    visibleEnd = String(index);
    act(() => {
      view.getByTestId('pane').dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(32);
    });
    expect(getSessionReadPosition('s')?.responseId).toBe(`search-scroll-${index}`);
  }
});

it('keeps offscreen replies unread on the first visit from search', () => {
  visibleEnd = '3';
  const view = render(<Transcript search />);
  act(() => { view.getByRole('button', { name: 'Reveal task' }).click(); });
  view.rerender(<Transcript />);
  act(() => { vi.advanceTimersByTime(32); });
  expect(findFirstUnreadResponse(rows, getSessionReadPosition('s')!)).toBe(0);
  view.unmount();
  const nextVisit = render(<Transcript />);
  expect(nextVisit.getByRole('separator').parentElement?.textContent).toContain('Already read');
});

it('keeps earlier unread replies when a reveal lands below them on the loaded page', () => {
  recordReadFromHistoryStart(rows, 0);
  const view = render(<Transcript />);
  visibleEnd = '3';
  act(() => {
    view.getByRole('button', { name: 'Reveal task' }).click();
    vi.advanceTimersByTime(32);
  });
  expect(getSessionReadPosition('s')?.throughTime).toBe(1);
});

it('returns to the first unread response after a search misses', () => {
  recordReadFromHistoryStart(rows, 0);
  const view = render(<Transcript search />);
  expect(view.queryByRole('separator')).toBeNull();
  view.rerender(<Transcript />);
  expect(view.getByRole('separator').parentElement?.textContent).toContain('Which file?');
  expect(onLanding).toHaveBeenCalledOnce();
});

it('tries the next page when manual pagination advances after an automatic failure', async () => {
  const messages = rows.map((row, i) => ({ ...row, responseId: `paged-${i}` }));
  recordReadFromHistoryStart(messages, 0);
  loadOlder.mockResolvedValueOnce(false);
  const view = render(<Transcript messages={messages.slice(3)} more historyOffset={1} />);
  await act(async () => {});
  expect(view.getByRole('button', { name: 'Retry history' })).toBeTruthy();
  view.rerender(<Transcript messages={messages.slice(2)} more historyOffset={2} />);
  await act(async () => {});
  expect(loadOlder).toHaveBeenCalledTimes(2);
  expect(view.queryByRole('button', { name: 'Retry history' })).toBeNull();
});

it('loads the pinned boundary of an offscreen arrival without moving or reading it', async () => {
  const initial = [{ ...rows[0], timestamp: Date.now() - 100 }];
  const next = [...initial, { ...rows[3], timestamp: Date.now() + 100 }];
  const view = render(<Transcript messages={initial} more scrolledUp />);
  const originalReceipt = getSessionReadPosition('s');
  const pane = view.getByTestId('pane');
  pane.scrollTop = 45;
  view.rerender(<Transcript messages={next} more scrolledUp />);
  await act(async () => {});
  expect(loadOlder).toHaveBeenCalledExactlyOnceWith(pane, true, true);
  view.rerender(<Transcript messages={next} scrolledUp />);
  expect(view.getByRole('separator').parentElement?.textContent).toContain('The result');
  expect(pane.scrollTop).toBe(45);
  expect(onLanding).not.toHaveBeenCalled();
  expect(getSessionReadPosition('s')).toEqual(originalReceipt);
});

it('skips a viewport retry when cross-tab progress gives the loaded page a stable anchor', async () => {
  const messages = rows.map((row, i) => ({ ...row, responseId: `retry-${i}` }));
  vi.setSystemTime(2);
  const view = render(<Transcript messages={messages.slice(0, 1)} more />);
  loadOlder.mockResolvedValueOnce(false);
  visibleEnd = '2';
  view.rerender(<Transcript messages={messages} more />);
  await act(async () => { await vi.advanceTimersByTimeAsync(32); });
  const retry = view.getByRole('button', { name: 'Retry history' });
  markResponsesRead('other-tab', messages, 0);
  localStorage.setItem('cloudcli:session-read:v1:s', JSON.stringify(getSessionReadPosition('other-tab')));
  expect(getSessionReadPosition('s')?.responseId).toBe('retry-0');
  await act(async () => { retry.click(); });
  expect(loadOlder).toHaveBeenCalledOnce();
  expect(view.queryByRole('button', { name: 'Retry history' })).toBeNull();
});
