import { useCallback, useEffect, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { AgentProvider, ProviderUsage } from '@/shared/types';

type ProviderUsageResponse = { data: ProviderUsage };

/**
 * Used by ProviderUsagePanel (settings account view) to load one provider's
 * plan, rate-limit windows and local token statistics for the last `days`
 * days. `refresh()` asks the server to read the limits again instead of
 * serving its short cache. Mount once per provider and signed-in account.
 */
export function useProviderUsage(provider: AgentProvider, days: number) {
  const [usage, setUsage] = useState<ProviderUsage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);

  const load = useCallback(async (refresh: boolean) => {
    const request = ++requestRef.current;
    setLoading(true);
    try {
      const response = await api.providers.usage(provider, {
        days,
        tz: -new Date().getTimezoneOffset(),
        refresh,
      });
      const payload = await readApiJson<ProviderUsageResponse>(response);
      if (request !== requestRef.current) return;
      setUsage(payload.data);
      setError(null);
    } catch (loadError) {
      if (request !== requestRef.current) return;
      setError(loadError instanceof Error ? loadError.message : String(loadError));
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, [provider, days]);

  useEffect(() => {
    void load(false);
    return () => {
      // Drop the answer of a request made for another provider or range.
      requestRef.current += 1;
    };
  }, [load]);

  const refresh = useCallback(() => load(true), [load]);

  return { usage, loading, error, refresh };
}
