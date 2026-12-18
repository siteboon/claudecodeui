/**
 * Whether the Claude account is past its plan's included usage, as the newest
 * `rate_limit_event` of any Claude run reported it. Past that point Claude Code
 * drops the main conversation to the five-minute prompt cache
 * (https://code.claude.com/docs/en/prompt-caching), which changes what is
 * worth doing before the cache expires. Kept in memory: until a run reports,
 * nothing is known.
 */
let pastPlanLimit = false;

/**
 * Used by the Claude runtime (records every `rate_limit_event` it sees) and by
 * the idle-compaction module (skips compaction while past the limit, when the
 * cache is too short-lived for it to help).
 */
export const claudeUsageLimitService = {
  /** Records the `rate_limit_info` of a `rate_limit_event`. */
  record(info: unknown): void {
    if (!info || typeof info !== 'object') return;
    const { status, isUsingOverage } = info as { status?: unknown; isUsingOverage?: unknown };
    pastPlanLimit = isUsingOverage === true || status === 'rejected';
  },

  /** True when the last report said the account is past its plan's usage. */
  isPastPlanLimit(): boolean {
    return pastPlanLimit;
  },
};
