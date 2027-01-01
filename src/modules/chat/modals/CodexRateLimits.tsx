import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api, readApiJson } from '@/shared/api';

type RateLimitWindow = {
  key: 'primary' | 'secondary';
  usedPercent: number;
  minutes: number | null;
  resetsAt: string | null;
};

/** Used by the chat token usage modal to show the Codex account's subscription limits. */
export default function CodexRateLimits() {
  const { t, i18n } = useTranslation('chat');
  // Null distinguishes a request in flight from an account without limits.
  const [windows, setWindows] = useState<RateLimitWindow[] | null>(null);

  useEffect(() => {
    const request = new AbortController();
    api.providers.codexRateLimits({ signal: request.signal })
      .then(readApiJson<{ data: { windows: RateLimitWindow[] } }>)
      .then(({ data }) => {
        if (!request.signal.aborted) setWindows(data.windows);
      })
      .catch(() => {
        if (!request.signal.aborted) setWindows([]);
      });
    return () => request.abort();
  }, []);

  const title = t('codex.rateLimits.title');
  const locale = i18n.resolvedLanguage;
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });

  return (
    <section aria-label={title} className="space-y-3 rounded-2xl border border-border/70 bg-background/75 p-4">
      <h3 className="text-sm font-semibold">{title}</h3>
      {windows === null && <p role="status" className="text-sm text-muted-foreground">{t('codex.rateLimits.loading')}</p>}
      {windows?.length === 0 && <p role="status" className="text-sm text-muted-foreground">{t('codex.rateLimits.unavailable')}</p>}
      {windows?.map(({ key, minutes, resetsAt, usedPercent }) => {
        let label = t(`codex.rateLimits.${key}`);
        if (minutes !== null) {
          if (minutes % 1440 === 0) {
            label = t('codex.rateLimits.days', { count: minutes / 1440 });
          } else if (minutes % 60 === 0) {
            label = t('codex.rateLimits.hours', { count: minutes / 60 });
          } else {
            label = t('codex.rateLimits.minutes', { count: minutes });
          }
        }

        return (
          <div key={key} className="space-y-1">
            <div className="flex items-center justify-between gap-2 text-sm">
              <span>{label}</span>
              <span className="tabular-nums">{percent.format(usedPercent / 100)}</span>
            </div>
            <progress aria-label={label} value={usedPercent} max={100} className="block h-2 w-full accent-primary" />
            {resetsAt && (
              <time dateTime={resetsAt} className="text-xs text-muted-foreground">
                {t('codex.rateLimits.resetsAt', { date: date.format(new Date(resetsAt)) })}
              </time>
            )}
          </div>
        );
      })}
    </section>
  );
}
