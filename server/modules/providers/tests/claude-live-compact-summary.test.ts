import assert from 'node:assert/strict';
import test from 'node:test';

import { isLiveCompactSummary } from '@/modules/providers/list/claude/claude-runtime.provider.js';

const SUMMARY = 'This session is being continued from a previous conversation that ran out of context.';

test('the summary streamed after a compaction is recognized', () => {
  assert.equal(isLiveCompactSummary({
    type: 'user',
    parent_tool_use_id: null,
    uuid: 'a947c374',
    isReplay: false,
    isSynthetic: true,
    message: { role: 'user', content: SUMMARY },
  }), true);
});

test('a user who types the same words is not a summary', () => {
  assert.equal(isLiveCompactSummary({ type: 'user', message: { role: 'user', content: SUMMARY } }), false);
});

test('other synthetic user messages are kept as they are', () => {
  assert.equal(isLiveCompactSummary({ type: 'user', isSynthetic: true, message: { role: 'user', content: 'Continue.' } }), false);
  assert.equal(
    isLiveCompactSummary({ type: 'user', isSynthetic: true, parent_tool_use_id: 'toolu_1', message: { role: 'user', content: SUMMARY } }),
    false,
  );
});
