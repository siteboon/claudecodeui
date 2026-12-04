import { api, readApiJson } from '@/shared/api';
import type { ProviderUsage } from '@/shared/types';

export type PluginProviderUsageResult = { ok: true; usage: ProviderUsage } | { ok: false; error: string };

/**
 * What plugin UIs get as `getProviderUsage(provider, { days })` on their host API: the same reading as the settings
 * usage panel (plan, rate-limit windows and local token statistics), under the signed-in user. Plugins share the
 * server's limits cache and cannot force a fresh read, so a plugin polling it never makes the provider's CLI ask for
 * the limits more often than the panel does. Like the other host actions, failures come back as results, never as
 * rejections, and nothing is retried.
 */
export async function getPluginProviderUsage(
  provider: string,
  options: { days?: number } = {},
): Promise<PluginProviderUsageResult> {
  if (typeof provider !== 'string' || !provider) return { ok: false, error: 'provider is required' };
  const days = typeof options.days === 'number' && Number.isFinite(options.days) ? options.days : 7;
  try {
    const response = await api.providers.usage(provider, { days, tz: -new Date().getTimezoneOffset() });
    const payload = await readApiJson<{ data: ProviderUsage }>(response);
    return { ok: true, usage: payload.data };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Request failed' };
  }
}
