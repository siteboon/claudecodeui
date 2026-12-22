import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CLAUDE_PREDEFINED_MODELS,
  CLAUDE_ULTRACODE_EFFORT,
  ClaudeProviderModels,
  type ClaudeListedModel,
} from '@/modules/providers/list/claude/claude-models.provider.js';
import {
  CODEX_PREDEFINED_MODELS,
  CodexProviderModels,
} from '@/modules/providers/list/codex/codex-models.provider.js';
import { CliModelListing } from '@/modules/providers/shared/models/cli-model-listing.js';

// Claude Code and Codex report the models they offer this install. Their
// adapters add what the built-in catalogs lack, so a new release reaches the
// picker without a CloudCLI release. These tests replace the CLIs with canned
// answers.

const ids = (options: { value: string }[]) => options.map((option) => option.value);

const effortValues = (option: { effort?: { values: { value: string }[] } } | undefined) => (
  option?.effort?.values.map((value) => value.value)
);

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test('a listing is read once, then served from the cache until it is stale', async () => {
  let now = 0;
  let calls = 0;
  const listing = new CliModelListing(async () => [`listing ${++calls}`], { ttlMs: 1_000, now: () => now });

  assert.deepEqual(await listing.read(), ['listing 1']);
  assert.deepEqual(await listing.read(), ['listing 1']);
  assert.equal(calls, 1);

  now = 1_000;
  // Stale: the cached listing is served while a new one is read.
  assert.deepEqual(await listing.read(), ['listing 1']);
  await flush();
  assert.equal(calls, 2);
  assert.deepEqual(await listing.read(), ['listing 2']);
});

test('concurrent reads share one CLI run', async () => {
  let calls = 0;
  const answer = deferred<string[]>();
  const listing = new CliModelListing(() => { calls += 1; return answer.promise; });

  const reads = Promise.all([listing.read(), listing.read(), listing.read()]);
  answer.resolve(['one']);

  assert.deepEqual(await reads, [['one'], ['one'], ['one']]);
  assert.equal(calls, 1);
});

test('a slow first listing lets the built-in catalog stand in, and fills the cache when it ends', async () => {
  const answer = deferred<string[]>();
  const listing = new CliModelListing(() => answer.promise, { firstReadWaitMs: 5 });

  assert.equal(await listing.read(), null);

  answer.resolve(['late']);
  await flush();
  assert.deepEqual(await listing.read(), ['late']);
});

test('a failed listing keeps the last good one and is tried again soon', async () => {
  let now = 0;
  let fail = false;
  let calls = 0;
  const listing = new CliModelListing(
    async () => {
      calls += 1;
      if (fail) throw new Error('CLI failed');
      return [`listing ${calls}`];
    },
    { ttlMs: 1_000, retryMs: 100, now: () => now },
  );

  assert.deepEqual(await listing.read(), ['listing 1']);

  fail = true;
  now = 1_000;
  assert.deepEqual(await listing.refresh(), ['listing 1']);

  // Retried after the short delay, not the full lifetime.
  fail = false;
  now = 1_100;
  assert.deepEqual(await listing.read(), ['listing 1']);
  await flush();
  assert.deepEqual(await listing.read(), ['listing 3']);
});

test('a first listing that fails serves nothing until the retry delay has passed', async () => {
  let now = 0;
  let calls = 0;
  const listing = new CliModelListing(
    async () => { calls += 1; throw new Error('not installed'); },
    { retryMs: 100, now: () => now },
  );

  assert.equal(await listing.read(), null);
  assert.equal(await listing.read(), null);
  assert.equal(calls, 1);

  now = 100;
  assert.equal(await listing.read(), null);
  assert.equal(calls, 2);
});

// What Claude Code 2.1 reported on a Claude Max account, plus releases this
// CloudCLI version does not know yet.
const CLAUDE_LISTED: ClaudeListedModel[] = [
  { value: 'default', resolvedModel: 'claude-opus-5-7', displayName: 'Default (recommended)', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'opus', resolvedModel: 'claude-opus-5-7', displayName: 'Opus 5.7', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'claude-fable-5-2', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'sonnet', resolvedModel: 'claude-sonnet-5-6', displayName: 'Sonnet 5.6', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'haiku', resolvedModel: 'claude-haiku-6', displayName: 'Haiku 6', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'claude-opus-5-6', resolvedModel: 'claude-opus-5-6', displayName: 'Opus 5.6', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'claude-nova-1', displayName: 'Nova 1' },
  { value: 'not a model id!', displayName: 'Junk' },
];

const claudeModels = (listCliModels: () => Promise<ClaudeListedModel[]>) => new ClaudeProviderModels({
  readBedrockTarget: async () => null,
  listCliModels,
});

test('Claude adds the releases Claude Code reports that the built-in catalog lacks, first among the pinned versions', async () => {
  const catalog = await claudeModels(async () => CLAUDE_LISTED).getSupportedModels();

  const firstPinned = ids(CLAUDE_PREDEFINED_MODELS.OPTIONS).indexOf('claude-fable-5-2');
  assert.deepEqual(ids(catalog.OPTIONS), [
    ...ids(CLAUDE_PREDEFINED_MODELS.OPTIONS).slice(0, firstPinned),
    // `opus` resolves to a release with no row yet; `haiku` too; a release listed
    // under its own id; one listed without effort levels.
    'claude-opus-5-7',
    'claude-haiku-6',
    'claude-nova-1',
    ...ids(CLAUDE_PREDEFINED_MODELS.OPTIONS).slice(firstPinned),
  ]);
  assert.equal(catalog.DEFAULT, CLAUDE_PREDEFINED_MODELS.DEFAULT);

  // Built-in rows are left exactly as they are.
  for (const option of CLAUDE_PREDEFINED_MODELS.OPTIONS) {
    assert.equal(catalog.OPTIONS.find((row) => row.value === option.value), option);
  }
});

test('Claude offers a new release with the CLI effort levels, ultracode where the built-in rows have it, and no effort default', async () => {
  const catalog = await claudeModels(async () => CLAUDE_LISTED).getSupportedModels();
  const find = (id: string) => catalog.OPTIONS.find((option) => option.value === id);

  const opus = find('claude-opus-5-7');
  assert.equal(opus?.label, 'Opus 5.7');
  assert.equal(opus?.description, 'Pinned to Opus 5.7.');
  assert.equal(opus?.effort?.default, undefined);
  assert.deepEqual(effortValues(opus), ['low', 'medium', 'high', 'xhigh', 'max', CLAUDE_ULTRACODE_EFFORT]);

  assert.deepEqual(effortValues(find('claude-haiku-6')), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(find('claude-nova-1')?.effort, undefined);
  assert.equal(find('not a model id!'), undefined);
});

test('Claude serves the built-in catalog itself when the CLI reports nothing new, fails, or is not installed', async () => {
  const known = CLAUDE_LISTED.filter((model) => ['claude-fable-5-2', 'claude-opus-5-6'].includes(model.value));
  assert.equal(await claudeModels(async () => known).getSupportedModels(), CLAUDE_PREDEFINED_MODELS);
  assert.equal(await claudeModels(async () => []).getSupportedModels(), CLAUDE_PREDEFINED_MODELS);
  assert.equal(
    await claudeModels(async () => { throw new Error('not signed in'); }).getSupportedModels(),
    CLAUDE_PREDEFINED_MODELS,
  );
});

test('Claude lists again on an explicit refresh', async () => {
  let listed: ClaudeListedModel[] = [];
  const models = claudeModels(async () => listed);
  assert.equal(await models.getSupportedModels(), CLAUDE_PREDEFINED_MODELS);

  listed = CLAUDE_LISTED;
  const refreshed = await models.refreshSupportedModels();
  assert.ok(ids(refreshed.OPTIONS).includes('claude-opus-5-7'));
});

const codexModel = (slug: string, extra: Record<string, unknown> = {}) => ({
  slug,
  display_name: slug.toUpperCase(),
  visibility: 'list',
  ...extra,
});

// `codex debug models` signed in to ChatGPT: OpenAI's catalog for the account,
// newest first, with models the bundled CLI does not know.
const CODEX_CLI_CATALOG = {
  models: [
    codexModel('gpt-6.3-astra', {
      display_name: 'GPT-6.3-Astra',
      description: 'Latest frontier model.',
      default_reasoning_level: 'medium',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'ultra' }],
    }),
    codexModel('gpt-6.2-sol', { display_name: 'GPT-6.2-Sol', default_reasoning_level: 'none-of-these' }),
    codexModel('gpt-6.1-terra'),
    codexModel('gpt-6.1-sol'),
    codexModel('gpt-6-astra'),
    codexModel('codex-auto-review', { visibility: 'hide' }),
    codexModel('gpt-6-sol'),
    codexModel('gpt-5.4-mini'),
  ],
};

const codexModels = (readCliCatalog: () => Promise<unknown>) => new CodexProviderModels({
  readBedrockTarget: async () => null,
  readCliCatalog,
});

test('Codex adds the models the CLI lists that the built-in catalog lacks, where the CLI lists them', async () => {
  const catalog = await codexModels(async () => CODEX_CLI_CATALOG).getSupportedModels();
  const builtIn = ids(CODEX_PREDEFINED_MODELS.OPTIONS);

  // The models the CLI lists first stay first; one it lists after every
  // built-in model goes last. Hidden models are left out.
  assert.deepEqual(ids(catalog.OPTIONS), ['gpt-6.3-astra', 'gpt-6.2-sol', ...builtIn, 'gpt-5.4-mini']);
  assert.equal(catalog.DEFAULT, CODEX_PREDEFINED_MODELS.DEFAULT);

  for (const option of CODEX_PREDEFINED_MODELS.OPTIONS) {
    assert.equal(catalog.OPTIONS.find((row) => row.value === option.value), option);
  }
});

test('Codex offers a new model with the CLI label, description and effort levels', async () => {
  const catalog = await codexModels(async () => CODEX_CLI_CATALOG).getSupportedModels();
  const astra = catalog.OPTIONS.find((option) => option.value === 'gpt-6.3-astra');

  assert.equal(astra?.label, 'GPT-6.3 Astra');
  assert.equal(astra?.description, 'Latest frontier model.');
  assert.deepEqual(astra?.effort, {
    default: 'medium',
    values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'ultra' }],
  });

  const sol = catalog.OPTIONS.find((option) => option.value === 'gpt-6.2-sol');
  assert.equal(sol?.label, 'GPT-6.2 Sol');
  assert.equal(sol?.effort, undefined);
});

test('Codex serves the built-in catalog itself when the CLI lists nothing new or cannot list', async () => {
  const onlyKnown = { models: CODEX_CLI_CATALOG.models.filter((model) => model.slug === 'gpt-6-sol') };
  assert.equal(await codexModels(async () => onlyKnown).getSupportedModels(), CODEX_PREDEFINED_MODELS);
  assert.equal(await codexModels(async () => 'not json').getSupportedModels(), CODEX_PREDEFINED_MODELS);
  assert.equal(
    await codexModels(async () => { throw new Error('The Codex CLI is not installed.'); }).getSupportedModels(),
    CODEX_PREDEFINED_MODELS,
  );
});

test('Codex puts a model the CLI lists between two built-in models in front of the later one', async () => {
  const catalog = await codexModels(async () => ({
    models: [codexModel('gpt-6-sol'), codexModel('gpt-6-sol-mini'), codexModel('gpt-6-luna')],
  })).getSupportedModels();

  const builtIn = ids(CODEX_PREDEFINED_MODELS.OPTIONS);
  const expected = [...builtIn];
  expected.splice(expected.indexOf('gpt-6-luna'), 0, 'gpt-6-sol-mini');
  assert.deepEqual(ids(catalog.OPTIONS), expected);
});
