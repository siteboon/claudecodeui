import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  ANTIGRAVITY_FALLBACK_MODELS,
  AntigravityProviderModels,
  parseAntigravityModelsStdout,
  resolveAntigravityModelArgs,
} from '@/modules/providers/list/antigravity/antigravity-models.provider.js';

test('parseAntigravityModelsStdout converts agy model lines to model options', () => {
  const models = parseAntigravityModelsStdout(`
gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)
claude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)

legacy-model
`);

  assert.equal(models.DEFAULT, 'gemini-3.8-flash-medium');
  assert.deepEqual(models.OPTIONS, [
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

test('parseAntigravityModelsStdout falls back when agy returns no models', () => {
  assert.deepEqual(parseAntigravityModelsStdout(''), ANTIGRAVITY_FALLBACK_MODELS);
});

test('level variants collapse into one model whose effort menu lists only the levels present', () => {
  const models = parseAntigravityModelsStdout(
    'gemini-pro-high\tPro (High)\ngemini-pro-low\tPro (Low)\nfixed-thinking\tFixed\nsingle-high\tSingle (High)\n',
  );
  assert.deepEqual(models.OPTIONS.map((option) => option.value), ['gemini-pro', 'fixed-thinking', 'single-high']);
  assert.equal(models.OPTIONS[0].label, 'Pro');
  assert.deepEqual(models.OPTIONS[0].effort, {
    default: 'high',
    values: [{ value: 'low', modelId: 'gemini-pro-low' }, { value: 'high', modelId: 'gemini-pro-high' }],
  });
  assert.equal(models.OPTIONS[1].effort, undefined);
  assert.equal(models.OPTIONS[2].effort, undefined);
  assert.equal(models.DEFAULT, 'gemini-pro');
});

test('a family present as both a bare ID and level variants appears once with its native label', () => {
  const models = parseAntigravityModelsStdout('gemini-pro-low\nfixed\tFixed\ngemini-pro\tPro\ngemini-pro-low\n');
  assert.deepEqual(models.OPTIONS.map((model) => model.value), ['gemini-pro', 'fixed']);
  assert.equal(models.OPTIONS[0].label, 'Pro');
  assert.deepEqual(models.OPTIONS[0].effort?.values, [{ value: 'low', modelId: 'gemini-pro-low' }]);
});

test('a grouped model selects a native level and a custom model still uses the separate effort flag', () => {
  const catalog = parseAntigravityModelsStdout('gemini-pro-high\tPro (High)\ngemini-pro-low\tPro (Low)\nfixed\tFixed\n');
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

test('all supported effort levels use the corresponding published CLI ID', () => {
  const levels = ['low', 'medium', 'high', 'xhigh', 'max'];
  const catalog = parseAntigravityModelsStdout(
    levels.map((level) => `test-model-${level}\tTest (${level})`).join('\n'),
  );
  assert.deepEqual(catalog.OPTIONS[0].effort?.values.map(({ value }) => value), levels);
  for (const level of levels) {
    assert.deepEqual(resolveAntigravityModelArgs(catalog, 'test-model', level), ['--model', `test-model-${level}`]);
  }
});

test('fallback catalog includes every model family reported for Free and Plus accounts', () => {
  const byId = new Map(ANTIGRAVITY_FALLBACK_MODELS.OPTIONS.map((model) => [model.value, model]));
  for (const version of ['3.8', '3.7', '3.6']) {
    const levels = byId.get(`gemini-${version}-flash`)?.effort?.values.map((value) => value.value);
    assert.deepEqual(levels, ['low', 'medium', 'high']);
  }
  assert.deepEqual(byId.get('gemini-3.1-pro')?.effort?.values.map((value) => value.value), ['low', 'high']);
  for (const id of ['claude-sonnet-4-6', 'claude-opus-4-6-thinking', 'gpt-oss-120b-medium']) {
    assert.ok(byId.has(id));
  }
  assert.ok(byId.has(ANTIGRAVITY_FALLBACK_MODELS.DEFAULT));
});

test('live subscription catalogs are queried again after an account change', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'antigravity-account-models-'));
  const executablePath = path.join(tempRoot, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  const catalogPath = path.join(tempRoot, 'models.txt');
  const previousPath = process.env.AGY_CLI_PATH;

  try {
    if (process.platform === 'win32') {
      await writeFile(executablePath, '@echo off\r\ntype "%~dp0models.txt"\r\n', 'utf8');
    } else {
      await writeFile(executablePath, '#!/bin/sh\ncat "$(dirname "$0")/models.txt"\n', 'utf8');
      await chmod(executablePath, 0o755);
    }
    process.env.AGY_CLI_PATH = executablePath;
    const adapter = new AntigravityProviderModels();
    await writeFile(catalogPath, 'gemini-3.7-flash-low\tGemini 3.7 Flash (Low)\n', 'utf8');
    assert.deepEqual((await adapter.getSupportedModels()).OPTIONS.map((model) => model.value),
      ['gemini-3.7-flash-low']);

    await writeFile(catalogPath, 'claude-sonnet-5-5\tClaude Sonnet 5.5 (Thinking)\n'
      + 'claude-opus-5-5-thinking\tClaude Opus 5.5 (Thinking)\n', 'utf8');
    const subscribed = await adapter.getSupportedModels();
    assert.equal(subscribed.DEFAULT, 'claude-sonnet-5-5');
    assert.deepEqual(subscribed.OPTIONS.map((model) => model.value),
      ['claude-sonnet-5-5', 'claude-opus-5-5-thinking']);

    await writeFile(catalogPath, 'gemini-3.6-flash-medium\tGemini 3.6 Flash (Medium)\n', 'utf8');
    assert.deepEqual((await adapter.getSupportedModels()).OPTIONS.map((model) => model.value),
      ['gemini-3.6-flash-medium']);
  } finally {
    if (previousPath === undefined) delete process.env.AGY_CLI_PATH;
    else process.env.AGY_CLI_PATH = previousPath;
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
    assert.equal(models.DEFAULT, 'custom-model');
    assert.deepEqual(models.OPTIONS[0], {
      value: 'custom-model',
      label: 'Custom Model',
      description: 'Antigravity CLI model',
    });
  } finally {
    if (previousPath === undefined) {
      delete process.env.AGY_CLI_PATH;
    } else {
      process.env.AGY_CLI_PATH = previousPath;
    }
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('space-aligned and tab-delimited native model rows preserve slug values', () => {
  const result = parseAntigravityModelsStdout('native-model    Native Model Label\nother-model\tOther Model');
  assert.equal(result.DEFAULT, 'native-model');
  assert.deepEqual(result.OPTIONS.map(({ value, label }) => ({ value, label })), [
    { value: 'native-model', label: 'Native Model Label' },
    { value: 'other-model', label: 'Other Model' },
  ]);
});


test('stdout notices cannot become catalog defaults', () => {
  const catalog = parseAntigravityModelsStdout('Account ineligible: Verify your account.\nWARNING: login notice\n[notice] probe completed\nnative-model\tNative model\n');
  assert.equal(catalog.DEFAULT, 'native-model');
  assert.deepEqual(catalog.OPTIONS.map((model) => model.value), ['native-model']);
  assert.deepEqual(parseAntigravityModelsStdout('Account ineligible: Verify your account.'), ANTIGRAVITY_FALLBACK_MODELS);
});


test('lowercase warning-only stdout falls back and cannot precede a valid default', () => {
  const warning = 'warning: account verification required';
  assert.deepEqual(parseAntigravityModelsStdout(warning), ANTIGRAVITY_FALLBACK_MODELS);
  assert.equal(parseAntigravityModelsStdout(`${warning}\nnative-model\tNative Model`).DEFAULT, 'native-model');
  assert.deepEqual(parseAntigravityModelsStdout('vendor:model\tVendor Model\nwarning-model\tWarning Model').OPTIONS.map((row) => row.value), ['vendor:model', 'warning-model']);
});
