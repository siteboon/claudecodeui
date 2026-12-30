import { useCallback, useRef, useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import HeaderPopover from '@/modules/project-workspace/HeaderPopover';

/**
 * The panels the header drops below its buttons (more open sessions, the
 * project list, the plugins). A panel stays where the user opened it until they
 * choose something or leave it: the page moving under it must not close it,
 * because the chat scrolls by itself while a reply is being written.
 */

function Menu({ align }: { align?: 'start' | 'end' }) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [isOpen, setIsOpen] = useState(false);
  const close = useCallback(() => setIsOpen(false), []);
  return (
    <>
      <button ref={buttonRef} type="button" onClick={() => setIsOpen((open) => !open)}>Open menu</button>
      <button type="button">Elsewhere</button>
      {isOpen && (
        <HeaderPopover anchorRef={buttonRef} onClose={close} label="Menu" align={align}>
          <button type="button" onClick={close}>First choice</button>
          <button type="button">Second choice</button>
        </HeaderPopover>
      )}
    </>
  );
}

const openMenu = (align?: 'start' | 'end') => {
  render(<Menu align={align} />);
  fireEvent.click(screen.getByRole('button', { name: 'Open menu' }));
  return screen.getByRole('dialog', { name: 'Menu' });
};

/** Gives the button and the panel a place and a size, which jsdom never lays out. */
const layOut = ({ windowWidth, buttonLeft, buttonWidth, panelWidth }: {
  windowWidth: number; buttonLeft: number; buttonWidth: number; panelWidth: number;
}) => {
  vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(windowWidth);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(panelWidth);
  vi.spyOn(HTMLButtonElement.prototype, 'getBoundingClientRect').mockReturnValue({
    left: buttonLeft, right: buttonLeft + buttonWidth, top: 10, bottom: 40, width: buttonWidth, height: 30, x: buttonLeft, y: 10,
    toJSON: () => ({}),
  });
};

describe('a panel under a header button', () => {
  it('stays open while the page scrolls under it, as the chat does while a reply is written', () => {
    openMenu();
    const chat = document.createElement('div');
    document.body.appendChild(chat);

    fireEvent.scroll(chat);
    fireEvent.scroll(window);

    expect(screen.getByRole('dialog', { name: 'Menu' })).toBeTruthy();
    chat.remove();
  });

  it('stays open when the window changes size, as it does when a phone shows its keyboard', () => {
    openMenu();

    act(() => { window.dispatchEvent(new Event('resize')); });

    expect(screen.getByRole('dialog', { name: 'Menu' })).toBeTruthy();
  });

  it('follows its button when the window changes size', () => {
    layOut({ windowWidth: 1000, buttonLeft: 100, buttonWidth: 30, panelWidth: 288 });
    const panel = openMenu();
    expect(panel.style.left).toBe('100px');

    layOut({ windowWidth: 1000, buttonLeft: 400, buttonWidth: 30, panelWidth: 288 });
    act(() => { window.dispatchEvent(new Event('resize')); });

    expect(panel.style.left).toBe('400px');
  });

  it('closes on a press outside it and on Escape', () => {
    openMenu();
    fireEvent.mouseDown(screen.getByRole('button', { name: 'Elsewhere' }));
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Open menu' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('where the panel is drawn', () => {
  it('starts at the left edge of its button when there is room', () => {
    layOut({ windowWidth: 1000, buttonLeft: 300, buttonWidth: 30, panelWidth: 288 });

    expect(openMenu().style.left).toBe('300px');
  });

  it('is pulled back inside the window when its button is near the right edge', () => {
    layOut({ windowWidth: 1000, buttonLeft: 800, buttonWidth: 30, panelWidth: 288 });

    // 1000 wide, 288 for the panel and 8 of margin: it cannot start further right than 704.
    expect(openMenu().style.left).toBe('704px');
  });

  it('ends at the right edge of its button when it is aligned to the end', () => {
    layOut({ windowWidth: 1000, buttonLeft: 900, buttonWidth: 40, panelWidth: 288 });

    expect(openMenu('end').style.left).toBe(`${940 - 288}px`);
  });

  it('never starts left of the window margin', () => {
    layOut({ windowWidth: 320, buttonLeft: 250, buttonWidth: 40, panelWidth: 288 });

    expect(openMenu('end').style.left).toBe('8px');
  });
});

describe('the keyboard focus', () => {
  it('moves to the first choice when the panel opens', () => {
    openMenu();

    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'First choice' }));
  });

  it('goes back to the button when a choice closes the panel', () => {
    openMenu();

    fireEvent.click(screen.getByRole('button', { name: 'First choice' }));

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Open menu' }));
  });

  it('closes the panel when it moves on to something outside it', () => {
    openMenu();
    const outside = screen.getByRole('button', { name: 'Elsewhere' });

    fireEvent.focusOut(screen.getByRole('button', { name: 'First choice' }), { relatedTarget: outside });

    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps the panel open when it moves between two choices', () => {
    openMenu();

    fireEvent.focusOut(screen.getByRole('button', { name: 'First choice' }), {
      relatedTarget: screen.getByRole('button', { name: 'Second choice' }),
    });

    expect(screen.getByRole('dialog', { name: 'Menu' })).toBeTruthy();
  });
});
