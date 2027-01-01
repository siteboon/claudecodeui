import type { ClaudeUsageReport } from '@/shared/types.js';

const reportListeners = new Set<(report: ClaudeUsageReport) => void>();

const asRecord = (value: unknown): Record<string, unknown> =>
  (value && typeof value === 'object' ? value as Record<string, unknown> : {});
const asNumber = (value: unknown): number | null =>
  (typeof value === 'number' && Number.isFinite(value) ? value : null);

/**
 * Reads the windows out of a `rate_limit_info`. `unifiedWindows` states both
 * windows on every event (not in the SDK's typings); the top-level fields only
 * describe the one named by `rateLimitType`, so they are the fallback.
 */
function readReport(info: Record<string, unknown>): ClaudeUsageReport {
  const windows = asRecord(info.unifiedWindows);
  const fiveHour = asRecord(windows.five_hour);
  const isFiveHour = info.rateLimitType === 'five_hour';
  const isWeekly = info.rateLimitType === 'seven_day';
  const resetsAt = asNumber(fiveHour.resetsAt) ?? (isFiveHour ? asNumber(info.resetsAt) : null);
  return {
    fiveHourUsed: isFiveHour && info.status === 'rejected'
      ? 1
      : asNumber(fiveHour.utilization) ?? (isFiveHour ? asNumber(info.utilization) : null),
    fiveHourResetsAt: resetsAt === null ? null : resetsAt * 1000,
    weeklyUsed: isWeekly && info.status === 'rejected'
      ? 1
      : asNumber(asRecord(windows.seven_day).utilization) ?? (isWeekly ? asNumber(info.utilization) : null),
    creditsCoverOverage: info.isUsingOverage === true
      || info.overageStatus === 'allowed'
      || info.overageStatus === 'allowed_warning',
  };
}

/**
 * The account's plan limits as Claude Code reports them during a run.
 *
 * Used by the Claude runtime, which records every `rate_limit_event` it sees,
 * and by the usage-limit-pause module, which stops work shortly before the
 * five-hour limit.
 */
export const claudeUsageLimitService = {
  /** Records the `rate_limit_info` of a `rate_limit_event`. */
  record(info: unknown): void {
    if (!info || typeof info !== 'object') return;
    const report = readReport(info as Record<string, unknown>);
    for (const listener of reportListeners) {
      try {
        listener(report);
      } catch (error) {
        // The run that carried the event must not fail over a listener.
        console.error('[ClaudeUsageLimit] report listener failed', error);
      }
    }
  },

  /** Calls `listener` with every report; returns the unsubscribe function. */
  onReport(listener: (report: ClaudeUsageReport) => void): () => void {
    reportListeners.add(listener);
    return () => { reportListeners.delete(listener); };
  },
};
