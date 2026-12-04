/**
 * Plan rate-limit windows seen in the `rate_limit_event` messages Claude Code
 * emits during chats. The runtime records them here as they stream past, and
 * the usage service lays them over its last full read, so the settings page
 * stays current while the user is chatting without asking Claude again.
 *
 * Kept free of other app imports: the runtime and the usage service both use
 * it, and either importing the other would close an import cycle.
 */

export type ObservedClaudeWindow = {
  id: string;
  /** 0-100. */
  percent: number;
  resetsAt: string | null;
  /** When the event arrived (ms). */
  observedAt: number;
};

/** SDK window names to the ids the usage panel labels. Others (overage, …) are not plan windows it shows. */
const WINDOW_IDS: Record<string, string> = {
  five_hour: 'session',
  seven_day: 'weekly',
  seven_day_opus: 'weekly_opus',
  seven_day_sonnet: 'weekly_sonnet',
};

const observed = new Map<string, ObservedClaudeWindow>();

const readNumber = (value: unknown): number | null => (
  typeof value === 'number' && Number.isFinite(value) ? value : null
);

const record = (name: unknown, utilization: unknown, resetsAt: unknown, now: number) => {
  const id = typeof name === 'string' ? WINDOW_IDS[name] : undefined;
  const fraction = readNumber(utilization);
  if (!id || fraction === null) return;
  const resetSeconds = readNumber(resetsAt);
  observed.set(id, {
    id,
    // Events report a fraction of the window (above 1 once past the limit).
    percent: Math.max(0, Math.min(100, fraction * 100)),
    resetsAt: resetSeconds === null ? null : new Date(resetSeconds * 1000).toISOString(),
    observedAt: now,
  });
};

export const claudeRateLimits = {
  /**
   * Records the windows in one `rate_limit_event`'s `rate_limit_info`: the
   * currently limiting window at the top level and, from newer CLIs, every
   * window in `unifiedWindows`.
   */
  recordEvent(info: unknown, now = Date.now()): void {
    if (!info || typeof info !== 'object') return;
    const data = info as Record<string, unknown>;
    record(data.rateLimitType, data.utilization, data.resetsAt, now);
    const windows = data.unifiedWindows;
    if (windows && typeof windows === 'object') {
      for (const [name, window] of Object.entries(windows as Record<string, unknown>)) {
        if (window && typeof window === 'object') {
          const value = window as Record<string, unknown>;
          record(name, value.utilization, value.resetsAt, now);
        }
      }
    }
  },

  /**
   * Windows observed at or after `since` (ms). Inclusive, so an event recorded
   * in the same millisecond a read started is not lost behind that read.
   */
  observedSince(since: number): ObservedClaudeWindow[] {
    return [...observed.values()].filter((window) => window.observedAt >= since);
  },

  /** For tests. */
  clear(): void {
    observed.clear();
  },
};
