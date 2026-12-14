import assert from 'node:assert/strict';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CLAUDE_PREDEFINED_MODELS, ClaudeProviderModels } from '@/modules/providers/list/claude/claude-models.provider.js';
import { claudeModelRestrictionsService } from '@/modules/providers/services/claude-model-restrictions.service.js';
import type { ClaudeModelRestrictions } from '@/modules/providers/services/claude-model-restrictions.service.js';

/** The picker rows left once `restrictions` are applied to the built-in catalog. */
const allowedValues = (restrictions: Partial<ClaudeModelRestrictions> | null): string[] =>
  claudeModelRestrictionsService
    .filterOptions(
      CLAUDE_PREDEFINED_MODELS.OPTIONS,
      restrictions ? { match: 'prefix', denied: [], ...restrictions } : null,
    )
    .map((option) => option.value);

const allValues = CLAUDE_PREDEFINED_MODELS.OPTIONS.map((option) => option.value);

/** Writes settings files into a temporary folder and reads the restrictions from them. */
async function readRestrictionsFrom(files: { remote?: unknown; managed?: unknown; user?: unknown }) {
  const directory = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'claude-model-restrictions-'));
  const paths = {
    managed: [path.join(directory, 'remote-settings.json'), path.join(directory, 'managed-settings.json')],
    user: path.join(directory, 'settings.json'),
  };
  try {
    if (files.remote !== undefined) await fsPromises.writeFile(paths.managed[0], JSON.stringify(files.remote));
    if (files.managed !== undefined) await fsPromises.writeFile(paths.managed[1], JSON.stringify(files.managed));
    if (files.user !== undefined) await fsPromises.writeFile(paths.user, JSON.stringify(files.user));
    return await claudeModelRestrictionsService.read(paths);
  } finally {
    await fsPromises.rm(directory, { recursive: true, force: true });
  }
}

test('without restrictions the picker keeps every model', () => {
  assert.deepEqual(allowedValues(null), allValues);
});

test('an allowlist of families hides the families it leaves out', () => {
  // The reported setup: the organization allows Opus, Sonnet and Haiku, and the
  // picker went on offering Fable, which the CLI then replaced with Opus.
  const values = allowedValues({ available: ['opus', 'sonnet', 'haiku'] });

  assert.ok(values.includes('default'));
  assert.deepEqual(values.filter((value) => value.includes('fable')), []);
  // "best" means Fable when available, and an allowlist cannot name it.
  assert.ok(!values.includes('best'));
  for (const kept of ['opus', 'sonnet', 'sonnet[1m]', 'haiku', 'opusplan', 'claude-opus-5-5', 'claude-opus-4-6',
    'claude-sonnet-5', 'claude-haiku-4-5-20251001']) {
    assert.ok(values.includes(kept), kept);
  }
});

test('a version entry allows that version and the ids that extend it', () => {
  const values = allowedValues({ available: ['claude-opus-5', 'claude-haiku-4-5'] });

  // "claude-opus-5" also allows "claude-opus-5-5"; the alias stays because it
  // resolves to the newest version the list allows.
  assert.deepEqual(
    values,
    ['default', 'opus', 'opus[1m]', 'haiku', 'claude-opus-5-5', 'claude-opus-5', 'claude-haiku-4-5-20251001']
      .filter((value) => allValues.includes(value))
      .sort((left, right) => allValues.indexOf(left) - allValues.indexOf(right)),
  );
});

test('exact matching stops a version entry from allowing a later minor version', () => {
  const values = allowedValues({ available: ['claude-opus-5', 'opus-4-6'], match: 'exact' });

  assert.ok(values.includes('claude-opus-5'));
  assert.ok(values.includes('claude-opus-4-6'));
  assert.ok(!values.includes('claude-opus-5-5'));
  assert.ok(!values.includes('claude-opus-4-7'));
});

test('an empty allowlist leaves only the default model', () => {
  assert.deepEqual(allowedValues({ available: [] }), ['default']);
});

test('a denied model is hidden even when the allowlist covers it', () => {
  const values = allowedValues({ available: ['opus', 'fable'], denied: ['claude-opus-5', 'fable'] });

  // "claude-opus-5" blocks Opus 5 and its later minor versions, not Opus 4.x.
  assert.ok(!values.includes('claude-opus-5'));
  assert.ok(!values.includes('claude-opus-5-5'));
  assert.ok(values.includes('claude-opus-4-8'));
  // The alias steps down to a version that is still allowed.
  assert.ok(values.includes('opus'));
  // "opusplan" switches between Opus and Sonnet, and Sonnet is not allowed here.
  assert.ok(!values.includes('opusplan'));
  assert.deepEqual(values.filter((value) => value.includes('fable')), []);
});

test('a name outside the Claude families is never hidden', () => {
  const custom = [{ value: 'route/claude-opus-5', label: 'Gateway Opus' }, { value: 'Claude Sonnet 5.5', label: 'Gateway' }];

  assert.deepEqual(
    claudeModelRestrictionsService.filterOptions(custom, { available: ['haiku'], match: 'prefix', denied: [] }),
    custom,
  );
});

test('no settings file means no restrictions', async () => {
  assert.equal(await readRestrictionsFrom({}), null);
  assert.equal(await readRestrictionsFrom({ remote: {}, managed: { permissions: {} }, user: { model: 'opus' } }), null);
});

test('a managed allowlist replaces the one in the user settings', async () => {
  assert.deepEqual(
    await readRestrictionsFrom({ managed: { availableModels: ['sonnet'] }, user: { availableModels: ['opus'] } }),
    { available: ['sonnet'], match: 'prefix', denied: [] },
  );
  // Server-managed settings come before the file installed on the machine.
  assert.deepEqual(
    await readRestrictionsFrom({
      remote: { availableModels: ['haiku'], availableModelsMatch: 'exact' },
      managed: { availableModels: ['sonnet'], deniedModels: ['claude-haiku-4-5'] },
    }),
    { available: ['haiku'], match: 'exact', denied: ['claude-haiku-4-5'] },
  );
});

test('the user settings set an allowlist when no managed file does, but cannot deny or change matching', async () => {
  assert.deepEqual(
    await readRestrictionsFrom({ user: { availableModels: ['opus'], deniedModels: ['sonnet'], availableModelsMatch: 'exact' } }),
    { available: ['opus'], match: 'prefix', denied: [] },
  );
});

test('the Claude model catalog is served with the restrictions applied', async () => {
  const models = new ClaudeProviderModels({
    readBedrockTarget: async () => null,
    readModelRestrictions: async () => ({ available: ['sonnet'], match: 'prefix', denied: [] }),
  });

  const catalog = await models.getSupportedModels();

  assert.equal(catalog.DEFAULT, CLAUDE_PREDEFINED_MODELS.DEFAULT);
  assert.deepEqual(
    catalog.OPTIONS.map((option) => option.value),
    allValues.filter((value) => value === 'default' || value.includes('sonnet')),
  );
  // The shared built-in catalog itself is left as it was.
  assert.equal(CLAUDE_PREDEFINED_MODELS.OPTIONS.length, allValues.length);
});
