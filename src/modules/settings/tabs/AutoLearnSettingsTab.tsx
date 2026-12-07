import { useTranslation } from 'react-i18next';

import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsRow from '@/modules/settings/SettingsRow';
import SettingsSection from '@/modules/settings/SettingsSection';
import SettingsToggle from '@/modules/settings/SettingsToggle';
import { useAutoLearnSettings } from '@/modules/settings/hooks/useAutoLearnSettings';
import type { AutoLearnProviderStatus } from '@/shared/types';
import { Button } from '@/shared/ui';

/** Rendered by Settings for the "autoLearn" tab: the on/off switch of the session hooks, the learner model of each CLI, the approval Codex asks for its hook, and the review file. */
export default function AutoLearnSettingsTab() {
  const { t } = useTranslation('settings');
  const { status, modelOptions, isSaving, error, setEnabled, setModel, approveCodexHook } = useAutoLearnSettings();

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
    switch (provider.approval) {
      case 'approved':
        return `${installed}. ${t('autoLearn.codexApproved')}`;
      case 'needed':
        return `${installed}. ${t('autoLearn.codexNeedsApproval')}`;
      case 'unknown':
        // Codex could not be asked. Its own review screen still takes the approval.
        return `${installed}. ${t('autoLearn.codexApproval')}`;
      default:
        return installed;
    }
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
                <div key={provider.provider}>
                  <SettingsRow label={label} description={describeHook(provider)}>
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

                  {/* The user sees the exact command before approving it: the review Codex asks for. */}
                  {provider.approval === 'needed' && (
                    <div className="flex flex-col gap-3 px-4 pb-4 sm:flex-row sm:items-center sm:justify-between">
                      <code className="min-w-0 break-all rounded-md bg-muted px-2 py-1.5 text-xs text-foreground">
                        {provider.hookCommand}
                      </code>
                      <Button
                        size="sm"
                        className="flex-shrink-0"
                        disabled={isSaving}
                        onClick={() => void approveCodexHook()}
                      >
                        {t('autoLearn.approve')}
                      </Button>
                    </div>
                  )}
                </div>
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
