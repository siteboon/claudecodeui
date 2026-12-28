import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

import type { query } from '@anthropic-ai/claude-agent-sdk';

import { appConfigDb, closeConnection, initializeDatabase } from '@/modules/database/index.js';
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
import { ClaudeProvider } from '@/modules/providers/list/claude/claude.provider.js';
import { CodexProvider } from '@/modules/providers/list/codex/codex.provider.js';
import { CliModelListing, createCliModelListingStore } from '@/modules/providers/shared/models/cli-model-listing.js';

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

test('once the first wait has run out, no read waits for the CLI again', async () => {
  let now = 0;
  let calls = 0;
  let answer = deferred<string[]>();
  const listing = new CliModelListing(
    () => { calls += 1; return answer.promise; },
    { firstReadWaitMs: 5, retryMs: 100, now: () => now },
  );
  assert.equal(await listing.read(), null);

  // Resolves without a timer: ahead of a setImmediate queued before it.
  const isImmediate = async () => {
    const first = await Promise.race([listing.read().then(() => 'read'), flush().then(() => 'later')]);
    return first === 'read';
  };
  assert.equal(await isImmediate(), true);
  assert.equal(calls, 1);

  // Nor after the hanging run failed and the next one hangs too.
  answer.reject(new Error('timed out'));
  await flush();
  answer = deferred<string[]>();
  now = 100;
  assert.equal(await isImmediate(), true);
  assert.equal(calls, 2);

  answer.resolve(['late']);
  await flush();
  assert.deepEqual(await listing.read(), ['late']);
});

test('after a restart the stored listing stands in while the CLI is slow or fails', async () => {
  let saved: string[] | null = null;
  const store = { load: () => saved, save: (listing: string[]) => { saved = listing; } };
  await new CliModelListing(async () => ['stored'], { store }).read();
  assert.deepEqual(saved, ['stored']);

  const failing = new CliModelListing<string[]>(async () => { throw new Error('CLI failed'); }, { store });
  assert.deepEqual(await failing.read(), ['stored']);
  assert.deepEqual(await failing.read(), ['stored']);
  assert.deepEqual(await failing.refresh(), ['stored']);

  const answer = deferred<string[]>();
  const slow = new CliModelListing(() => answer.promise, { store, firstReadWaitMs: 5 });
  assert.deepEqual(await slow.read(), ['stored']);
  // A listing that succeeds replaces it, also when it no longer has the model.
  answer.resolve(['fresh']);
  await flush();
  assert.deepEqual(await slow.read(), ['fresh']);
  assert.deepEqual(saved, ['fresh']);
});

test('a store that cannot be read or written does not break the listing', async () => {
  const store = {
    load: (): string[] | null => { throw new Error('unreadable'); },
    save: () => { throw new Error('read-only'); },
  };
  assert.deepEqual(await new CliModelListing(async () => ['one'], { store }).read(), ['one']);
  assert.equal(
    await new CliModelListing<string[]>(async () => { throw new Error('CLI failed'); }, { store }).read(),
    null,
  );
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

  // Within the short delay the CLI is left alone.
  now = 1_099;
  assert.deepEqual(await listing.read(), ['listing 1']);
  assert.equal(calls, 2);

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
  readModelRestrictions: async () => null,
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
  // Lets a custom model with this id win over the row.
  assert.equal(opus?.fromCli, true);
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

/** Stands in for the Agent SDK's `query`: records how the CLI is started and whether it is ended. */
const fakeClaudeCli = (supportedModels: () => Promise<ClaudeListedModel[]>) => {
  const runs: Array<{ params: Parameters<typeof query>[0]; closed: boolean; promptEnded: boolean; messages: number }> = [];
  const startQuery = ((params: Parameters<typeof query>[0]) => {
    const run = { params, closed: false, promptEnded: false, messages: 0 };
    runs.push(run);
    // Reads the prompt stream as the SDK does: a message in it would start a turn.
    void (async () => {
      for await (const _message of params.prompt) run.messages += 1;
      run.promptEnded = true;
    })();
    return { supportedModels, close: () => { run.closed = true; } };
  }) as unknown as typeof query;
  const models = new ClaudeProviderModels({
    readBedrockTarget: async () => null,
    readModelRestrictions: async () => null,
    startQuery,
  });
  return { models, runs };
};

test('Claude is asked for its models without a chat, a transcript, settings or MCP servers', async () => {
  const answer = deferred<ClaudeListedModel[]>();
  const { models, runs } = fakeClaudeCli(() => answer.promise);
  const pending = models.refreshSupportedModels();
  await flush();

  assert.equal(runs.length, 1);
  const [run] = runs;
  const options = run.params.options;
  // A transcript would show up in the session list as a stray chat.
  assert.equal(options?.persistSession, false);
  // Hooks and MCP servers must not run on a catalog refresh.
  assert.deepEqual(options?.settingSources, []);
  assert.equal(options?.strictMcpConfig, true);
  assert.equal(options?.mcpServers, undefined);
  // The prompt stays open, and empty, while the CLI answers.
  assert.equal(run.promptEnded, false);
  assert.equal(run.closed, false);

  answer.resolve(CLAUDE_LISTED);
  assert.ok(ids((await pending).OPTIONS).includes('claude-opus-5-7'));
  await flush();
  assert.deepEqual([run.messages, run.promptEnded, run.closed], [0, true, true]);
  assert.equal(options?.abortController?.signal.aborted, true);
});

test('Claude is ended when it fails to list its models or never answers', async () => {
  const failing = fakeClaudeCli(async () => { throw new Error('not signed in'); });
  assert.equal(await failing.models.refreshSupportedModels(), CLAUDE_PREDEFINED_MODELS);
  await flush();
  assert.deepEqual([failing.runs[0].promptEnded, failing.runs[0].closed], [true, true]);

  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const hanging = fakeClaudeCli(() => new Promise(() => {}));
    const pending = hanging.models.refreshSupportedModels();
    await flush();
    mock.timers.tick(29_999);
    await flush();
    assert.equal(hanging.runs[0].closed, false);

    mock.timers.tick(1);
    assert.equal(await pending, CLAUDE_PREDEFINED_MODELS);
    await flush();
    assert.deepEqual([hanging.runs[0].promptEnded, hanging.runs[0].closed], [true, true]);
    assert.equal(hanging.runs[0].params.options?.abortController?.signal.aborted, true);
  } finally {
    mock.timers.reset();
  }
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
  // Lets a custom model with this id win over the row.
  assert.equal(astra?.fromCli, true);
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

test('Codex lists again on an explicit refresh', async () => {
  let catalog: unknown = { models: [] };
  const models = codexModels(async () => catalog);
  assert.equal(await models.getSupportedModels(), CODEX_PREDEFINED_MODELS);

  catalog = CODEX_CLI_CATALOG;
  const refreshed = await models.refreshSupportedModels();
  assert.ok(ids(refreshed.OPTIONS).includes('gpt-6.3-astra'));
});

test('Codex keeps its last good listing when the CLI prints a catalog without a model list', async () => {
  let catalog: unknown = CODEX_CLI_CATALOG;
  let saves = 0;
  const models = new CodexProviderModels({
    readBedrockTarget: async () => null,
    readCliCatalog: async () => catalog,
    listingStore: { load: () => null, save: () => { saves += 1; } },
  });
  const listed = await models.getSupportedModels();
  assert.ok(ids(listed.OPTIONS).includes('gpt-6.3-astra'));

  for (catalog of [{}, { models: null }, [], null]) {
    assert.deepEqual(await models.refreshSupportedModels(), listed);
  }
  assert.equal(saves, 1);

  // An empty model list is an answer: the CLI offers nothing beyond the built-in models.
  catalog = { models: [] };
  assert.equal(await models.refreshSupportedModels(), CODEX_PREDEFINED_MODELS);
  assert.equal(saves, 2);
});

test('the Claude and Codex providers keep their listing in the database across a restart', async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'cli-model-listing-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();

  // The providers as the registry builds them, each with a canned CLI answer.
  const start = (provider: ClaudeProvider | CodexProvider, list: () => Promise<unknown>) => {
    const models = provider.models as unknown as { cliModels: object };
    Object.assign(models, { readBedrockTarget: async () => null, readModelRestrictions: async () => null });
    Object.assign(models.cliModels, { list });
    return provider.models.getSupportedModels();
  };
  const offline = async () => { throw new Error('offline'); };

  try {
    await start(new ClaudeProvider(), async () => [{ value: 'claude-nova-1', displayName: 'Nova 1' }]);
    await start(new CodexProvider(), async () => [{ value: 'gpt-9', label: 'GPT-9' }]);

    const claude = ids((await start(new ClaudeProvider(), offline)).OPTIONS);
    const codex = ids((await start(new CodexProvider(), offline)).OPTIONS);
    assert.ok(claude.includes('claude-nova-1') && !claude.includes('gpt-9'));
    assert.ok(codex.includes('gpt-9') && !codex.includes('claude-nova-1'));

    // Damaged rows are dropped instead of breaking every catalog read.
    appConfigDb.set('provider_models_cli_listing:codex', JSON.stringify([null, {}, { value: 7 }, { value: 'gpt-9' }]));
    assert.deepEqual(createCliModelListingStore('codex').load(), [{ value: 'gpt-9' }]);
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('Codex still offers a model only the CLI knows, with its effort levels, when the first listing after a restart fails', async () => {
  let saved: string | null = null;
  const listingStore = {
    load: () => (saved ? JSON.parse(saved) : null),
    save: (listing: unknown) => { saved = JSON.stringify(listing); },
  };
  const start = (readCliCatalog: () => Promise<unknown>) => new CodexProviderModels({
    readBedrockTarget: async () => null,
    readCliCatalog,
    listingStore,
  });

  const before = await start(async () => CODEX_CLI_CATALOG).getSupportedModels();
  const after = await start(async () => { throw new Error('offline'); }).getSupportedModels();
  assert.deepEqual(after, before);
  assert.ok(ids(after.OPTIONS).includes('gpt-6.3-astra'));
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
