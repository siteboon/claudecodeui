import { useTranslation } from 'react-i18next';

import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsRow from '@/modules/settings/SettingsRow';
import SettingsSection from '@/modules/settings/SettingsSection';
import SettingsToggle from '@/modules/settings/SettingsToggle';
import { useAutoLearnSettings } from '@/modules/settings/hooks/useAutoLearnSettings';
import type { AutoLearnProviderStatus } from '@/shared/types';

/** Rendered by Settings for the "autoLearn" tab: the on/off switch of the session hooks, the learner model of each CLI, and the review file. */
export default function AutoLearnSettingsTab() {
  const { t } = useTranslation('settings');
  const { status, modelOptions, isSaving, error, setEnabled, setModel } = useAutoLearnSettings();

  const describeHook = (provider: AutoLearnProviderStatus): string => {
    if (provider.error) {
      return provider.error;
    }
    if (!provider.available) {
      return t('autoLearn.notAvailable');
    }
    if (!provider.hookInstalled) {
      return t('autoLearn.hookNotInstalled', { path: provider.hookFilePath });
    }
    const installed = t('autoLearn.hookInstalled', { path: provider.hookFilePath });
    // Codex skips a user hook until the user has reviewed it in its own `/hooks` screen.
    return provider.provider === 'codex' ? `${installed}. ${t('autoLearn.codexApproval')}` : installed;
  };

  return (
    <div className="space-y-8">
      <SettingsSection title={t('autoLearn.title')} description={t('autoLearn.description')}>
        <SettingsCard>
          <SettingsRow label={t('autoLearn.enable')} description={t('autoLearn.enableDescription')}>
            <SettingsToggle
              checked={Boolean(status?.enabled)}
              onChange={(enabled) => void setEnabled(enabled)}
              ariaLabel={t('autoLearn.enable')}
              disabled={!status || isSaving}
            />
          </SettingsRow>
        </SettingsCard>
        {error && (
          <p role="alert" className="text-sm text-destructive">{error}</p>
        )}
      </SettingsSection>

      {status && (
        <SettingsSection title={t('autoLearn.modelsTitle')} description={t('autoLearn.modelsDescription')}>
          <SettingsCard divided>
            {status.providers.map((provider) => {
              const options = modelOptions[provider.provider] ?? [];
              const label = t(`autoLearn.providers.${provider.provider}`);
              return (
                <SettingsRow key={provider.provider} label={label} description={describeHook(provider)}>
                  <select
                    value={provider.model}
                    onChange={(event) => void setModel(provider.provider, event.target.value)}
                    aria-label={t('autoLearn.modelLabel', { provider: label })}
                    disabled={isSaving || options.length === 0}
                    className="w-full touch-manipulation rounded-lg border border-input bg-card p-2.5 text-sm text-foreground focus:border-primary focus:ring-1 focus:ring-primary sm:w-56"
                  >
                    {/* The stored model stays selectable while the catalog loads, or after it left the catalog. */}
                    {!options.some((option) => option.value === provider.model) && (
                      <option value={provider.model}>{provider.model}</option>
                    )}
                    {options.map((option) => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </select>
                </SettingsRow>
              );
            })}
          </SettingsCard>
        </SettingsSection>
      )}

      {status && (
        <SettingsSection title={t('autoLearn.reviewTitle')} description={t('autoLearn.reviewDescription')}>
          <SettingsCard className="px-4 py-3">
            <code className="break-all text-sm text-foreground">{status.reviewFilePath}</code>
          </SettingsCard>
        </SettingsSection>
      )}
    </div>
  );
}
