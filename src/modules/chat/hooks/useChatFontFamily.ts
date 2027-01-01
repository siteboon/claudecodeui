import { useEffect } from 'react';

import { applyChatFontFamily } from '@/shared/chatFont';
import { applyChatLayout } from '@/shared/chatLayout';
import { subscribeToUserPreferences } from '@/shared/userSettings';

/**
 * Keeps chat messages in the font, line spacing and side padding chosen in Settings.
 *
 * Used by ChatInterface. It follows the preference store rather than reading
 * once, because the stored value arrives from the server after the first
 * render and can be changed in the settings dialog while a chat is open.
 */
export function useChatFontFamily(): void {
  useEffect(() => {
    // The line spacing and side padding chosen next to the font follow the same store.
    const apply = () => {
      applyChatFontFamily();
      applyChatLayout();
    };
    apply();
    return subscribeToUserPreferences(apply);
  }, []);
}
