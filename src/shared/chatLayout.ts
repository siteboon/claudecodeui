import { readUserPreference, writeUserPreference } from '@/shared/userSettings';

/**
 * The line spacing of chat text and the side padding of the transcript on
 * phones, chosen in Settings next to the message font.
 *
 * Shared because the settings dialog writes them and the chat applies them.
 * Both become CSS variables on the root element (read by index.css), so the
 * layout itself stays as it is and only these values move. `null` means the
 * stock layout.
 */

/**
 * Side space on a phone between the screen edge and the messages (and the
 * input). Stock: the transcript's own 8px plus each row's 12px, and 8px for
 * the input.
 */
export const CHAT_SIDE_PADDING_RANGE = { min: 0, max: 32, stock: 20 } as const;

/** Line spacing of message text, as a multiple of the size; prose-sm's own is 1.71. */
export const CHAT_LINE_HEIGHT_RANGE = { min: 1.2, max: 1.8, step: 0.05, stock: 1.71 } as const;

const SIDE_PADDING_VARIABLE = '--chat-side-padding';
const LINE_HEIGHT_VARIABLE = '--chat-line-height';
/** Set on <html> while a side padding is chosen; index.css hands the whole padding to it. */
const SIDE_PADDING_ATTRIBUTE = 'data-chat-side-padding';

/** A stored number kept inside its range, or null when nothing usable is stored. */
const readInRange = (stored: unknown, range: { min: number; max: number }): number | null => (
  typeof stored === 'number' && Number.isFinite(stored) ? Math.min(range.max, Math.max(range.min, stored)) : null
);

/** The chosen side padding in px, or null for the stock padding. */
export function readChatSidePadding(): number | null {
  return readInRange(readUserPreference<unknown>('chatSidePadding', null), CHAT_SIDE_PADDING_RANGE);
}

/** Stores a side padding in px; null returns to the stock padding. */
export function writeChatSidePadding(value: number | null): void {
  writeUserPreference('chatSidePadding', readInRange(value, CHAT_SIDE_PADDING_RANGE));
}

/** The chosen line spacing (a multiple of the text size), or null for the stock spacing. */
export function readChatLineHeight(): number | null {
  return readInRange(readUserPreference<unknown>('chatLineHeight', null), CHAT_LINE_HEIGHT_RANGE);
}

/** Stores a line spacing; null returns to the stock spacing. */
export function writeChatLineHeight(value: number | null): void {
  writeUserPreference('chatLineHeight', readInRange(value, CHAT_LINE_HEIGHT_RANGE));
}

/** Puts the choices on the page, or takes them off for the stock layout. Called by useChatFontFamily. */
export function applyChatLayout(): void {
  const root = document.documentElement;
  const lineHeight = readChatLineHeight();
  if (lineHeight === null) root.style.removeProperty(LINE_HEIGHT_VARIABLE);
  else root.style.setProperty(LINE_HEIGHT_VARIABLE, String(lineHeight));

  const sidePadding = readChatSidePadding();
  if (sidePadding === null) {
    root.style.removeProperty(SIDE_PADDING_VARIABLE);
    root.removeAttribute(SIDE_PADDING_ATTRIBUTE);
  } else {
    root.style.setProperty(SIDE_PADDING_VARIABLE, `${sidePadding}px`);
    root.setAttribute(SIDE_PADDING_ATTRIBUTE, '');
  }
}
