import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import SettingsRow from '@/modules/settings/SettingsRow';
import { readChatFontFamily, writeChatFontFamily } from '@/shared/chatFont';

/**
 * Rendered by AppearanceSettingsTab: the font used for chat messages.
 *
 * Any font installed on the device can be named, with fallbacks after commas.
 * Code blocks and the terminal keep their monospace font.
 */
export default function ChatFontSettingsRow() {
  const { t } = useTranslation('settings');
  // The text in the field, exactly as typed. It is stored on every edit, and
  // the chat turns it into font names, so the field never rewrites itself
  // under the cursor.
  const [typedFont, setTypedFont] = useState(readChatFontFamily);

  const label = t('appearanceSettings.chatFont.label', { defaultValue: 'Message font' });

  return (
    <SettingsRow
      label={label}
      description={t('appearanceSettings.chatFont.description', {
        defaultValue: 'A font installed on this device, for example "Microsoft YaHei". Add fallbacks after commas. Leave empty for the default. Code keeps its monospace font.',
      })}
    >
      <input
        type="text"
        value={typedFont}
        onChange={(event) => {
          setTypedFont(event.target.value);
          writeChatFontFamily(event.target.value);
        }}
        aria-label={label}
        placeholder={t('appearanceSettings.chatFont.placeholder', { defaultValue: 'Default' })}
        maxLength={200}
        spellCheck={false}
        autoComplete="off"
        className="w-full touch-manipulation rounded-lg border border-input bg-card p-2.5 text-sm text-foreground focus:border-primary focus:ring-1 focus:ring-primary sm:w-56"
      />
    </SettingsRow>
  );
}
