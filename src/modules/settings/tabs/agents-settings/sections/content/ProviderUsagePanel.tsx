import { Loader2, RefreshCw } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useProviderUsage } from '@/modules/settings/hooks/useProviderUsage';
import { Badge, Button } from '@/shared/ui';
import type { AgentProvider, ProviderUsageLimits, ProviderUsageStats, ProviderUsageTokens, ProviderUsageWindow } from '@/shared/types';

type ProviderUsagePanelProps = {
  agent: AgentProvider;
};

const RANGES = [7, 30] as const;

const totalTokens = (entry: ProviderUsageTokens) =>
  entry.inputTokens + entry.outputTokens + entry.cacheReadTokens + entry.cacheCreationTokens;

const barTone = (percent: number) => {
  if (percent >= 90) return 'bg-red-500';
  if (percent >= 70) return 'bg-amber-500';
  return 'bg-emerald-500';
};

function useFormatters() {
  const { i18n } = useTranslation();
  return useMemo(() => {
    const locale = i18n.language || undefined;
    const compact = new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 });
    const integer = new Intl.NumberFormat(locale);
    const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
    const dateTime = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit' });
    const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' });
    const shortDate = new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric', timeZone: 'UTC' });
    return {
      compact: (value: number) => compact.format(value),
      integer: (value: number) => integer.format(value),
      time: (iso: string) => time.format(new Date(iso)),
      shortDate: (date: string) => shortDate.format(new Date(`${date}T00:00:00Z`)),
      currency: (value: number, currency: string | null) => {
        try {
          return new Intl.NumberFormat(locale, { style: 'currency', currency: currency || 'USD' }).format(value);
        } catch {
          return value.toFixed(2);
        }
      },
      /** "in 2 hours" for a near reset, the date and time for a far one. */
      reset: (iso: string) => {
        const diffMs = Date.parse(iso) - Date.now();
        const minutes = Math.round(diffMs / 60_000);
        if (Math.abs(minutes) < 60) return relative.format(minutes, 'minute');
        if (Math.abs(minutes) < 24 * 60) return relative.format(Math.round(minutes / 60), 'hour');
        return dateTime.format(new Date(iso));
      },
    };
  }, [i18n.language]);
}

const NAMED_WINDOWS = new Set(['session', 'weekly', 'weekly_opus', 'weekly_sonnet']);

function windowLabel(t: (key: string, options?: Record<string, unknown>) => string, window: ProviderUsageWindow) {
  if (NAMED_WINDOWS.has(window.id)) return t(`agents.usage.window.${window.id}`);
  if (window.label) return t('agents.usage.window.model', { name: window.label });
  // Codex names its windows primary/secondary; their length says what they are.
  const minutes = window.windowMinutes;
  if (minutes === 300) return t('agents.usage.window.session');
  if (minutes === 10_080) return t('agents.usage.window.weekly');
  if (minutes && minutes % 1440 === 0) return t('agents.usage.window.days', { count: minutes / 1440 });
  if (minutes && minutes % 60 === 0) return t('agents.usage.window.hours', { count: minutes / 60 });
  return window.id;
}

function LimitsSection({ limits }: { limits: ProviderUsageLimits }) {
  const { t } = useTranslation('settings');
  const format = useFormatters();

  if (limits.status !== 'ok') {
    const message = limits.message ?? '';
    const known = ['api_key', 'no_subscription', 'no_chatgpt', 'sdk_unsupported'].includes(message);
    return (
      <p className={`text-sm ${limits.status === 'error' && !known ? 'text-red-600 dark:text-red-400' : 'text-muted-foreground'}`}>
        {known
          ? t(`agents.usage.limitsUnavailable.${message}`)
          : t('agents.usage.limitsError', { error: message })}
      </p>
    );
  }

  if (limits.windows.length === 0 && !limits.extra?.enabled) {
    return <p className="text-sm text-muted-foreground">{t('agents.usage.noLimits')}</p>;
  }

  return (
    <div className="space-y-4">
      {limits.windows.map((window) => (
        <div key={window.id} data-testid={`provider-usage-window-${window.id}`}>
          <div className="mb-1.5 flex items-baseline justify-between gap-3 text-sm">
            <span className="font-medium text-foreground">{windowLabel(t, window)}</span>
            <span className="tabular-nums text-foreground">
              {t('agents.usage.percentUsed', { percent: Math.round(window.percent) })}
            </span>
          </div>
          <div
            className="h-2 overflow-hidden rounded-full bg-muted"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(window.percent)}
            aria-label={windowLabel(t, window)}
          >
            <div className={`h-full rounded-full ${barTone(window.percent)}`} style={{ width: `${Math.max(window.percent, 1)}%` }} />
          </div>
          {window.resetsAt && (
            <div className="mt-1 text-xs text-muted-foreground">
              {t('agents.usage.resets', { when: format.reset(window.resetsAt) })}
            </div>
          )}
        </div>
      ))}

      {limits.extra?.enabled && (
        <div className="text-sm" data-testid="provider-usage-extra">
          <div className="mb-1.5 flex items-baseline justify-between gap-3">
            <span className="font-medium text-foreground">{t('agents.usage.extra')}</span>
            <span className="tabular-nums text-foreground">
              {limits.extra.used !== null && format.currency(limits.extra.used, limits.extra.currency)}
              {limits.extra.limit !== null && ` / ${format.currency(limits.extra.limit, limits.extra.currency)}`}
            </span>
          </div>
          {limits.extra.percent !== null && (
            <div className="h-2 overflow-hidden rounded-full bg-muted">
              <div className={`h-full rounded-full ${barTone(limits.extra.percent)}`} style={{ width: `${Math.max(limits.extra.percent, 1)}%` }} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function StatTile({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div className="rounded-md border border-border/60 bg-background/60 px-3 py-2" title={title}>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-0.5 text-base font-semibold tabular-nums text-foreground">{value}</div>
    </div>
  );
}

function StatsSection({ stats }: { stats: ProviderUsageStats }) {
  const { t } = useTranslation('settings');
  const format = useFormatters();
  const peak = Math.max(1, ...stats.daily.map(totalTokens));
  const { totals } = stats;

  if (totals.requests === 0) {
    return <p className="text-sm text-muted-foreground">{t('agents.usage.noActivity', { count: stats.days })}</p>;
  }

  const tokenDetail = (entry: ProviderUsageTokens) => [
    `${t('agents.usage.tokens.input')}: ${format.integer(entry.inputTokens)}`,
    `${t('agents.usage.tokens.output')}: ${format.integer(entry.outputTokens)}`,
    `${t('agents.usage.tokens.cacheRead')}: ${format.integer(entry.cacheReadTokens)}`,
    `${t('agents.usage.tokens.cacheCreation')}: ${format.integer(entry.cacheCreationTokens)}`,
  ].join('\n');

  // Label every day for a week, about every fifth day for a month.
  const labelEvery = stats.daily.length > 10 ? Math.ceil(stats.daily.length / 6) : 1;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <StatTile label={t('agents.usage.stat.requests')} value={format.compact(totals.requests)} title={format.integer(totals.requests)} />
        <StatTile label={t('agents.usage.stat.sessions')} value={format.compact(totals.sessions)} />
        <StatTile label={t('agents.usage.stat.output')} value={format.compact(totals.outputTokens)} title={format.integer(totals.outputTokens)} />
        <StatTile label={t('agents.usage.stat.total')} value={format.compact(totalTokens(totals))} title={tokenDetail(totals)} />
      </div>

      <div>
        <div className="mb-1 text-xs text-muted-foreground">{t('agents.usage.dailyTokens')}</div>
        <div className="flex h-24 items-end gap-1" data-testid="provider-usage-daily">
          {stats.daily.map((day) => {
            const value = totalTokens(day);
            return (
              <div
                key={day.date}
                className="flex h-full flex-1 items-end"
                title={`${day.date}\n${t('agents.usage.stat.requests')}: ${format.integer(day.requests)}\n${tokenDetail(day)}`}
              >
                <div
                  className={`w-full rounded-t-sm ${value > 0 ? 'bg-primary/70 hover:bg-primary' : 'bg-muted'}`}
                  style={{ height: value > 0 ? `${Math.max(4, (value / peak) * 100)}%` : '2px' }}
                />
              </div>
            );
          })}
        </div>
        <div className="mt-1 flex gap-1 text-[10px] text-muted-foreground">
          {stats.daily.map((day, index) => (
            <div key={day.date} className="flex-1 truncate text-center">
              {(index % labelEvery === 0 || index === stats.daily.length - 1) ? format.shortDate(day.date) : ''}
            </div>
          ))}
        </div>
      </div>

      {stats.models.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground">
                <th className="py-1 pr-3 font-normal">{t('agents.usage.model')}</th>
                <th className="py-1 pr-3 text-right font-normal">{t('agents.usage.stat.requests')}</th>
                <th className="py-1 pr-3 text-right font-normal">{t('agents.usage.tokens.output')}</th>
                <th className="py-1 text-right font-normal">{t('agents.usage.stat.total')}</th>
              </tr>
            </thead>
            <tbody>
              {stats.models.map((model) => (
                <tr key={model.model} className="border-t border-border/50" title={tokenDetail(model)}>
                  <td className="break-all py-1.5 pr-3 font-mono text-xs text-foreground">{model.model}</td>
                  <td className="py-1.5 pr-3 text-right tabular-nums text-foreground">{format.integer(model.requests)}</td>
                  <td className="py-1.5 pr-3 text-right tabular-nums text-foreground">{format.compact(model.outputTokens)}</td>
                  <td className="py-1.5 text-right tabular-nums text-foreground">{format.compact(totalTokens(model))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="text-xs text-muted-foreground">{t('agents.usage.statsNote')}</p>
    </div>
  );
}

/**
 * Rendered by AccountContent under the account card for providers whose usage
 * the server can read (Claude, Codex): the plan, the provider's rate-limit
 * windows with their reset times, and token statistics from this host's
 * transcripts over the last 7 or 30 days.
 */
export default function ProviderUsagePanel({ agent }: ProviderUsagePanelProps) {
  const { t } = useTranslation('settings');
  const format = useFormatters();
  const [days, setDays] = useState<number>(7);
  const { usage, loading, error, refresh } = useProviderUsage(agent, days);

  if (usage && !usage.supported) return null;

  return (
    <div className="rounded-lg border border-border bg-card p-4" data-testid="provider-usage">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h4 className="font-medium text-foreground">{t('agents.usage.title')}</h4>
          {usage?.plan && <Badge variant="secondary">{usage.plan}</Badge>}
        </div>
        <div className="flex items-center gap-2">
          {usage?.limits?.fetchedAt && (
            <span className="text-xs text-muted-foreground">
              {t('agents.usage.updatedAt', { time: format.time(usage.limits.fetchedAt) })}
            </span>
          )}
          <Button variant="ghost" size="sm" onClick={() => void refresh()} disabled={loading} aria-label={t('agents.usage.refresh')}>
            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
          </Button>
        </div>
      </div>

      {/* A failed refresh keeps the last data on screen, so the error is shown beside it. */}
      {error && (
        <p className="mb-3 text-sm text-red-600 dark:text-red-400">{t('agents.usage.loadFailed', { error })}</p>
      )}
      {!usage && !error && (
        <p className="text-sm text-muted-foreground">{t('agents.usage.loading')}</p>
      )}

      {usage?.limits && (
        <section className="space-y-3">
          <h5 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('agents.usage.limitsTitle')}</h5>
          <LimitsSection limits={usage.limits} />
        </section>
      )}

      {usage && (
        <section className="mt-6 space-y-3 border-t border-border/50 pt-4">
          <div className="flex items-center justify-between gap-2">
            <h5 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('agents.usage.statsTitle')}</h5>
            <div className="flex rounded-md border border-border/60 p-0.5" role="group" aria-label={t('agents.usage.range')}>
              {RANGES.map((range) => (
                <button
                  key={range}
                  type="button"
                  onClick={() => setDays(range)}
                  aria-pressed={days === range}
                  className={`rounded px-2 py-0.5 text-xs ${days === range ? 'bg-muted font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
                >
                  {t('agents.usage.lastDays', { count: range })}
                </button>
              ))}
            </div>
          </div>
          {/* Statistics of another range (the new one is still loading or failed) are not shown under this one. */}
          {usage.stats && usage.stats.days === days
            ? <StatsSection stats={usage.stats} />
            : (
              <p className="text-sm text-muted-foreground">
                {usage.stats && loading ? t('agents.usage.loading') : t('agents.usage.statsUnavailable')}
              </p>
            )}
        </section>
      )}
    </div>
  );
}
