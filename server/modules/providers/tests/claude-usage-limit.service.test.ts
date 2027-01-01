import assert from 'node:assert/strict';
import test from 'node:test';

import { claudeUsageLimitService } from '@/modules/providers/services/claude-usage-limit.service.js';

test('a report carries both windows, in milliseconds, to its listeners', () => {
  const reports: unknown[] = [];
  const unsubscribe = claudeUsageLimitService.onReport((report) => { reports.push(report); });
  // As Claude Code 2.1.352 sends it.
  claudeUsageLimitService.record({
    status: 'allowed',
    resetsAt: 1798284000,
    rateLimitType: 'five_hour',
    overageStatus: 'rejected',
    isUsingOverage: false,
    unifiedWindows: {
      five_hour: { utilization: 0.02, resetsAt: 1798284000, status: 'allowed' },
      seven_day: { utilization: 0.52, resetsAt: 1798448400, status: 'allowed' },
    },
  });
  // Without the windows, the top-level fields tell about the limit they name.
  claudeUsageLimitService.record({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1798284000 });
  claudeUsageLimitService.record({ status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.9, resetsAt: 1798448400 });
  claudeUsageLimitService.record({ status: 'rejected', rateLimitType: 'seven_day', resetsAt: 1798448400 });
  unsubscribe();
  claudeUsageLimitService.record({ status: 'allowed' });

  assert.deepEqual(reports, [
    { fiveHourUsed: 0.02, fiveHourResetsAt: 1798284000000, weeklyUsed: 0.52, creditsCoverOverage: false },
    { fiveHourUsed: 1, fiveHourResetsAt: 1798284000000, weeklyUsed: null, creditsCoverOverage: false },
    { fiveHourUsed: null, fiveHourResetsAt: null, weeklyUsed: 0.9, creditsCoverOverage: false },
    { fiveHourUsed: null, fiveHourResetsAt: null, weeklyUsed: 1, creditsCoverOverage: false },
  ]);
});
