import assert from 'node:assert/strict';
import test from 'node:test';

import type { ModelInfo } from '@anthropic-ai/claude-agent-sdk';

import {
  CLAUDE_PREDEFINED_MODELS,
  ClaudeProviderModels,
} from '@/modules/providers/list/claude/claude-models.provider.js';

test('Claude discovery maps future aliases, exact IDs and reported effort levels', async () => {
  const models: ModelInfo[] = [
    { value: 'default', displayName: 'Default', description: 'Recommended' },
    { value: 'future', displayName: 'Future', description: 'New model', resolvedModel: 'claude-future-7', supportsEffort: true, supportedEffortLevels: ['low', 'xhigh'] },
    { value: 'no-effort', displayName: 'No effort', description: '', supportsEffort: false, supportedEffortLevels: ['high'] },
    { value: 'future', displayName: 'Duplicate', description: '' },
  ];
  const adapter = new ClaudeProviderModels({ readBedrockTarget: async () => null, readCliModels: async () => models });
  const catalog = await adapter.getSupportedModels();
  assert.equal(catalog.DEFAULT, 'default');
  assert.deepEqual(catalog.OPTIONS.map((option) => option.value), ['default', 'future', 'no-effort', 'claude-future-7']);
  assert.deepEqual(catalog.OPTIONS[1].effort, { values: [{ value: 'low' }, { value: 'xhigh' }] });
  assert.equal(catalog.OPTIONS[2].effort, undefined);
  assert.deepEqual(catalog.OPTIONS[3].effort, catalog.OPTIONS[1].effort);
});

test('Claude discovery coalesces reads, retries on expiry and keeps the last good catalog', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  let calls = 0;
  const adapter = new ClaudeProviderModels({
    readBedrockTarget: async () => null,
    readCliModels: async () => {
      calls += 1;
      if (calls === 2) return [];
      return [{ value: 'model-' + calls, displayName: 'Model', description: '' }];
    },
  });
  const [first, concurrent] = await Promise.all([adapter.getSupportedModels(), adapter.getSupportedModels()]);
  assert.equal(first, concurrent);
  assert.equal(first.DEFAULT, 'model-1');
  assert.equal(await adapter.getSupportedModels(), first);
  assert.equal(calls, 1);
  t.mock.timers.tick(60_001);
  assert.equal(await adapter.getSupportedModels(), first);
  assert.equal(calls, 2);
  assert.equal((await adapter.refreshSupportedModels()).DEFAULT, 'model-3');
  assert.equal(calls, 3);
});

test('Claude discovery falls back to its bundled catalog before the first success', async () => {
  const adapter = new ClaudeProviderModels({
    readBedrockTarget: async () => null,
    readCliModels: async () => { throw new Error('CLI unavailable'); },
  });
  assert.equal(await adapter.getSupportedModels(), CLAUDE_PREDEFINED_MODELS);
});
