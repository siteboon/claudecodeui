import { useEffect } from 'react';

/**
 * How long after a focus change the keyboard is read again. Focus moves before
 * the keyboard has finished sliding, so the first reading is of a viewport that
 * is still changing; the last delay outlasts the animation on iOS and Android.
 */
const KEYBOARD_SETTLE_DELAYS_MS = [250, 600];

/** How often a lifted shell checks that there is still a keyboard under it. */
const LIFTED_RECHECK_INTERVAL_MS = 500;

/** Input types that take no typed text, so focusing them raises no keyboard. */
const NON_TEXT_INPUT_TYPES = new Set([
  'button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit',
]);

/**
 * Whether the focused element can have a virtual keyboard under it. A frame
 * counts, because what holds focus inside it cannot be seen from here.
 */
function canHoldKeyboard(element: Element | null): boolean {
  // Focus inside a shadow tree is reported as its host.
  let focused = element;
  while (focused?.shadowRoot?.activeElement) {
    focused = focused.shadowRoot.activeElement;
  }
  if (!focused) return false;

  if (focused instanceof HTMLIFrameElement) return true;
  if (focused instanceof HTMLTextAreaElement) return !focused.disabled;
  if (focused instanceof HTMLInputElement) {
    return !focused.disabled && !NON_TEXT_INPUT_TYPES.has(focused.type);
  }
  return focused instanceof HTMLElement && focused.isContentEditable;
}

/** Keeps the fixed workspace shell above the virtual keyboard in iOS Safari. */
export function useVisualViewportKeyboardOffset() {
  useEffect(() => {
    const visualViewport = window.visualViewport;
    if (!visualViewport) {
      return undefined;
    }

    const settleTimers = new Set<number>();
    let liftedRecheckTimer: number | null = null;

    const updateKeyboardHeight = () => {
      // Without a focused text field there is no keyboard, whatever the
      // viewport last reported, so the shell is never left lifted over nothing.
      const keyboardHeight = canHoldKeyboard(document.activeElement)
        ? Math.max(0, window.innerHeight - visualViewport.height)
        : 0;
      document.documentElement.style.setProperty('--keyboard-height', `${keyboardHeight}px`);

      // iOS Safari does not always report the keyboard going away: sending a
      // message hides it without a visualViewport resize, and a field that is
      // disabled or removed while focused fires no focus event either. The
      // viewport's values stay right when its events go missing, so a lifted
      // shell reads them again until it is back down. Nothing runs while the
      // keyboard is closed.
      if (keyboardHeight > 0 && liftedRecheckTimer === null) {
        liftedRecheckTimer = window.setInterval(updateKeyboardHeight, LIFTED_RECHECK_INTERVAL_MS);
      } else if (keyboardHeight === 0 && liftedRecheckTimer !== null) {
        window.clearInterval(liftedRecheckTimer);
        liftedRecheckTimer = null;
      }
    };

    const updateAfterFocusChange = () => {
      updateKeyboardHeight();
      settleTimers.forEach((timer) => window.clearTimeout(timer));
      settleTimers.clear();
      for (const delay of KEYBOARD_SETTLE_DELAYS_MS) {
        const timer = window.setTimeout(() => {
          settleTimers.delete(timer);
          updateKeyboardHeight();
        }, delay);
        settleTimers.add(timer);
      }
    };

    visualViewport.addEventListener('resize', updateKeyboardHeight);
    document.addEventListener('focusin', updateAfterFocusChange);
    document.addEventListener('focusout', updateAfterFocusChange);

    return () => {
      visualViewport.removeEventListener('resize', updateKeyboardHeight);
      document.removeEventListener('focusin', updateAfterFocusChange);
      document.removeEventListener('focusout', updateAfterFocusChange);
      settleTimers.forEach((timer) => window.clearTimeout(timer));
      if (liftedRecheckTimer !== null) {
        window.clearInterval(liftedRecheckTimer);
      }
    };
  }, []);
}
