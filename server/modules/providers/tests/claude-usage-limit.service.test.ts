import assert from 'node:assert/strict';
import test from 'node:test';

import { claudeUsageLimitService } from '@/modules/providers/services/claude-usage-limit.service.js';

test('a rate_limit_event decides whether the account is past its plan limit', () => {
  claudeUsageLimitService.record({ status: 'allowed', isUsingOverage: true });
  assert.equal(claudeUsageLimitService.isPastPlanLimit(), true, 'running on usage credits');

  claudeUsageLimitService.record({ status: 'allowed', isUsingOverage: false });
  assert.equal(claudeUsageLimitService.isPastPlanLimit(), false);

  claudeUsageLimitService.record({ status: 'rejected' });
  assert.equal(claudeUsageLimitService.isPastPlanLimit(), true, 'limited');

  claudeUsageLimitService.record(null);
  assert.equal(claudeUsageLimitService.isPastPlanLimit(), true, 'an unreadable event changes nothing');

  claudeUsageLimitService.record({ status: 'allowed_warning', isUsingOverage: false });
  assert.equal(claudeUsageLimitService.isPastPlanLimit(), false, 'near the limit is still within it');
});
