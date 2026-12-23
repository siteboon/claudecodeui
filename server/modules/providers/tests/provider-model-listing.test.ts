import assert from 'node:assert/strict';
import test from 'node:test';

import type { ModelInfo } from '@anthropic-ai/claude-agent-sdk';

import {
  CLAUDE_PREDEFINED_MODELS,
  ClaudeProviderModels,
  mergeClaudeModelCatalog,
} from '@/modules/providers/list/claude/claude-models.provider.js';
import {
  CODEX_PREDEFINED_MODELS,
  CodexProviderModels,
  parseCodexModelCatalog,
} from '@/modules/providers/list/codex/codex-models.provider.js';

const codexCatalog = JSON.stringify({
  models: [
    { slug: 'gpt-b', display_name: 'GPT B', priority: 2, visibility: 'list', default_reasoning_level: 'medium',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }] },
    { slug: 'gpt-hidden', display_name: 'Hidden', priority: 0, visibility: 'hide' },
    { slug: 'gpt-a', display_name: 'GPT A', description: 'Top', priority: 1, visibility: 'list',
      default_reasoning_level: 'nope', supported_reasoning_levels: [{ effort: 'high' }] },
    { slug: 'bad slug', priority: 3, visibility: 'list' },
    { display_name: 'No slug', visibility: 'list' },
  ],
});

test('parseCodexModelCatalog keeps listed models in priority order with their reasoning levels', () => {
  assert.deepEqual(parseCodexModelCatalog(codexCatalog), [
    { value: 'gpt-a', label: 'GPT A', description: 'Top', effort: { values: [{ value: 'high' }] } },
    { value: 'gpt-b', label: 'GPT B', effort: { default: 'medium', values: [{ value: 'low' }, { value: 'medium' }] } },
  ]);
  assert.throws(() => parseCodexModelCatalog('not json'));
});

test('CodexProviderModels serves the CLI catalog, keeping the curated default while it is listed', async () => {
  const listed = parseCodexModelCatalog(codexCatalog);
  const models = new CodexProviderModels(async () => listed);
  const catalog = await models.getSupportedModels();
  assert.deepEqual(catalog.OPTIONS.map((o) => o.value), ['gpt-a', 'gpt-b']);
  assert.equal(catalog.DEFAULT, 'gpt-a');

  const withCurated = new CodexProviderModels(async () => [...listed, { value: CODEX_PREDEFINED_MODELS.DEFAULT, label: 'x' }]);
  assert.equal((await withCurated.getSupportedModels()).DEFAULT, CODEX_PREDEFINED_MODELS.DEFAULT);
});

test('CodexProviderModels falls back to the curated catalog when the CLI cannot be read', async () => {
  const models = new CodexProviderModels(async () => { throw new Error('no codex'); });
  assert.equal(await models.getSupportedModels(), CODEX_PREDEFINED_MODELS);
});

const info = (value: string, extra: Partial<ModelInfo> = {}): ModelInfo => ({ value, displayName: value, description: '', ...extra });

test('mergeClaudeModelCatalog appends only models the curated catalog does not know', () => {
  assert.equal(mergeClaudeModelCatalog([info('opus'), info('claude-opus-5-5')]), CLAUDE_PREDEFINED_MODELS);
  const merged = mergeClaudeModelCatalog([
    info('opus'),
    info('claude-opus-6', { displayName: 'Opus 6', description: 'New', supportsEffort: true, supportedEffortLevels: ['low', 'high', 'max'] }),
    info('claude-legacy', { supportsEffort: false }),
    info('bad id'),
    info('claude-opus-6'),
  ]);
  assert.deepEqual(merged.OPTIONS.slice(0, CLAUDE_PREDEFINED_MODELS.OPTIONS.length), CLAUDE_PREDEFINED_MODELS.OPTIONS);
  assert.deepEqual(merged.OPTIONS.slice(CLAUDE_PREDEFINED_MODELS.OPTIONS.length), [
    { value: 'claude-opus-6', label: 'Opus 6', description: 'New',
      effort: { default: 'high', values: [{ value: 'low' }, { value: 'high' }, { value: 'max' }] } },
    { value: 'claude-legacy', label: 'claude-legacy' },
  ]);
  assert.equal(merged.DEFAULT, CLAUDE_PREDEFINED_MODELS.DEFAULT);
});

test('ClaudeProviderModels falls back to the curated catalog when the SDK query fails', async () => {
  const models = new ClaudeProviderModels(async () => { throw new Error('no claude'); });
  assert.equal(await models.getSupportedModels(), CLAUDE_PREDEFINED_MODELS);
  const listed = new ClaudeProviderModels(async () => [info('claude-opus-6')]);
  assert.ok((await listed.getSupportedModels()).OPTIONS.some((o) => o.value === 'claude-opus-6'));
});
