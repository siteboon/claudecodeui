import { readUserPreference, writeUserPreference } from '@/shared/userSettings';

/**
 * The font of chat messages, chosen in Settings.
 *
 * Shared because two modules use it: the settings dialog writes the preference
 * and the chat applies it. The preference keeps the text as the user typed it;
 * it only becomes CSS here, so nothing typed into the field can reach a style
 * as anything but a list of font names.
 */

/** The CSS variable the `font-chat` utility reads (tailwind.config.js). */
const CHAT_FONT_VARIABLE = '--chat-font-family';

/** Long enough for a full fallback list, short enough to store with the other preferences. */
const MAX_CHAT_FONT_LENGTH = 200;

/** Names CSS gives a meaning to only while they are left unquoted. */
const UNQUOTED_FONT_NAMES = new Set([
  'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-serif', 'ui-sans-serif',
  'ui-monospace', 'ui-rounded', 'emoji', 'math', 'fangsong', '-apple-system', 'blinkmacsystemfont',
]);

/**
 * Turns what the user typed ("Microsoft YaHei, sans-serif") into a CSS
 * font-family list, or an empty string when nothing usable was typed.
 *
 * Used by applyChatFontFamily and by the chat's HTML export, which writes it
 * into the exported file.
 */
export function toChatFontFamilyCss(typed: string): string {
  return typed
    .split(',')
    .map((name) => name.replace(/["'\\;{}<>()]/g, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .map((name) => (UNQUOTED_FONT_NAMES.has(name.toLowerCase()) ? name : `"${name}"`))
    .join(', ');
}

/** The stored chat font text; empty when the user never chose one. Used by the settings row, the chat and its HTML export. */
export function readChatFontFamily(): string {
  const stored = readUserPreference<unknown>('chatFontFamily', '');
  return typeof stored === 'string' ? stored.slice(0, MAX_CHAT_FONT_LENGTH) : '';
}

/** Stores the chat font text as typed. Called by the settings row on every edit. */
export function writeChatFontFamily(typed: string): void {
  writeUserPreference('chatFontFamily', typed.slice(0, MAX_CHAT_FONT_LENGTH));
}

/**
 * Puts the stored chat font on the page, or takes it off again so the default
 * returns. Called by useChatFontFamily whenever the preferences change.
 */
export function applyChatFontFamily(): void {
  const fontFamily = toChatFontFamilyCss(readChatFontFamily());
  if (fontFamily) {
    document.documentElement.style.setProperty(CHAT_FONT_VARIABLE, fontFamily);
  } else {
    document.documentElement.style.removeProperty(CHAT_FONT_VARIABLE);
  }
}
