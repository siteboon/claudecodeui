import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { appConfigDb, closeConnection, initializeDatabase } from '@/modules/database/index.js';
import {
  ANTIGRAVITY_PREDEFINED_MODELS,
  AntigravityProviderModels,
  resolveAntigravityModelArgs,
} from '@/modules/providers/list/antigravity/antigravity-models.provider.js';
import { AntigravityProvider } from '@/modules/providers/list/antigravity/antigravity.provider.js';
import type { ProviderModelsDefinition } from '@/shared/index.js';

/** The catalog the adapter builds when `agy models` prints this. */
const catalogFor = (stdout: string) => (
  new AntigravityProviderModels({ readListing: async () => stdout }).getSupportedModels()
);

/** The rows the CLI listed, without the built-in "Default" the catalog opens with. */
const listedRows = ({ OPTIONS }: ProviderModelsDefinition) => (
  OPTIONS.slice(1).map(({ fromCli: _fromCli, ...option }) => option)
);

const listedIds = (catalog: ProviderModelsDefinition) => listedRows(catalog).map((option) => option.value);

test('the catalog is the CLI\'s own choice followed by the models `agy models` lists', async () => {
  const models = await catalogFor(`
gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)
claude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)

legacy-model
`);

  assert.equal(models.DEFAULT, 'default');
  assert.deepEqual(models.OPTIONS[0], ANTIGRAVITY_PREDEFINED_MODELS.OPTIONS[0]);
  assert.ok(models.OPTIONS.slice(1).every((option) => option.fromCli));
  assert.deepEqual(listedRows(models), [
    {
      value: 'gemini-3.8-flash-medium',
      label: 'Gemini 3.8 Flash (Medium)',
      description: 'Antigravity CLI model',
    },
    {
      value: 'claude-sonnet-4-6',
      label: 'Claude Sonnet 4.6 (Thinking)',
      description: 'Antigravity CLI model',
    },
    {
      value: 'legacy-model',
      label: 'legacy-model',
      description: 'Antigravity CLI model',
    },
  ]);
});

test('without a listing only the CLI\'s own choice is offered, never a model the account may lack', async () => {
  // `agy` refuses to start on a model the account is not offered, so a list of
  // models shipped with CloudCLI would break every chat of such an account.
  assert.deepEqual(await catalogFor(''), ANTIGRAVITY_PREDEFINED_MODELS);
  const failing = new AntigravityProviderModels({ readListing: async () => { throw new Error('signed out'); } });
  assert.deepEqual(await failing.getSupportedModels(), ANTIGRAVITY_PREDEFINED_MODELS);
  assert.deepEqual(ANTIGRAVITY_PREDEFINED_MODELS.OPTIONS.map((option) => option.value), ['default']);
});

test('level variants collapse into one model whose effort menu lists only the levels present', async () => {
  const models = await catalogFor(
    'gemini-pro-high\tPro (High)\ngemini-pro-low\tPro (Low)\nfixed-thinking\tFixed\nsingle-high\tSingle (High)\n',
  );
  assert.deepEqual(listedIds(models), ['gemini-pro', 'fixed-thinking', 'single-high']);
  const [family, fixed, single] = listedRows(models);
  assert.equal(family.label, 'Pro');
  // No default level: `agy models` does not say which one the CLI uses when it is given none.
  assert.deepEqual(family.effort, {
    values: [{ value: 'low', modelId: 'gemini-pro-low' }, { value: 'high', modelId: 'gemini-pro-high' }],
  });
  assert.equal(fixed.effort, undefined);
  assert.equal(single.effort, undefined);
});

test('a family present as both a bare ID and level variants appears once with its native label', async () => {
  const models = await catalogFor('gemini-pro-low\nfixed\tFixed\ngemini-pro\tPro\ngemini-pro-low\n');
  assert.deepEqual(listedIds(models), ['gemini-pro', 'fixed']);
  const [family] = listedRows(models);
  assert.equal(family.label, 'Pro');
  assert.deepEqual(family.effort?.values, [{ value: 'low', modelId: 'gemini-pro-low' }]);
});

test('a grouped model selects a native level and a custom model still uses the separate effort flag', async () => {
  const catalog = await catalogFor('gemini-pro-high\tPro (High)\ngemini-pro-low\tPro (Low)\nfixed\tFixed\n');
  catalog.OPTIONS.push({ value: 'custom', label: 'Custom', isCustom: true, effort: { values: [{ value: 'low' }] } });
  assert.deepEqual(resolveAntigravityModelArgs(catalog, 'gemini-pro', 'low'), ['--model', 'gemini-pro-low']);
  // An id that already names its level is passed on as it is: the CLI refuses a second, different level.
  assert.deepEqual(resolveAntigravityModelArgs(catalog, 'gemini-pro-high', 'low'), ['--model', 'gemini-pro-high']);
  assert.deepEqual(resolveAntigravityModelArgs(catalog, 'fixed', 'high'), ['--model', 'fixed']);
  assert.deepEqual(resolveAntigravityModelArgs(catalog, 'custom', 'low'), ['--model', 'custom', '--effort', 'low']);
  // A level the model does not offer is left out, as the other providers do.
  assert.deepEqual(resolveAntigravityModelArgs(catalog, 'unknown', 'high'), ['--model', 'unknown']);
  assert.deepEqual(resolveAntigravityModelArgs(catalog, 'gemini-pro', 'xhigh'), ['--model', 'gemini-pro']);
});

test('all supported effort levels use the corresponding published CLI ID', async () => {
  const levels = ['low', 'medium', 'high', 'xhigh', 'max'];
  const catalog = await catalogFor(
    levels.map((level) => `test-model-${level}\tTest (${level})`).join('\n'),
  );
  assert.deepEqual(listedRows(catalog)[0].effort?.values.map(({ value }) => value), levels);
  for (const level of levels) {
    assert.deepEqual(resolveAntigravityModelArgs(catalog, 'test-model', level), ['--model', `test-model-${level}`]);
  }
});

test('the listing is cached, and an explicit refresh lists the models of another account', async () => {
  let stdout = 'gemini-3.7-flash-low\tGemini 3.7 Flash (Low)\n';
  let runs = 0;
  const adapter = new AntigravityProviderModels({ readListing: async () => { runs += 1; return stdout; } });
  assert.deepEqual(listedIds(await adapter.getSupportedModels()), ['gemini-3.7-flash-low']);

  stdout = 'claude-sonnet-5-5\tClaude Sonnet 5.5 (Thinking)\nclaude-opus-5-5-thinking\tClaude Opus 5.5 (Thinking)\n';
  assert.deepEqual(listedIds(await adapter.getSupportedModels()), ['gemini-3.7-flash-low']);
  assert.equal(runs, 1);
  assert.deepEqual(listedIds(await adapter.refreshSupportedModels()), ['claude-sonnet-5-5', 'claude-opus-5-5-thinking']);
  assert.equal(runs, 2);

  // A failed listing, also one that prints only a notice, keeps the last good one.
  stdout = 'Account ineligible: Verify your account.';
  assert.deepEqual(listedIds(await adapter.refreshSupportedModels()), ['claude-sonnet-5-5', 'claude-opus-5-5-thinking']);
});

test('the listing survives a restart in which `agy models` fails', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'antigravity-models-db-'));
  const previousDatabase = process.env.DATABASE_PATH;
  const previousCli = process.env.AGY_CLI_PATH;
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempRoot, 'auth.db');
  process.env.AGY_CLI_PATH = path.join(tempRoot, 'no-such-agy');

  try {
    await initializeDatabase();
    appConfigDb.set('provider_models_cli_listing:antigravity', JSON.stringify([
      { value: 'gemini-pro-high', label: 'Pro (High)' },
      { value: 'gemini-pro-low', label: 'Pro (Low)' },
      { value: '' },
    ]));
    assert.deepEqual(listedIds(await new AntigravityProvider().models.getSupportedModels()), ['gemini-pro']);
  } finally {
    closeConnection();
    if (previousDatabase === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabase;
    if (previousCli === undefined) delete process.env.AGY_CLI_PATH;
    else process.env.AGY_CLI_PATH = previousCli;
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Antigravity model discovery uses AGY_CLI_PATH', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'antigravity-models-'));
  const executablePath = path.join(tempRoot, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  const previousPath = process.env.AGY_CLI_PATH;

  try {
    if (process.platform === 'win32') {
      await writeFile(executablePath, '@echo custom-model\tCustom Model\r\n', 'utf8');
    } else {
      await writeFile(executablePath, '#!/bin/sh\nprintf "custom-model\\tCustom Model\\n"\n', 'utf8');
      await chmod(executablePath, 0o755);
    }
    process.env.AGY_CLI_PATH = executablePath;

    const models = await new AntigravityProviderModels().getSupportedModels();
    assert.deepEqual(listedRows(models), [{
      value: 'custom-model',
      label: 'Custom Model',
      description: 'Antigravity CLI model',
    }]);
  } finally {
    if (previousPath === undefined) {
      delete process.env.AGY_CLI_PATH;
    } else {
      process.env.AGY_CLI_PATH = previousPath;
    }
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('space-aligned and tab-delimited native model rows preserve slug values', async () => {
  const result = await catalogFor('native-model    Native Model Label\nother-model\tOther Model');
  assert.deepEqual(listedRows(result).map(({ value, label }) => ({ value, label })), [
    { value: 'native-model', label: 'Native Model Label' },
    { value: 'other-model', label: 'Other Model' },
  ]);
});

test('notices on stdout are never listed as models', async () => {
  const notices = 'Account ineligible: Verify your account.\nWARNING: login notice\n[notice] probe completed\n'
    + 'warning: account verification required\n';
  assert.deepEqual(listedIds(await catalogFor(`${notices}native-model\tNative model\n`)), ['native-model']);
  assert.deepEqual(await catalogFor(notices), ANTIGRAVITY_PREDEFINED_MODELS);
  assert.deepEqual(
    listedIds(await catalogFor('vendor:model\tVendor Model\nwarning-model\tWarning Model')),
    ['vendor:model', 'warning-model'],
  );
});
