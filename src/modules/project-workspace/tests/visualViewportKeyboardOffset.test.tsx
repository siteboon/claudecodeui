import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useVisualViewportKeyboardOffset } from '@/modules/project-workspace/hooks/useVisualViewportKeyboardOffset';

/**
 * The workspace shell is lifted by `--keyboard-height`. iOS Safari reports the
 * keyboard through visualViewport, but not reliably: its values stay right
 * while its resize events go missing. jsdom has no visualViewport at all, so
 * one is put in its place whose height the test moves by hand, with or without
 * the event.
 */

const WINDOW_HEIGHT = 800;
const KEYBOARD_HEIGHT = 300;

function installVisualViewport() {
  const viewport = Object.assign(new EventTarget(), { height: WINDOW_HEIGHT });
  vi.stubGlobal('visualViewport', viewport);
  vi.stubGlobal('innerHeight', WINDOW_HEIGHT);

  return {
    /** The keyboard slides in or out and the browser says so. */
    resizeTo(height: number) {
      viewport.height = height;
      viewport.dispatchEvent(new Event('resize'));
    },
    /** The keyboard slides in or out and no event follows. */
    resizeSilentlyTo(height: number) {
      viewport.height = height;
    },
  };
}

function appliedKeyboardHeight() {
  return document.documentElement.style.getPropertyValue('--keyboard-height');
}

function addTextarea() {
  const textarea = document.createElement('textarea');
  document.body.appendChild(textarea);
  return textarea;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  document.documentElement.style.removeProperty('--keyboard-height');
});

describe('useVisualViewportKeyboardOffset', () => {
  it('lifts the shell by the height the keyboard covers', () => {
    const viewport = installVisualViewport();
    renderHook(() => useVisualViewportKeyboardOffset());

    addTextarea().focus();
    viewport.resizeTo(WINDOW_HEIGHT - KEYBOARD_HEIGHT);

    expect(appliedKeyboardHeight()).toBe(`${KEYBOARD_HEIGHT}px`);
  });

  it('lowers the shell when the field loses focus and no resize is reported', () => {
    const viewport = installVisualViewport();
    renderHook(() => useVisualViewportKeyboardOffset());

    const composer = addTextarea();
    composer.focus();
    viewport.resizeTo(WINDOW_HEIGHT - KEYBOARD_HEIGHT);

    // Sending a message: focus leaves the composer, the keyboard hides, and
    // the resize that should report it never comes.
    composer.blur();
    viewport.resizeSilentlyTo(WINDOW_HEIGHT);

    expect(appliedKeyboardHeight()).toBe('0px');
  });

  it('lowers the shell when the focused field goes away without any event', () => {
    const viewport = installVisualViewport();
    renderHook(() => useVisualViewportKeyboardOffset());

    const composer = addTextarea();
    composer.focus();
    viewport.resizeTo(WINDOW_HEIGHT - KEYBOARD_HEIGHT);

    // A field removed while focused fires neither a focus event nor, on iOS,
    // a resize. The viewport even keeps its old reading here.
    composer.remove();
    expect(appliedKeyboardHeight()).toBe(`${KEYBOARD_HEIGHT}px`);

    vi.advanceTimersByTime(500);

    expect(appliedKeyboardHeight()).toBe('0px');
  });

  it('lifts the shell when the keyboard opens and no resize is reported', () => {
    const viewport = installVisualViewport();
    renderHook(() => useVisualViewportKeyboardOffset());

    addTextarea().focus();
    expect(appliedKeyboardHeight()).toBe('0px');

    // The keyboard finishes sliding in after focus moved, without an event.
    viewport.resizeSilentlyTo(WINDOW_HEIGHT - KEYBOARD_HEIGHT);
    vi.advanceTimersByTime(600);

    expect(appliedKeyboardHeight()).toBe(`${KEYBOARD_HEIGHT}px`);
  });

  it('ignores a viewport that is shorter for another reason, such as pinch zoom', () => {
    const viewport = installVisualViewport();
    renderHook(() => useVisualViewportKeyboardOffset());

    const button = document.createElement('button');
    document.body.appendChild(button);
    button.focus();
    viewport.resizeTo(WINDOW_HEIGHT - KEYBOARD_HEIGHT);

    expect(appliedKeyboardHeight()).toBe('0px');
  });

  it('runs nothing once the keyboard is closed, and nothing after unmount', () => {
    const viewport = installVisualViewport();
    const { unmount } = renderHook(() => useVisualViewportKeyboardOffset());

    const composer = addTextarea();
    composer.focus();
    viewport.resizeTo(WINDOW_HEIGHT - KEYBOARD_HEIGHT);
    composer.blur();
    viewport.resizeTo(WINDOW_HEIGHT);
    vi.advanceTimersByTime(600);

    expect(vi.getTimerCount()).toBe(0);

    composer.focus();
    viewport.resizeTo(WINDOW_HEIGHT - KEYBOARD_HEIGHT);
    // jsdom queues a zero-delay timer of its own on every focus change; it is
    // run here so that only the hook's timers are left to count.
    vi.advanceTimersByTime(0);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
