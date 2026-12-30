import { useTranslation } from 'react-i18next';

import { SESSION_TAB_LIMIT_MAX, SESSION_TAB_LIMIT_MIN } from '@/shared/constants';
import { setSessionTabLimit, useOpenSessionTabs } from '@/shared/hooks/useOpenSessionTabs';
import SettingsRow from '@/modules/settings/SettingsRow';

/** Every limit the row offers, smallest first. */
const LIMIT_CHOICES = Array.from(
  { length: SESSION_TAB_LIMIT_MAX - SESSION_TAB_LIMIT_MIN + 1 },
  (_, index) => SESSION_TAB_LIMIT_MIN + index,
);

/**
 * Rendered by AppearanceSettingsTab: how many sessions the workspace header
 * keeps open as tabs. The number is kept with the browser, like the tabs
 * themselves, because how many fit depends on the screen.
 */
export default function SessionTabLimitSettingsRow() {
  const { t } = useTranslation('settings');
  const { limit } = useOpenSessionTabs();

  const label = t('appearanceSettings.sessionTabs.label', { defaultValue: 'Open session tabs' });

  return (
    <SettingsRow
      label={label}
      description={t('appearanceSettings.sessionTabs.description', {
        defaultValue: 'How many sessions stay open as tabs. Opening one more closes the tab used longest ago, never one that is working or has unread activity.',
      })}
    >
      <select
        value={limit}
        onChange={(event) => setSessionTabLimit(Number(event.target.value))}
        aria-label={label}
        className="w-full touch-manipulation rounded-lg border border-input bg-card p-2.5 text-sm text-foreground focus:border-primary focus:ring-1 focus:ring-primary sm:w-28"
      >
        {LIMIT_CHOICES.map((count) => (
          <option key={count} value={count}>{count}</option>
        ))}
      </select>
    </SettingsRow>
  );
}
