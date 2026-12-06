import { useRef } from 'react';
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useUnreadResponseNavigation } from '@/modules/chat/hooks/useUnreadResponseNavigation';
import LazyMessageRow from '@/modules/chat/transcript/LazyMessageRow';
import type { ChatMessage } from '@/shared/types';
import { getSessionReadPosition, markResponsesRead } from '@/shared/utils';

const rows: ChatMessage[] = [
  { type: 'assistant', content: 'Already read', timestamp: 1, responseKind: 'answer' },
  { type: 'assistant', content: 'Checking', timestamp: 2 },
  { type: 'assistant', content: 'Which file?', timestamp: 3, responseKind: 'question' },
  { type: 'assistant', content: 'The result', timestamp: 4, responseKind: 'answer' },
];

const loadOlder = vi.fn(async () => true);
const onLanding = vi.fn();

function Transcript({ messages = rows, more = false, search = false, scrolledUp = false }: {
  messages?: ChatMessage[]; more?: boolean; search?: boolean; scrolledUp?: boolean;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const { unreadIndex, cancelUnreadLanding } = useUnreadResponseNavigation({
    sessionId: 's', messages, containerRef, ready: true, hasMore: more,
    canLoadOlder: true, searchNavigation: search, scrolledUp, loadOlder, widenWindow: () => {}, onLanding,
  });
  return <div data-testid="pane" ref={containerRef}><button onClick={cancelUnreadLanding}>Reveal task</button>{messages.map((row, index) => (
    <LazyMessageRow key={String(row.timestamp)} lazyRows={null} initiallyNearViewport timestamp={row.timestamp}
      responseIndex={row.responseKind ? index : undefined} dividerLabel={unreadIndex === index ? 'New messages' : undefined}>
      {row.content}
    </LazyMessageRow>
  ))}</div>;
}

let visibleEnd: string | null;
beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  visibleEnd = null;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const isPane = this.dataset.testid === 'pane';
    const isVisibleEnd = this.dataset.responseEnd === visibleEnd;
    const top = isPane ? 0 : isVisibleEnd ? 120 : 600;
    const height = isPane ? 300 : 1;
    return { top, bottom: top + height, height, width: 500, x: 0, y: top, left: 0, right: 500,
      toJSON: () => undefined } as DOMRect;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('loads through the cursor and lands at the first unread question, then resumes after the last visible response', () => {
  markResponsesRead('s', rows, 0);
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

it('opens existing history at the tail and pins a later live reply when the reader scrolls up', () => {
  const view = render(<Transcript messages={rows.slice(0, 1)} />);
  expect(getSessionReadPosition('s')?.throughTime).toBe(1);
  view.rerender(<Transcript messages={rows.slice(0, 2)} scrolledUp />);
  expect(view.queryByRole('separator')).toBeNull();
  view.rerender(<Transcript scrolledUp />);
  expect(view.getByRole('separator').parentElement?.textContent).toContain('Which file?');
  expect(onLanding).not.toHaveBeenCalled();
  expect(getSessionReadPosition('s')?.throughTime).toBe(1);
});

it('lets explicit search navigation own the viewport and does not acknowledge a hidden reply', () => {
  markResponsesRead('s', rows, 0);
  vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  visibleEnd = '3';
  const view = render(<Transcript search />);
  act(() => { vi.advanceTimersByTime(32); });
  expect(onLanding).not.toHaveBeenCalled();
  expect(getSessionReadPosition('s')?.throughTime).toBe(1);
  expect(view.queryByRole('separator')).toBeNull();
});

it('keeps an explicit row jump when the earlier unread page finishes loading', () => {
  markResponsesRead('s', rows, 0);
  const view = render(<Transcript messages={rows.slice(3)} more />);
  expect(loadOlder).toHaveBeenCalledOnce();
  act(() => { view.getByRole('button', { name: 'Reveal task' }).click(); });
  view.rerender(<Transcript />);
  expect(onLanding).not.toHaveBeenCalled();
  expect(view.queryByRole('separator')).toBeNull();
});
