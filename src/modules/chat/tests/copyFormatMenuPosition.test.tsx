import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import '@/modules/i18n';
import MessageCopyControl from '@/modules/chat/transcript/MessageCopyControl';

// The format menu is a fixed-position portal anchored to its trigger. On a
// phone the assistant trigger sits near the left edge, and a menu aligned to
// the trigger's right edge ran off the screen.
const PHONE_WIDTH = 390;

const openMenuWithTriggerAt = (left: number) => {
  const original = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.getAttribute('aria-label') === 'Select copy format') {
      return { left, right: left + 20, width: 20, top: 300, bottom: 318, height: 18, x: left, y: 300, toJSON: () => ({}) } as DOMRect;
    }
    return original.call(this);
  });
  render(<MessageCopyControl content="Hello" messageType="assistant" />);
  fireEvent.click(screen.getByRole('button', { name: 'Select copy format' }));
  return screen.getByRole('button', { name: 'Copy as markdown' }).parentElement as HTMLElement;
};

describe('copy format menu stays on screen', () => {
  const innerWidth = window.innerWidth;
  afterEach(() => {
    vi.restoreAllMocks();
    window.innerWidth = innerWidth;
  });

  it('grows rightwards from a trigger near the left edge', () => {
    window.innerWidth = PHONE_WIDTH;
    const menu = openMenuWithTriggerAt(60);

    expect(menu.style.left).toBe('60px');
    expect(menu.style.right).toBe('');
  });

  it('keeps growing leftwards from a trigger near the right edge', () => {
    window.innerWidth = PHONE_WIDTH;
    const menu = openMenuWithTriggerAt(330);

    expect(menu.style.right).toBe(`${PHONE_WIDTH - 350}px`);
    expect(menu.style.left).toBe('');
  });

  it('never starts closer than 8px to the left edge', () => {
    window.innerWidth = PHONE_WIDTH;
    const menu = openMenuWithTriggerAt(2);

    expect(menu.style.left).toBe('8px');
  });
});
