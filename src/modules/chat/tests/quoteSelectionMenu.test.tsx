import assert from 'node:assert/strict';

import { createRef } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import QuoteSelectionMenu from '@/modules/chat/transcript/QuoteSelectionMenu';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

/**
 * Text selected in a reply can be quoted two ways: from a toolbar that appears
 * beside the highlight, and from a menu a right-click on it opens.
 *
 * The menu takes the place of the browser's own context menu, so the cases
 * that matter most for it are the ones where it must NOT open: the browser's
 * menu is what the user expects everywhere except on text they selected in a
 * reply. The toolbar replaces nothing, but it has to appear for a selection
 * made by any means and leave with it.
 */

const onQuoteInReply = vi.fn<(selectedText: string) => void>();
const onQuoteInNewSession = vi.fn<(selectedText: string) => void>();

// jsdom lays nothing out, so a range has no rectangles of its own. Every
// range is given one box, and a test chooses whether its click lands in it.
const SELECTION_RECT = { left: 100, right: 300, top: 50, bottom: 70, width: 200, height: 20 } as DOMRect;
// The transcript, likewise: tall enough to have the selection inside it.
const TRANSCRIPT_RECT = { left: 0, right: 800, top: 0, bottom: 600, width: 800, height: 600 } as DOMRect;
const ON_SELECTION = { clientX: 150, clientY: 60 };
const BESIDE_SELECTION = { clientX: 500, clientY: 400 };

function renderTranscript(withNewSession = true) {
  const containerRef = createRef<HTMLDivElement>();
  render(
    <div ref={containerRef} data-testid="transcript">
      <div className="chat-message assistant"><p data-testid="reply">The cable is too short for the desk.</p></div>
      <div className="chat-message user"><p data-testid="own-turn">Which one should I buy?</p></div>
      <QuoteSelectionMenu
        containerRef={containerRef}
        onQuoteInReply={onQuoteInReply}
        onQuoteInNewSession={withNewSession ? onQuoteInNewSession : undefined}
      />
    </div>,
  );
  (containerRef.current as HTMLDivElement).getBoundingClientRect = () => TRANSCRIPT_RECT;
}

/**
 * A pointer event of the given kind. jsdom has no PointerEvent, so
 * `fireEvent.pointerDown` would deliver one with no `pointerType` at all.
 */
const firePointer = (type: 'pointerdown' | 'pointerup' | 'pointercancel', target: Element, pointerType: 'mouse' | 'touch') => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'pointerType', { value: pointerType });
  return fireEvent(target, event);
};

/**
 * Whether the toolbar or the menu is on screen, as a boolean. Elements are
 * never handed to `assert` directly: when such an assertion fails, printing
 * the element walks the whole jsdom document and can exhaust memory.
 */
const isShown = (role: 'toolbar' | 'menu'): boolean => screen.queryByRole(role) !== null;

const select = (testId: string) => {
  window.getSelection()?.selectAllChildren(screen.getByTestId(testId));
};

/** A right-click as the browser delivers it: the press, then the menu event. Returns whether the browser's menu was left to open. */
const rightClick = (target: HTMLElement, point = ON_SELECTION, init: MouseEventInit = {}) => {
  fireEvent.mouseDown(target, { button: 2, ...point, ...init });
  return fireEvent.contextMenu(target, { button: 2, ...point, ...init });
};

/** A selection dragged out with the mouse: it exists by the time the button is released. */
const selectWithMouse = (testId: string) => {
  const target = screen.getByTestId(testId);
  firePointer('pointerdown', target, 'mouse');
  select(testId);
  firePointer('pointerup', target, 'mouse');
  act(() => {
    vi.runOnlyPendingTimers();
  });
};

/** A selection made by a long press: no release marks its end, it just stops changing. */
const selectByTouch = (testId: string) => {
  firePointer('pointerdown', screen.getByTestId(testId), 'touch');
  firePointer('pointercancel', screen.getByTestId(testId), 'touch');
  select(testId);
  fireEvent(document, new Event('selectionchange'));
  act(() => {
    vi.advanceTimersByTime(300);
  });
};

const toolbarButtons = () => within(screen.getByRole('toolbar')).getAllByRole('button').map((button) => button.textContent);

beforeEach(() => {
  vi.useFakeTimers();
  onQuoteInReply.mockClear();
  onQuoteInNewSession.mockClear();
  Range.prototype.getClientRects = () => [SELECTION_RECT] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => SELECTION_RECT;
});

afterEach(() => {
  cleanup();
  window.getSelection()?.removeAllRanges();
  vi.useRealTimers();
});

test('selecting text in a reply with the mouse shows the quote toolbar on release', () => {
  renderTranscript();
  const reply = screen.getByTestId('reply');

  firePointer('pointerdown', reply, 'mouse');
  select('reply');
  fireEvent(document, new Event('selectionchange'));
  act(() => {
    vi.advanceTimersByTime(1000);
  });
  assert.equal(isShown('toolbar'), false, 'not while the selection is still being dragged out');

  firePointer('pointerup', reply, 'mouse');
  act(() => {
    vi.runOnlyPendingTimers();
  });
  assert.deepEqual(toolbarButtons(), ['quote.reply', 'quote.replyInNewSession']);
});

test('the toolbar quotes the selected text in reply', () => {
  renderTranscript();
  selectWithMouse('reply');

  fireEvent.click(screen.getByText('quote.reply'));

  assert.deepEqual(onQuoteInReply.mock.calls, [['The cable is too short for the desk.']]);
  assert.equal(isShown('toolbar'), false);
  assert.equal(window.getSelection()?.isCollapsed, true);
});

test('the toolbar quotes the selected text in a new session', () => {
  renderTranscript();
  selectWithMouse('reply');

  fireEvent.click(screen.getByText('quote.replyInNewSession'));

  assert.deepEqual(onQuoteInNewSession.mock.calls, [['The cable is too short for the desk.']]);
});

test('the toolbar leaves when the selection is cleared', () => {
  renderTranscript();
  selectWithMouse('reply');
  assert.equal(isShown('toolbar'), true);

  act(() => {
    window.getSelection()?.removeAllRanges();
    fireEvent(document, new Event('selectionchange'));
  });

  assert.equal(isShown('toolbar'), false);
});

test('a toolbar dismissed with Escape stays away until something else is selected', () => {
  renderTranscript();
  selectWithMouse('reply');
  // The selection changes once more without its text changing (a trailing
  // space taken in), which leaves a sync on its way.
  fireEvent(document, new Event('selectionchange'));

  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(isShown('toolbar'), false);

  act(() => {
    vi.advanceTimersByTime(1000);
  });
  assert.equal(isShown('toolbar'), false, 'the sync that was already pending does not bring it back');

  fireEvent.scroll(screen.getByTestId('transcript'));
  act(() => {
    vi.advanceTimersByTime(1000);
  });
  assert.equal(isShown('toolbar'), false, 'nor does a scroll, with the same text still selected');

  act(() => {
    window.getSelection()?.removeAllRanges();
    fireEvent(document, new Event('selectionchange'));
  });
  selectWithMouse('reply');
  assert.equal(isShown('toolbar'), true, 'selecting again asks for it again');
});

test("no toolbar is shown for text selected in the user's own turn", () => {
  renderTranscript();
  selectWithMouse('own-turn');

  assert.equal(isShown('toolbar'), false);
});

test('a selection made by touch gets the toolbar once it stops changing', () => {
  renderTranscript();
  firePointer('pointerdown', screen.getByTestId('reply'), 'touch');
  firePointer('pointercancel', screen.getByTestId('reply'), 'touch');
  select('reply');
  fireEvent(document, new Event('selectionchange'));

  act(() => {
    vi.advanceTimersByTime(100);
  });
  assert.equal(isShown('toolbar'), false, 'a handle may still be moving');

  act(() => {
    vi.advanceTimersByTime(200);
  });
  assert.deepEqual(toolbarButtons(), ['quote.reply', 'quote.replyInNewSession']);
});

test('a touch toolbar sits under the selection, clear of the system selection bar above it', () => {
  renderTranscript();
  selectByTouch('reply');

  const top = Number.parseFloat(screen.getByRole('toolbar').style.top);
  assert.ok(top >= SELECTION_RECT.bottom, `toolbar top ${top} is under the selection`);
});

test('a touch toolbar goes above the selection and the system bar when the transcript ends under it', () => {
  const lastLine = { ...SELECTION_RECT, top: 570, bottom: 590 } as DOMRect;
  Range.prototype.getClientRects = () => [lastLine] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => lastLine;
  renderTranscript();
  selectByTouch('reply');

  const top = Number.parseFloat(screen.getByRole('toolbar').style.top);
  assert.ok(top <= lastLine.top - 48, `toolbar top ${top} leaves the system bar its place above the selection`);
});

test('a mouse toolbar sits above the selection when there is room', () => {
  Range.prototype.getClientRects = () => [{ ...SELECTION_RECT, top: 300, bottom: 320 }] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => ({ ...SELECTION_RECT, top: 300, bottom: 320 }) as DOMRect;
  renderTranscript();
  selectWithMouse('reply');

  const top = Number.parseFloat(screen.getByRole('toolbar').style.top);
  assert.ok(top < 300, `toolbar top ${top} is above the selection`);
});

test('a tap on the toolbar still quotes when the tap itself cleared the selection', () => {
  // On a phone, touching anything outside the highlight can drop the
  // selection before the click on the button is delivered.
  renderTranscript();
  selectByTouch('reply');
  const button = screen.getByText('quote.reply');

  firePointer('pointerdown', button, 'touch');
  act(() => {
    window.getSelection()?.removeAllRanges();
    fireEvent(document, new Event('selectionchange'));
  });
  firePointer('pointerup', button, 'touch');
  fireEvent.click(screen.getByText('quote.reply'));

  assert.deepEqual(onQuoteInReply.mock.calls, [['The cable is too short for the desk.']]);
});

test('a long press on a touch selection is left to the system', () => {
  // A phone raises `contextmenu` for a long press; replacing it there would
  // put this menu on top of the system's own selection bar.
  renderTranscript();
  selectByTouch('reply');

  const browserMenuOpens = fireEvent.contextMenu(screen.getByTestId('reply'), ON_SELECTION);

  assert.equal(browserMenuOpens, true);
  assert.equal(isShown('menu'), false);
});

test('a right-click on the selection replaces the toolbar with the menu', () => {
  renderTranscript();
  selectWithMouse('reply');
  assert.equal(isShown('toolbar'), true);

  firePointer('pointerdown', screen.getByTestId('reply'), 'mouse');
  rightClick(screen.getByTestId('reply'));
  firePointer('pointerup', screen.getByTestId('reply'), 'mouse');
  act(() => {
    vi.runOnlyPendingTimers();
  });

  assert.equal(isShown('toolbar'), false);
  assert.equal(isShown('menu'), true);
});

test('right-clicking text selected in a reply offers to quote it', () => {
  renderTranscript();
  select('reply');

  const browserMenuOpens = rightClick(screen.getByTestId('reply'));

  assert.equal(browserMenuOpens, false);
  assert.deepEqual(
    screen.getAllByRole('menuitem').map((item) => item.textContent),
    ['quote.reply', 'quote.replyInNewSession', 'quote.copy'],
  );
});

test('quoting in reply hands over the selected text and closes the menu', () => {
  renderTranscript();
  select('reply');
  rightClick(screen.getByTestId('reply'));

  fireEvent.click(screen.getByText('quote.reply'));

  assert.deepEqual(onQuoteInReply.mock.calls, [['The cable is too short for the desk.']]);
  assert.equal(onQuoteInNewSession.mock.calls.length, 0);
  assert.equal(isShown('menu'), false);
  assert.equal(window.getSelection()?.isCollapsed, true, 'the quoted text is no longer left selected');
});

test('quoting in a new session hands over the selected text', () => {
  renderTranscript();
  select('reply');
  rightClick(screen.getByTestId('reply'));

  fireEvent.click(screen.getByText('quote.replyInNewSession'));

  assert.deepEqual(onQuoteInNewSession.mock.calls, [['The cable is too short for the desk.']]);
  assert.equal(onQuoteInReply.mock.calls.length, 0);
});

test('the new-session item is hidden when a new session cannot be started', () => {
  renderTranscript(false);
  select('reply');
  rightClick(screen.getByTestId('reply'));

  assert.deepEqual(screen.getAllByRole('menuitem').map((item) => item.textContent), ['quote.reply', 'quote.copy']);
});

test('without a selection the browser menu opens', () => {
  renderTranscript();

  const browserMenuOpens = rightClick(screen.getByTestId('reply'));

  assert.equal(browserMenuOpens, true);
  assert.equal(isShown('menu'), false);
});

test("text selected in the user's own turn is not offered for quoting", () => {
  renderTranscript();
  select('own-turn');

  const browserMenuOpens = rightClick(screen.getByTestId('own-turn'));

  assert.equal(browserMenuOpens, true);
  assert.equal(isShown('menu'), false);
});

test('a right-click beside the selection opens the browser menu', () => {
  renderTranscript();
  select('reply');

  const browserMenuOpens = rightClick(screen.getByTestId('own-turn'), BESIDE_SELECTION);

  assert.equal(browserMenuOpens, true);
  assert.equal(isShown('menu'), false);
});

test('a word the right-click itself selected is not treated as a selection to quote', () => {
  // macOS selects the word under the pointer between the press and the menu
  // event. Nothing was selected when the press began, so this is an ordinary
  // right-click and must get the browser's menu.
  renderTranscript();
  const reply = screen.getByTestId('reply');

  fireEvent.mouseDown(reply, { button: 2, ...ON_SELECTION });
  select('reply');
  const browserMenuOpens = fireEvent.contextMenu(reply, { button: 2, ...ON_SELECTION });

  assert.equal(browserMenuOpens, true);
  assert.equal(isShown('menu'), false);
});

test('holding Shift keeps the browser menu', () => {
  renderTranscript();
  select('reply');

  const browserMenuOpens = rightClick(screen.getByTestId('reply'), ON_SELECTION, { shiftKey: true });

  assert.equal(browserMenuOpens, true);
  assert.equal(isShown('menu'), false);
});

test('Escape and a click elsewhere both close the menu', () => {
  renderTranscript();
  select('reply');

  rightClick(screen.getByTestId('reply'));
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(isShown('menu'), false);

  rightClick(screen.getByTestId('reply'));
  assert.equal(isShown('menu'), true);
  fireEvent.mouseDown(document.body);
  assert.equal(isShown('menu'), false);
  assert.equal(onQuoteInReply.mock.calls.length, 0);
});

test('the arrow keys move through the items', () => {
  renderTranscript();
  select('reply');
  rightClick(screen.getByTestId('reply'));
  const items = screen.getAllByRole('menuitem');

  fireEvent.keyDown(document, { key: 'ArrowDown' });
  assert.equal(items.indexOf(document.activeElement as HTMLElement), 0);
  fireEvent.keyDown(document, { key: 'ArrowUp' });
  assert.equal(items.indexOf(document.activeElement as HTMLElement), 2);
});
