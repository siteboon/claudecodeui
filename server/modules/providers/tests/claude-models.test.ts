import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  CLAUDE_PREDEFINED_MODELS,
  CLAUDE_ULTRACODE_EFFORT,
  extractClaudeEventModel,
  findClaudeModelOption,
  loadClaudeModelsFromSettings,
} from '@/modules/providers/list/claude/claude-models.provider.js';

const SESSION_ID = 'session-1';

async function loadSettingsFixture(settings: object) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'omnicli-gateway-models-'));
  try {
    const settingsPath = path.join(dir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify(settings), 'utf8');
    return await loadClaudeModelsFromSettings(settingsPath);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('discovers only model IDs from a CC-Switch environment and preserves the official catalog', async () => {
  const secrets = {
    ANTHROPIC_API_KEY: 'test-api-key',
    ANTHROPIC_AUTH_TOKEN: 'test-auth-token',
    ANTHROPIC_BASE_URL: 'https://private-gateway.invalid',
  };
  const models = await loadSettingsFixture({
    env: {
      ...secrets,
      ANTHROPIC_MODEL: ' gateway/primary ',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'gateway/primary',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'gateway/secondary',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'haiku',
      ANTHROPIC_SMALL_FAST_MODEL: 'gateway/small',
      CLAUDE_CODE_MODEL_CAPABILITIES: 'gateway/primary=effort,xhigh_effort',
    },
    modelSettings: { 'gateway/primary': { effortLevel: 'medium' } },
  });

  assert.equal(models.DEFAULT, 'gateway/primary');
  assert.deepEqual(models.OPTIONS.slice(0, 3).map(({ value }) => value), [
    'gateway/primary', 'gateway/secondary', 'gateway/small',
  ]);
  assert.deepEqual(models.OPTIONS.slice(3), CLAUDE_PREDEFINED_MODELS.OPTIONS);
  assert.equal(models.OPTIONS[0].label, 'gateway/primary');
  assert.equal(models.OPTIONS[0].effort?.default, 'medium');
  assert.deepEqual(models.OPTIONS[0].effort?.values.map(({ value }) => value), ['low', 'medium', 'high', 'xhigh']);
  assert.equal(models.OPTIONS[1].effort, undefined);
  for (const value of [...Object.keys(secrets), ...Object.values(secrets)]) {
    assert.ok(!JSON.stringify(models).includes(value));
  }
});

test('uses the root model first and ignores an empty picker replacement flag', async () => {
  const models = await loadSettingsFixture({
    model: ' custom/root ',
    env: { ANTHROPIC_MODEL: 'custom/env' },
    modelPicker: { options: [], replaceBuiltInOptions: true },
  });
  assert.equal(models.DEFAULT, 'custom/root');
  assert.deepEqual(models.OPTIONS.slice(0, 2).map(({ value }) => value), ['custom/root', 'custom/env']);
  assert.deepEqual(models.OPTIONS.slice(2), CLAUDE_PREDEFINED_MODELS.OPTIONS);

  const familyOnly = await loadSettingsFixture({ env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: 'custom/fast' } });
  assert.equal(familyOnly.DEFAULT, 'custom/fast');
  const builtInDefault = await loadSettingsFixture({ model: 'opus', env: { ANTHROPIC_MODEL: 'custom/env' } });
  assert.equal(builtInDefault.DEFAULT, 'opus');
  assert.deepEqual(builtInDefault.OPTIONS.slice(1), CLAUDE_PREDEFINED_MODELS.OPTIONS);
});

test('returns the unmodified built-in catalog without custom model settings', async () => {
  for (const settings of [{}, { theme: 'dark' }, { model: 'sonnet' }, {
    model: ' ', env: { ANTHROPIC_MODEL: false, ANTHROPIC_DEFAULT_SONNET_MODEL: 'sonnet', ANTHROPIC_API_KEY: 'test-key' },
  }]) {
    assert.equal(await loadSettingsFixture(settings), CLAUDE_PREDEFINED_MODELS);
  }
});

// Pinned versions as Claude Code's own model picker declares them: id, effort default,
// whether xhigh is offered. `null` marks a model with no effort control.
const PINNED_MODELS: ReadonlyArray<[id: string, defaultEffort: string | null, xhigh: boolean]> = [
  ['claude-fable-5-2', 'medium', true],
  ['claude-fable-5-1', 'high', true],
  ['claude-fable-5', 'high', true],
  ['claude-opus-5-5', 'medium', true],
  ['claude-opus-5', 'high', true],
  ['claude-opus-4-8', 'high', true],
  ['claude-opus-4-7', 'xhigh', true],
  ['claude-opus-4-6', 'high', false],
  ['claude-sonnet-5-5', 'medium', true],
  ['claude-sonnet-5', 'high', true],
  ['claude-sonnet-4-6', 'high', false],
  ['claude-haiku-5-5', 'medium', true],
  ['claude-haiku-4-5-20251001', null, false],
];

test('offers each pinned version with the effort levels and default Claude Code uses for it', () => {
  for (const [id, defaultEffort, xhigh] of PINNED_MODELS) {
    const option = findClaudeModelOption(id);
    assert.ok(option, `${id} is missing from the catalog`);

    if (defaultEffort === null) {
      assert.equal(option.effort, undefined, `${id} should have no effort control`);
      continue;
    }

    const levels = option.effort?.values.map((level) => level.value) ?? [];
    assert.equal(option.effort?.default, defaultEffort, `${id} default effort`);
    assert.ok(levels.includes(defaultEffort), `${id} default must be one of its levels`);
    assert.equal(levels.includes('xhigh'), xhigh, `${id} xhigh`);
  }
});

test('offers ultracode only on xhigh-capable pinned versions outside the Haiku family', () => {
  for (const [id, , xhigh] of PINNED_MODELS) {
    const levels = findClaudeModelOption(id)?.effort?.values.map((level) => level.value) ?? [];
    const expected = xhigh && !id.startsWith('claude-haiku-');
    assert.equal(levels.includes(CLAUDE_ULTRACODE_EFFORT), expected, `${id} ultracode`);
  }
});

test('keeps the aliases first, the default unchanged, and every model id unique', () => {
  const values = CLAUDE_PREDEFINED_MODELS.OPTIONS.map((option) => option.value);

  assert.equal(CLAUDE_PREDEFINED_MODELS.DEFAULT, 'default');
  assert.deepEqual(values.slice(0, 9), [
    'default', 'best', 'fable', 'sonnet', 'sonnet[1m]', 'opus', 'opus[1m]', 'haiku', 'opusplan',
  ]);
  assert.equal(new Set(values).size, values.length);
});

test('offers Haiku the effort levels Claude Code accepts for it, starting at its own default', () => {
  const haikuEffort = findClaudeModelOption('haiku')?.effort;
  const levels = haikuEffort?.values.map((level) => level.value);

  assert.deepEqual(levels, ['low', 'medium', 'high', 'xhigh', 'max']);
  // The level Claude Code runs Haiku at when none is sent, so adding the control changes nothing by itself.
  assert.equal(haikuEffort?.default, 'medium');
  assert.equal(levels?.includes(CLAUDE_ULTRACODE_EFFORT), false);
});

test('ignores the <synthetic> placeholder Claude Code stamps on synthesized rows', () => {
  assert.equal(
    extractClaudeEventModel(
      { sessionId: SESSION_ID, message: { model: '<synthetic>' } },
      SESSION_ID,
    ),
    null,
  );
  assert.equal(
    extractClaudeEventModel({ sessionId: SESSION_ID, model: '<synthetic>' }, SESSION_ID),
    null,
  );
});

test('still surfaces real model ids from message and event fields', () => {
  assert.equal(
    extractClaudeEventModel(
      { sessionId: SESSION_ID, message: { model: 'claude-sonnet-5' } },
      SESSION_ID,
    ),
    'claude-sonnet-5',
  );
  assert.equal(
    extractClaudeEventModel({ sessionId: SESSION_ID, model: 'opus' }, SESSION_ID),
    'opus',
  );
});

test('skips a placeholder content part so a later real model tag still wins', () => {
  assert.equal(
    extractClaudeEventModel(
      {
        sessionId: SESSION_ID,
        message: {
          content: [
            { text: '<model><synthetic></model>' },
            { text: '<model>claude-sonnet-5</model>' },
          ],
        },
      },
      SESSION_ID,
    ),
    'claude-sonnet-5',
  );
});

test('a placeholder stdout hit does not shadow a real <model> tag in the same text', () => {
  const text = '<local-command-stdout>Set model to <synthetic></local-command-stdout>'
    + '<model>claude-sonnet-5</model>';
  assert.equal(
    extractClaudeEventModel(
      { sessionId: SESSION_ID, message: { content: text } },
      SESSION_ID,
    ),
    'claude-sonnet-5',
  );
  assert.equal(
    extractClaudeEventModel(
      { sessionId: SESSION_ID, message: { content: [{ text }] } },
      SESSION_ID,
    ),
    'claude-sonnet-5',
  );
});

test('falls back to the message model when every content hit is a placeholder', () => {
  assert.equal(
    extractClaudeEventModel(
      {
        sessionId: SESSION_ID,
        message: {
          content: '<model><synthetic></model>',
          model: 'claude-sonnet-5',
        },
      },
      SESSION_ID,
    ),
    'claude-sonnet-5',
  );
});

test('loads modelPicker options and effort capabilities from Claude settings.json when replaceBuiltInOptions is true', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'omnicli-claude-models-'));
  const settingsPath = path.join(tempDir, 'settings.json');
  try {
    await fs.writeFile(settingsPath, JSON.stringify({
      model: 'auto/gpt-6.2-astra',
      env: {
        CLAUDE_CODE_MODEL_CAPABILITIES: 'auto/gpt-6.2-astra=effort,xhigh_effort,max_effort;auto/fast-model=effort',
      },
      modelPicker: {
        replaceBuiltInOptions: true,
        options: [
          { model: 'auto/gpt-6.2-astra', label: 'GPT-6.2 Astra · routing', description: 'via magpie' },
          { model: 'auto/fast-model', label: 'Fast Model', description: 'via magpie' },
          { model: 'opus', label: 'Opus Alias', description: 'via magpie' },
        ],
      },
    }), 'utf8');

    const result = await loadClaudeModelsFromSettings(settingsPath);
    assert.equal(result.DEFAULT, 'auto/gpt-6.2-astra');
    assert.deepEqual(result.OPTIONS.map((o) => o.value), ['auto/gpt-6.2-astra', 'auto/fast-model', 'opus']);
    assert.equal(result.OPTIONS[0].label, 'GPT-6.2 Astra · routing');
    assert.deepEqual(
      result.OPTIONS[0].effort?.values.map((v) => v.value),
      ['low', 'medium', 'high', 'xhigh', 'max'],
    );
    assert.deepEqual(
      result.OPTIONS[1].effort?.values.map((v) => v.value),
      ['low', 'medium', 'high'],
    );
    assert.ok(result.OPTIONS[2].effort?.values.some((v) => v.value === 'xhigh'));
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('prepends modelPicker options before built-ins when replaceBuiltInOptions is false and falls back on missing file', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'omnicli-claude-models-'));
  const settingsPath = path.join(tempDir, 'settings.json');
  try {
    const missing = await loadClaudeModelsFromSettings(path.join(tempDir, 'missing.json'));
    assert.deepEqual(missing, CLAUDE_PREDEFINED_MODELS);

    await fs.writeFile(settingsPath, JSON.stringify({
      modelPicker: {
        replaceBuiltInOptions: false,
        options: [
          { model: 'custom/my-model', label: 'My Gateway Model' },
        ],
      },
    }), 'utf8');

    const merged = await loadClaudeModelsFromSettings(settingsPath);
    assert.equal(merged.OPTIONS[0].value, 'custom/my-model');
    assert.equal(merged.DEFAULT, 'custom/my-model');
    assert.ok(merged.OPTIONS.some((o) => o.value === 'sonnet'));
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('normalizes [1m] suffix and case when looking up CLAUDE_CODE_MODEL_CAPABILITIES while keeping original model ID', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'omnicli-claude-models-'));
  const settingsPath = path.join(tempDir, 'settings.json');
  try {
    await fs.writeFile(settingsPath, JSON.stringify({
      env: {
        CLAUDE_CODE_MODEL_CAPABILITIES: 'gateway/reasoner=effort,xhigh_effort;sonnet=effort,xhigh_effort,max_effort',
      },
      modelPicker: {
        replaceBuiltInOptions: true,
        options: [
          { model: 'Gateway/Reasoner[1m]', label: 'Reasoner (1M)' },
          { model: 'sonnet[1m]', label: 'Sonnet (1M)' },
        ],
      },
    }), 'utf8');

    const result = await loadClaudeModelsFromSettings(settingsPath);
    assert.equal(result.OPTIONS[0].value, 'Gateway/Reasoner[1m]');
    assert.deepEqual(
      result.OPTIONS[0].effort?.values.map((v) => v.value),
      ['low', 'medium', 'high', 'xhigh'],
    );
    assert.equal(result.OPTIONS[1].value, 'sonnet[1m]');
    assert.deepEqual(
      result.OPTIONS[1].effort?.values.map((v) => v.value),
      ['low', 'medium', 'high', 'xhigh', 'max', CLAUDE_ULTRACODE_EFFORT],
    );
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
