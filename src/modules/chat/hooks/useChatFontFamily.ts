import { useEffect } from 'react';

import { applyChatFontFamily } from '@/shared/chatFont';
import { subscribeToUserPreferences } from '@/shared/userSettings';

/**
 * Keeps chat messages in the font chosen in Settings.
 *
 * Used by ChatInterface. It follows the preference store rather than reading
 * once, because the stored value arrives from the server after the first
 * render and can be changed in the settings dialog while a chat is open.
 */
export function useChatFontFamily(): void {
  useEffect(() => {
    applyChatFontFamily();
    return subscribeToUserPreferences(applyChatFontFamily);
  }, []);
}
