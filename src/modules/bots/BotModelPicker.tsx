import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api, readApiJson } from '@/shared/api';
import { DEFAULT_EFFORT_VALUE } from '@/shared/constants';
import type { BotModelChoice, LLMProvider, ProviderModelsDefinition } from '@/shared/types';

type Props = BotModelChoice & {
  provider: LLMProvider;
  onChange: (selection: BotModelChoice) => void;
};

const SELECT = 'h-9 w-full min-w-0 rounded-md border border-input bg-background px-2 text-sm font-normal disabled:opacity-60';

/** Bot settings and side chats use the same model catalog as the composer. Remount on provider change. */
export function BotModelPicker({ provider, model, effort, onChange }: Props) {
  const { t } = useTranslation('sidebar', { keyPrefix: 'bots' });
  // Only the selected agent's catalog is needed while the dialog is open.
  const [catalog, setCatalog] = useState<ProviderModelsDefinition | null>(null);
  // Keep the provider default usable when a catalog cannot be loaded.
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    void api.providers.models(provider)
      .then((response) => readApiJson<{ data: { models: ProviderModelsDefinition } }>(response))
      .then(({ data }) => { if (active) setCatalog(data.models); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [provider]);

  const selected = catalog?.OPTIONS.find((item) => item.value === model);
  const levels = selected?.effort?.values ?? [];
  return (
    <div className="space-y-1">
      <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_10rem]">
        <label className="min-w-0 space-y-1 text-sm font-medium">
          <span>{t('model')}</span>
          <select value={model} className={SELECT}
            onChange={(e) => onChange({ model: e.target.value, effort: DEFAULT_EFFORT_VALUE })}>
            <option value="">{t('agentDefault')}</option>
            {model && !selected && <option value={model} disabled>{model}</option>}
            {catalog?.OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
          </select>
        </label>
        <label className="min-w-0 space-y-1 text-sm font-medium">
          <span>{t('effort')}</span>
          <select className={SELECT} value={effort} disabled={!levels.length}
            onChange={(e) => onChange({ model, effort: e.target.value })}>
            <option value={DEFAULT_EFFORT_VALUE}>{t('default')}</option>
            {levels.filter((item) => item.value !== DEFAULT_EFFORT_VALUE).map(({ value }) =>
              <option key={value} value={value}>{value}</option>)}
          </select>
        </label>
      </div>
      {failed && <p className="text-xs text-muted-foreground">{t('modelsFailed')}</p>}
      {catalog && model && (!selected || (effort !== DEFAULT_EFFORT_VALUE && !levels.some((item) => item.value === effort))) &&
        <p role="alert" className="text-xs text-destructive">{t('unavailableModel')}</p>}
    </div>
  );
}
