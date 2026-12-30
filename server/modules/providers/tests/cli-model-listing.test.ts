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

// Claude Code and Codex report the models they offer this install. That list
// is the catalog the picker shows, with the CLI's names, descriptions and effort
// levels; the built-in catalogs stand in only until a listing has succeeded.
// These tests replace the CLIs with canned answers.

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

// What Claude Code 2.1 reports on a Claude Max account: the aliases under the
// name of the release each one runs, then older releases under their own ids.
const CLAUDE_LISTED: ClaudeListedModel[] = [
  { value: 'default', resolvedModel: 'claude-opus-5-7', displayName: 'Default (recommended)', description: 'Opus 5.7 · For complex work and everyday tasks', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'opus', resolvedModel: 'claude-opus-5-7', displayName: 'Opus 5.7', description: 'For complex work and everyday tasks', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2', description: 'For your toughest challenges', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'haiku', resolvedModel: 'claude-haiku-6', displayName: 'Haiku 6', description: 'Fastest for quick answers', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'claude-opus-5-6', resolvedModel: 'claude-opus-5-6', displayName: 'Opus 5.6', description: 'For complex work and everyday tasks', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'claude-opus-4-6', resolvedModel: 'claude-opus-4-6', displayName: 'Opus 4.6', description: 'For complex work and everyday tasks', supportedEffortLevels: ['low', 'medium', 'high', 'max'] },
  // Stored by a version that kept no description; one without effort levels.
  { value: 'claude-nova-1', displayName: 'Nova 1' },
  { value: 'opus', displayName: 'Listed twice' },
  { value: 'not a model id!', displayName: 'Junk', description: 'Junk' },
];

const claudeModels = (listCliModels: () => Promise<ClaudeListedModel[]>) => new ClaudeProviderModels({
  readBedrockTarget: async () => null,
  readModelRestrictions: async () => null,
  listCliModels,
});

test('Claude lists the models Claude Code reports, in its order, and none of the built-in rows it does not report', async () => {
  const catalog = await claudeModels(async () => CLAUDE_LISTED).getSupportedModels();

  assert.deepEqual(ids(catalog.OPTIONS), [
    'default', 'opus', 'fable', 'haiku', 'claude-opus-5-6', 'claude-opus-4-6', 'claude-nova-1',
  ]);
  assert.equal(catalog.DEFAULT, 'default');
});

test('Claude keeps an alias as the value and shows the name and description Claude Code gives it', async () => {
  const catalog = await claudeModels(async () => CLAUDE_LISTED).getSupportedModels();
  const find = (id: string) => catalog.OPTIONS.find((option) => option.value === id);

  // `fable` follows new releases; the label names the release it runs today.
  const fable = find('fable');
  assert.equal(fable?.label, 'Fable 5.2');
  assert.equal(fable?.description, 'For your toughest challenges');
  // Lets a custom model with this id win over the row.
  assert.equal(fable?.fromCli, true);

  assert.equal(find('opus')?.label, 'Opus 5.7');
  assert.equal(find('default')?.label, 'Default (recommended)');
  assert.equal(find('default')?.description, 'Opus 5.7 · For complex work and everyday tasks');
  assert.equal(find('claude-nova-1')?.label, 'Nova 1');
  assert.equal(find('claude-nova-1')?.description, undefined);
  assert.equal(find('not a model id!'), undefined);
});

test('Claude offers the CLI effort levels without a default, and ultracode on xhigh-capable models outside Haiku', async () => {
  const catalog = await claudeModels(async () => CLAUDE_LISTED).getSupportedModels();
  const find = (id: string) => catalog.OPTIONS.find((option) => option.value === id);

  const opus = find('opus');
  assert.equal(opus?.effort?.default, undefined);
  assert.deepEqual(effortValues(opus), ['low', 'medium', 'high', 'xhigh', 'max', CLAUDE_ULTRACODE_EFFORT]);

  assert.deepEqual(effortValues(find('haiku')), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(effortValues(find('claude-opus-4-6')), ['low', 'medium', 'high', 'max']);
  assert.equal(find('claude-nova-1')?.effort, undefined);

  // A chat on `default` may run the model set in the user's settings, so the
  // row keeps the levels every model takes, not the account default's.
  const builtInDefault = CLAUDE_PREDEFINED_MODELS.OPTIONS.find((option) => option.value === 'default');
  assert.deepEqual(find('default')?.effort, builtInDefault?.effort);
  assert.notEqual(find('default')?.effort, builtInDefault?.effort);
});

test('Claude defaults to the first listed model when the CLI lists no default row', async () => {
  const withoutDefault = CLAUDE_LISTED.filter((model) => model.value !== 'default');
  const catalog = await claudeModels(async () => withoutDefault).getSupportedModels();
  assert.equal(catalog.DEFAULT, 'opus');
});

test('Claude serves the built-in catalog itself when the CLI lists no model, fails, or is not installed', async () => {
  assert.equal(await claudeModels(async () => []).getSupportedModels(), CLAUDE_PREDEFINED_MODELS);
  assert.equal(
    await claudeModels(async () => [{ value: 'not a model id!', displayName: 'Junk' }]).getSupportedModels(),
    CLAUDE_PREDEFINED_MODELS,
  );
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
  assert.deepEqual(ids(refreshed.OPTIONS).slice(0, 3), ['default', 'opus', 'fable']);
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
  assert.ok(ids((await pending).OPTIONS).includes('claude-opus-5-6'));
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

// `codex debug models` signed in to ChatGPT: OpenAI's catalog for the account.
// Its picker shows the models in `priority` order, which is not always the
// order they are printed in, and leaves the hidden ones out.
const CODEX_CLI_CATALOG = {
  models: [
    codexModel('gpt-6.2-sol', { display_name: 'GPT-6.2-Sol', priority: 3, default_reasoning_level: 'none-of-these' }),
    codexModel('gpt-6.3-astra', {
      display_name: 'GPT-6.3-Astra',
      description: 'Our most capable and intuitive model.',
      priority: 1,
      default_reasoning_level: 'medium',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'ultra' }],
    }),
    codexModel('gpt-reserve', { visibility: 'hide', priority: 2 }),
    codexModel('gpt-6-luna', {
      display_name: 'GPT-6-Luna',
      description: 'Fast and affordable model for easier tasks.',
      priority: 9,
    }),
    codexModel('gpt-6.3-astra', { display_name: 'Listed twice', priority: 10 }),
    codexModel('gpt-5.4-mini'),
    codexModel('not a model id!', { priority: 0 }),
  ],
};

const codexModels = (
  readCliCatalog: () => Promise<unknown>,
  configuredModel?: string,
) => new CodexProviderModels({
  readBedrockTarget: async () => null,
  readCliCatalog,
  readConfiguredModel: async () => configuredModel,
});

test('Codex lists the models the CLI lists, in its picker order, and none of the built-in rows it does not list', async () => {
  const catalog = await codexModels(async () => CODEX_CLI_CATALOG).getSupportedModels();

  // A model without a priority goes last. Hidden models are left out.
  assert.deepEqual(ids(catalog.OPTIONS), ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6-luna', 'gpt-5.4-mini']);
});

test('Codex shows a model with the CLI label, description and effort levels', async () => {
  const catalog = await codexModels(async () => CODEX_CLI_CATALOG).getSupportedModels();
  const astra = catalog.OPTIONS.find((option) => option.value === 'gpt-6.3-astra');

  assert.equal(astra?.label, 'GPT-6.3 Astra');
  // Lets a custom model with this id win over the row.
  assert.equal(astra?.fromCli, true);
  assert.equal(astra?.description, 'Our most capable and intuitive model.');
  assert.deepEqual(astra?.effort, {
    default: 'medium',
    values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'ultra' }],
  });

  const sol = catalog.OPTIONS.find((option) => option.value === 'gpt-6.2-sol');
  assert.equal(sol?.label, 'GPT-6.2 Sol');
  assert.equal(sol?.effort, undefined);

  // The built-in catalog describes this model too; the CLI's text is the one shown.
  const luna = catalog.OPTIONS.find((option) => option.value === 'gpt-6-luna');
  assert.equal(luna?.label, 'GPT-6 Luna');
  assert.equal(luna?.effort, undefined);
});

test('Codex defaults to the model set in config.toml when the CLI lists it, else to the first listed model', async () => {
  const defaultFor = async (configuredModel?: string) => (
    (await codexModels(async () => CODEX_CLI_CATALOG, configuredModel).getSupportedModels()).DEFAULT
  );

  assert.equal(await defaultFor('gpt-6-luna'), 'gpt-6-luna');
  assert.equal(await defaultFor(), 'gpt-6.3-astra');
  // Hidden, or not offered to this account: a chat on it would fail.
  assert.equal(await defaultFor('gpt-reserve'), 'gpt-6.3-astra');
  assert.equal(await defaultFor(CODEX_PREDEFINED_MODELS.OPTIONS.at(-1)?.value), 'gpt-6.3-astra');
});

test('Codex never defaults to a built-in model the account is not offered', async () => {
  // An account that is offered two models, neither of them the built-in default.
  const catalog = await codexModels(async () => ({
    models: [
      codexModel('gpt-5.6-luna', { priority: 10 }),
      codexModel('gpt-6-luna', { priority: 9 }),
      codexModel('gpt-5.6-terra', { visibility: 'hide', priority: 4 }),
    ],
  })).getSupportedModels();

  assert.deepEqual(ids(catalog.OPTIONS), ['gpt-6-luna', 'gpt-5.6-luna']);
  assert.equal(catalog.DEFAULT, 'gpt-6-luna');
});

test('Codex serves the built-in catalog itself when the CLI lists no model or cannot list', async () => {
  const onlyHidden = { models: [codexModel('codex-auto-review', { visibility: 'hide' })] };
  assert.equal(await codexModels(async () => onlyHidden).getSupportedModels(), CODEX_PREDEFINED_MODELS);
  assert.equal(await codexModels(async () => 'not json').getSupportedModels(), CODEX_PREDEFINED_MODELS);
  assert.equal(
    await codexModels(async () => { throw new Error('The Codex CLI is not installed.'); }).getSupportedModels(),
    CODEX_PREDEFINED_MODELS,
  );
  // The model set in config.toml does not become the default of a catalog that lacks it.
  assert.equal(
    (await codexModels(async () => 'not json', 'gpt-9').getSupportedModels()).DEFAULT,
    CODEX_PREDEFINED_MODELS.DEFAULT,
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
    readConfiguredModel: async () => undefined,
    listingStore: { load: () => null, save: () => { saves += 1; } },
  });
  const listed = await models.getSupportedModels();
  assert.ok(ids(listed.OPTIONS).includes('gpt-6.3-astra'));

  for (catalog of [{}, { models: null }, [], null]) {
    assert.deepEqual(await models.refreshSupportedModels(), listed);
  }
  assert.equal(saves, 1);

  // An empty model list is an answer, and the built-in catalog stands in for it.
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
    Object.assign(models, {
      readBedrockTarget: async () => null,
      readModelRestrictions: async () => null,
      readConfiguredModel: async () => undefined,
    });
    Object.assign(models.cliModels, { list });
    return provider.models.getSupportedModels();
  };
  const offline = async () => { throw new Error('offline'); };

  try {
    await start(new ClaudeProvider(), async () => [{ value: 'claude-nova-1', displayName: 'Nova 1' }]);
    await start(new CodexProvider(), async () => [{ value: 'gpt-9', label: 'GPT-9' }]);

    assert.deepEqual(ids((await start(new ClaudeProvider(), offline)).OPTIONS), ['claude-nova-1']);
    assert.deepEqual(ids((await start(new CodexProvider(), offline)).OPTIONS), ['gpt-9']);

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

test('Codex still serves the listed catalog, with its effort levels, when the first listing after a restart fails', async () => {
  let saved: string | null = null;
  const listingStore = {
    load: () => (saved ? JSON.parse(saved) : null),
    save: (listing: unknown) => { saved = JSON.stringify(listing); },
  };
  const start = (readCliCatalog: () => Promise<unknown>) => new CodexProviderModels({
    readBedrockTarget: async () => null,
    readCliCatalog,
    readConfiguredModel: async () => undefined,
    listingStore,
  });

  const before = await start(async () => CODEX_CLI_CATALOG).getSupportedModels();
  const after = await start(async () => { throw new Error('offline'); }).getSupportedModels();
  assert.deepEqual(after, before);
  assert.ok(ids(after.OPTIONS).includes('gpt-6.3-astra'));
});
