import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import { readObjectRecord } from '@/shared/index.js';

async function readCodexRateLimits() {
  let response: unknown;
  try {
    response = await codexAppServer.readRateLimits(AbortSignal.timeout(8_000));
  } catch {
    // API-key logins and older CLIs may have no subscription limits to report.
    return [];
  }
  const result = readObjectRecord(response);
  const byLimitId = readObjectRecord(result?.rateLimitsByLimitId);
  const fallback = readObjectRecord(result?.rateLimits);
  const bucket = readObjectRecord(byLimitId?.codex)
    ?? (fallback?.limitId == null || fallback.limitId === 'codex' ? fallback : null);

  return (['primary', 'secondary'] as const).flatMap((key) => {
    const window = readObjectRecord(bucket?.[key]);
    if (!window || typeof window.usedPercent !== 'number' || !Number.isFinite(window.usedPercent)) {
      return [];
    }

    const minutes = window.windowDurationMins;
    const seconds = window.resetsAt;
    const reset = typeof seconds === 'number' && seconds > 0 ? new Date(seconds * 1000) : null;
    return [{
      key,
      usedPercent: Math.min(100, Math.max(0, window.usedPercent)),
      minutes: typeof minutes === 'number' && Number.isSafeInteger(minutes) && minutes > 0 ? minutes : null,
      resetsAt: reset && Number.isFinite(reset.getTime()) ? reset.toISOString() : null,
    }];
  });
}

let pending: ReturnType<typeof readCodexRateLimits> | null = null;

/** Serves the providers route, sharing concurrent reads without caching one account's limits after a login change. */
export function getCodexRateLimits() {
  pending ??= readCodexRateLimits().finally(() => { pending = null; });
  return pending;
}
