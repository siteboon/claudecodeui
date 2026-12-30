import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Download, ExternalLink, Eye, Loader2, Zap } from 'lucide-react';

import { Button, Input } from '@/shared/ui';
import { api, getApiErrorKey, readApiJson } from '@/shared/api';
import { BROWSER_USE_GUIDE_URL } from '@/shared/constants';
import { formatMinutes } from '@/shared/utils';
import type { BrowserUseBackend, BrowserUseStatus } from '@/shared/types';
import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsRow from '@/modules/settings/SettingsRow';
import SettingsSection from '@/modules/settings/SettingsSection';
import SettingsToggle from '@/modules/settings/SettingsToggle';

const KEEP_OPEN_CHOICES = [15, 30, 60, 120, 240, 480, 1440];

type BrowserUseSettings = {
  enabled: boolean;
  persistSessions: boolean;
  defaultProfileName: string;
  browserBackend: BrowserUseBackend;
  keepOpenMinutes: number;
};

const BROWSER_USE_ERROR_KEYS: Record<string, string> = {
  BROWSER_USE_STATUS_LOAD_FAILED: 'browserUseSettings.loadStatusFailed',
  BROWSER_USE_SETTINGS_LOAD_FAILED: 'browserUseSettings.loadSettingsFailed',
  BROWSER_USE_SETTINGS_SAVE_FAILED: 'browserUseSettings.saveFailed',
  BROWSER_USE_RUNTIME_INSTALL_FAILED: 'browserUseSettings.installFailed',
};

function localizeApiError(err: unknown, fallbackKey: string, t: (key: string) => string): string {
  return t(getApiErrorKey(err, BROWSER_USE_ERROR_KEYS, fallbackKey));
}

/** Rendered by Settings for the "browser" tab, configuring the browser automation integration. */
export default function BrowserUseSettingsTab() {
  const { t, i18n } = useTranslation('settings');
  const [settings, setSettings] = useState<BrowserUseSettings | null>(null);
  const [status, setStatus] = useState<BrowserUseStatus | null>(null);
  const [isSettingsLoading, setIsSettingsLoading] = useState(true);
  const [isStatusLoading, setIsStatusLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [isInstalling, setIsInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // What is typed in the profile field, saved when the field loses focus.
  const [profileNameDraft, setProfileNameDraft] = useState('default');

  const loadSettings = useCallback(async () => {
    const settingsResponse = await api.browserUse.settings();
    const settingsData = await readApiJson<{ data: { settings: BrowserUseSettings } }>(settingsResponse);
    setSettings(settingsData.data.settings);
    setProfileNameDraft(settingsData.data.settings.defaultProfileName || 'default');
  }, []);

  const loadStatus = useCallback(async () => {
    const statusResponse = await api.browserUse.status();
    const statusData = await readApiJson<{ data: BrowserUseStatus }>(statusResponse);
    setStatus(statusData.data);
  }, []);

  useEffect(() => {
    setError(null);
    setIsSettingsLoading(true);
    setIsStatusLoading(true);

    void loadSettings()
      .catch((err) => setError(localizeApiError(err, 'browserUseSettings.loadSettingsFailed', t)))
      .finally(() => setIsSettingsLoading(false));

    void loadStatus()
      .catch((err) => setError(localizeApiError(err, 'browserUseSettings.loadStatusFailed', t)))
      .finally(() => setIsStatusLoading(false));
  }, [loadSettings, loadStatus, t]);

  const updateSettings = async (nextSettings: Partial<BrowserUseSettings>) => {
    setIsSaving(true);
    setError(null);
    try {
      const response = await api.browserUse.saveSettings(nextSettings);
      const data = await readApiJson<{ data: { settings: BrowserUseSettings } }>(response);
      setSettings(data.data.settings);
      if (nextSettings.defaultProfileName !== undefined) {
        // The server makes a safe folder name of what was typed, so show what it saved.
        setProfileNameDraft(data.data.settings.defaultProfileName);
      }
      window.dispatchEvent(new Event('browserUseSettingsChanged'));
      setIsStatusLoading(true);
      await loadStatus();
    } catch (err) {
      setError(localizeApiError(err, 'browserUseSettings.saveFailed', t));
    } finally {
      setIsStatusLoading(false);
      setIsSaving(false);
    }
  };

  const installBrowserBinaries = async () => {
    setIsInstalling(true);
    setError(null);
    try {
      const response = await api.browserUse.installRuntime();
      await readApiJson(response);
      setIsStatusLoading(true);
      await loadStatus();
    } catch (err) {
      setError(localizeApiError(err, 'browserUseSettings.installFailed', t));
    } finally {
      setIsStatusLoading(false);
      setIsInstalling(false);
    }
  };

  const saveProfileName = async () => {
    const nextName = profileNameDraft.trim() || 'default';
    setProfileNameDraft(nextName);
    if (nextName === settings?.defaultProfileName) {
      return;
    }
    await updateSettings({ defaultProfileName: nextName });
  };

  const browserEnabled = settings?.enabled === true;
  const browserDisabled = settings?.enabled === false;
  const persistSessions = settings?.persistSessions === true;
  const keepOpenMinutes = settings?.keepOpenMinutes ?? 30;
  // The server can start with another value than these, set where CloudCLI runs.
  const keepOpenChoices = [...new Set([...KEEP_OPEN_CHOICES, keepOpenMinutes])].sort((a, b) => a - b);
  const selectedBackend = settings?.browserBackend || 'playwright';
  const effectiveBackend = status?.backend || 'playwright';
  const usesLocalWindowViewer = status?.viewerMode === 'window';
  // A co-browse window on the host desktop stays open until someone closes it.
  const closesIdleSessions = !(usesLocalWindowViewer && selectedBackend === 'co-browse');
  const coBrowseRuntimeLabel = usesLocalWindowViewer
    ? t('browserUseSettings.camoucatWindow')
    : t('browserUseSettings.camoucatNoVnc');
  const needsBrowserBinaries = Boolean(browserEnabled && status && !status.available);
  const runtimeLabel = (installed?: boolean) => {
    if (isStatusLoading && !status) {
      return t('browserUseSettings.checking');
    }
    return installed ? t('browserUseSettings.installed') : t('browserUseSettings.missing');
  };

  return (
    <div className="space-y-8">
      <SettingsSection
        title={t('browserUseSettings.sectionTitle')}
        description={t('browserUseSettings.sectionDescription')}
      >
        <SettingsCard divided>
          <SettingsRow
            label={t('browserUseSettings.enableLabel')}
            description={t('browserUseSettings.enableDescription')}
          >
            {isSettingsLoading && !settings ? (
              <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
            ) : settings ? (
              <SettingsToggle
                checked={browserEnabled}
                onChange={(value) => void updateSettings({ enabled: value })}
                ariaLabel={t('browserUseSettings.enableAriaLabel')}
                disabled={isSaving}
              />
            ) : (
              <span className="text-sm text-muted-foreground">{t('browserUseSettings.unavailable')}</span>
            )}
          </SettingsRow>

          {browserDisabled && (
            <div className="px-4 py-4">
              <a
                href={BROWSER_USE_GUIDE_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline"
              >
                {t('browserUseSettings.guideLink')}
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </div>
          )}

          {error && (
            <div className="px-4 py-4">
              <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-200">
                {error}
              </div>
            </div>
          )}

          {browserEnabled && (
            <>
              <div className="space-y-3 px-4 py-4">
                <div className="min-w-0">
                  <div className="text-sm font-medium text-foreground">{t('browserUseSettings.engineTitle')}</div>
                  <div className="mt-0.5 text-sm text-muted-foreground">
                    {t('browserUseSettings.engineDescription')}
                  </div>
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  {([
                    {
                      value: 'playwright' as const,
                      label: t('browserUseSettings.playwrightLabel'),
                      description: t('browserUseSettings.enginePlaywrightDescription'),
                      icon: Zap,
                    },
                    {
                      value: 'co-browse' as const,
                      label: t('browserUseSettings.engineCoBrowseLabel'),
                      description: usesLocalWindowViewer
                        ? t('browserUseSettings.engineCoBrowseWindowDescription')
                        : t('browserUseSettings.engineCoBrowseDescription'),
                      icon: Eye,
                    },
                  ]).map((option) => {
                    const Icon = option.icon;
                    const selected = selectedBackend === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        onClick={() => void updateSettings({ browserBackend: option.value })}
                        disabled={isSaving || isSettingsLoading}
                        className={[
                          'group flex min-h-[88px] items-start gap-3 rounded-lg border px-3 py-3 text-left transition-colors',
                          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
                          selected
                            ? 'border-primary bg-primary/5 text-foreground shadow-sm'
                            : 'border-border bg-background hover:border-foreground/20 hover:bg-muted/40',
                          (isSaving || isSettingsLoading) ? 'cursor-not-allowed opacity-60' : '',
                        ].join(' ')}
                        aria-pressed={selected}
                      >
                        <span className={[
                          'mt-0.5 flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-md border',
                          selected ? 'border-primary/30 bg-primary/10 text-primary' : 'border-border bg-muted/40 text-muted-foreground',
                        ].join(' ')}
                        >
                          <Icon className="h-4 w-4" />
                        </span>
                        <span className="min-w-0">
                          <span className="block text-sm font-medium">{option.label}</span>
                          <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">{option.description}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <SettingsRow
                label={t('browserUseSettings.rememberLoginsLabel')}
                description={t('browserUseSettings.rememberLoginsDescription')}
              >
                {isSettingsLoading && !settings ? (
                  <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                ) : (
                  <SettingsToggle
                    checked={persistSessions}
                    onChange={(value) => void updateSettings({ persistSessions: value })}
                    ariaLabel={t('browserUseSettings.rememberLoginsLabel')}
                    disabled={isSaving}
                  />
                )}
              </SettingsRow>

              {persistSessions && (
                <SettingsRow
                  label={t('browserUseSettings.defaultProfileLabel')}
                  description={t('browserUseSettings.defaultProfileDescription')}
                >
                  <Input
                    value={profileNameDraft}
                    onChange={(event) => setProfileNameDraft(event.target.value)}
                    onBlur={() => void saveProfileName()}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.currentTarget.blur();
                      }
                    }}
                    disabled={isSaving || isSettingsLoading}
                    className="w-40"
                    aria-label={t('browserUseSettings.defaultProfileLabel')}
                  />
                </SettingsRow>
              )}

              {closesIdleSessions && (
                <SettingsRow
                  label={t('browserUseSettings.keepOpenLabel')}
                  description={t('browserUseSettings.keepOpenDescription')}
                >
                  <select
                    value={keepOpenMinutes}
                    onChange={(event) => void updateSettings({ keepOpenMinutes: Number(event.target.value) })}
                    disabled={isSaving || isSettingsLoading}
                    aria-label={t('browserUseSettings.keepOpenLabel')}
                    className="w-full touch-manipulation rounded-lg border border-input bg-card p-2.5 text-sm text-foreground focus:border-primary focus:ring-1 focus:ring-primary sm:w-40"
                  >
                    {keepOpenChoices.map((minutes) => (
                      <option key={minutes} value={minutes}>{formatMinutes(minutes, i18n.language)}</option>
                    ))}
                  </select>
                </SettingsRow>
              )}
            </>
          )}

          {browserEnabled && (
          <div className="space-y-4 px-4 py-4">
            <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
              <span className="rounded-md border border-border px-2 py-1">
                {t('browserUseSettings.engineChip')}: {effectiveBackend === 'co-browse'
                  ? t('browserUseSettings.engineChipCoBrowse', { runtime: coBrowseRuntimeLabel })
                  : t('browserUseSettings.playwrightLabel')}
              </span>
              <span className="rounded-md border border-border px-2 py-1">
                {t('browserUseSettings.playwrightLabel')}: {runtimeLabel(status?.playwrightInstalled)}
              </span>
              <span className="rounded-md border border-border px-2 py-1">
                {t('browserUseSettings.chromiumLabel')}: {runtimeLabel(status?.chromiumInstalled)}
              </span>
              <span className="rounded-md border border-border px-2 py-1">
                {t('browserUseSettings.camoucatLabel')}: {runtimeLabel(status?.coBrowseBrowserInstalled)}
              </span>
              {!usesLocalWindowViewer && (
                <span className="rounded-md border border-border px-2 py-1">
                  {t('browserUseSettings.noVncLabel')}: {runtimeLabel(status?.noVncInstalled)}
                </span>
              )}
              <span className="rounded-md border border-border px-2 py-1">
                {t('browserUseSettings.statusPrefix')}: {isStatusLoading && !status
                  ? t('browserUseSettings.checking')
                  : status?.available
                    ? t('browserUseSettings.ready')
                    : browserEnabled
                      ? t('browserUseSettings.setupRequired')
                      : t('browserUseSettings.disabled')}
              </span>
            </div>

            {needsBrowserBinaries && (
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0 space-y-1">
                  <div className="text-sm font-medium text-foreground">{t('browserUseSettings.runtimeRequiredTitle')}</div>
                  <p className="text-sm text-muted-foreground">
                    {status?.message || t('browserUseSettings.runtimeRequiredFallback')}
                  </p>
                </div>

                <Button
                  type="button"
                  size="sm"
                  onClick={() => void installBrowserBinaries()}
                  disabled={isInstalling || status?.installInProgress}
                  className="flex-shrink-0"
                >
                  {isInstalling || status?.installInProgress ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Download className="h-4 w-4" />
                  )}
                  {isInstalling || status?.installInProgress
                    ? t('browserUseSettings.installing')
                    : t('browserUseSettings.installRuntime')}
                </Button>
              </div>
            )}

            <a
              href={BROWSER_USE_GUIDE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline"
            >
              {t('browserUseSettings.guideLink')}
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          </div>
          )}
        </SettingsCard>
      </SettingsSection>
    </div>
  );
}
