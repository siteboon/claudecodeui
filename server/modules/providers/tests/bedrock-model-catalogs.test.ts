import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  CLAUDE_PREDEFINED_MODELS,
  ClaudeProviderModels,
} from '@/modules/providers/list/claude/claude-models.provider.js';
import {
  CODEX_PREDEFINED_MODELS,
  CodexProviderModels,
} from '@/modules/providers/list/codex/codex-models.provider.js';
import { createBedrockModelsService } from '@/modules/providers/services/bedrock-models.service.js';
import type { BedrockTarget } from '@/shared/types.js';

// While a provider's CLI runs on Amazon Bedrock, its models adapter lists
// Bedrock's models. These tests run the adapters over the real Bedrock models
// service, with Bedrock itself replaced by canned answers.

// Keeps the Claude settings of the machine running the tests out of them.
const noRestrictions = async () => null;

const NOW = new Date('2026-12-03T00:00:00.000Z');

type BedrockAnswers = {
  inferenceProfiles?: unknown[];
  foundationModels?: unknown[];
  mantleModels?: unknown[];
  /** Answers every request with this status and an AWS error body. */
  refuseWith?: number;
};

/**
 * Builds a Bedrock models service over an in-memory `app_config` and a `fetch`
 * that answers from `answers`. `withKeys: false` makes the profile's
 * credentials fail to resolve, the state of an expired SSO session.
 */
const withBedrock = async (
  answers: BedrockAnswers,
  run: (bedrock: { loadCatalog: ReturnType<typeof createBedrockModelsService>['loadCatalog']; requests: string[] }) => Promise<void>,
  { withKeys = true, env }: { withKeys?: boolean; env?: NodeJS.ProcessEnv } = {},
) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'bedrock-catalogs-test-'));
  const credentialsPath = path.join(directory, 'credentials');
  await writeFile(
    credentialsPath,
    '[example-profile]\naws_access_key_id = AKIDEXAMPLE\naws_secret_access_key = example-secret\n',
  );

  const requests: string[] = [];
  const values = new Map<string, string>();
  const service = createBedrockModelsService({
    settings: {
      get: (key) => values.get(key) ?? null,
      set: (key, value) => {
        values.set(key, value);
      },
    },
    env: { AWS_SHARED_CREDENTIALS_FILE: credentialsPath, AWS_CONFIG_FILE: path.join(directory, 'config'), ...env },
    ...(withKeys
      ? {}
      : {
          resolveProfileCredentials: async () => {
            throw new Error('The SSO session associated with this profile has expired.');
          },
        }),
    now: () => NOW,
    fetch: (async (input: Parameters<typeof fetch>[0]) => {
      const url = new URL(String(input));
      requests.push(`${url.host}${url.pathname}`);
      if (answers.refuseWith) {
        return new Response(JSON.stringify({ message: 'User is not authorized' }), { status: answers.refuseWith });
      }
      const body = url.pathname === '/inference-profiles'
        ? { inferenceProfileSummaries: answers.inferenceProfiles ?? [] }
        : url.pathname === '/foundation-models'
          ? { modelSummaries: answers.foundationModels ?? [] }
          : { data: answers.mantleModels ?? [] };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch,
  });

  try {
    await run({ loadCatalog: service.loadCatalog, requests });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const inferenceProfile = (id: string, modelId: string, createdAt: string) => ({
  inferenceProfileId: id,
  description: `Routes requests to ${modelId}.`,
  status: 'ACTIVE',
  createdAt,
  models: [{ modelArn: `arn:aws:bedrock:us-east-1::foundation-model/${modelId}` }],
});

const foundationModel = (modelId: string, modelName: string, status = 'ACTIVE') => ({
  modelId,
  modelName,
  modelLifecycle: { status },
});

const CLAUDE_TARGET: BedrockTarget = { endpoint: 'runtime', profile: 'example-profile', region: 'us-east-1' };

const CLAUDE_ANSWERS: BedrockAnswers = {
  inferenceProfiles: [
    inferenceProfile('us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'anthropic.claude-sonnet-4-5-20250929-v1:0', '2025-09-29T00:00:00Z'),
    inferenceProfile('us.anthropic.claude-fable-5-2', 'anthropic.claude-fable-5-2', '2026-11-06T06:22:39Z'),
    // Bedrock keeps the profile of a retired model. Its foundation model is no longer listed.
    inferenceProfile('us.anthropic.claude-3-haiku-20240307-v1:0', 'anthropic.claude-3-haiku-20240307-v1:0', '2024-08-26T00:00:00Z'),
    inferenceProfile('us.openai.gpt-6-sol', 'openai.gpt-6-sol', '2026-09-22T18:15:28Z'),
    inferenceProfile('us.anthropic.claude-opus-4-6-v1', 'anthropic.claude-opus-4-6-v1', '2026-02-03T19:06:46Z'),
    inferenceProfile('global.anthropic.claude-fable-5-2', 'anthropic.claude-fable-5-2', '2026-11-06T06:22:40Z'),
    inferenceProfile('us.anthropic.claude-opus-4-5-20251101-v1:0', 'anthropic.claude-opus-4-5-20251101-v1:0', '2025-11-24T00:00:00Z'),
  ],
  foundationModels: [
    foundationModel('anthropic.claude-fable-5-2', 'Claude Fable 5.2'),
    foundationModel('anthropic.claude-opus-4-6-v1', 'Claude Opus 4.6'),
    foundationModel('anthropic.claude-opus-4-5-20251101-v1:0', 'Claude Opus 4.5'),
    foundationModel('anthropic.claude-sonnet-4-5-20250929-v1:0', 'Claude Sonnet 4.5', 'LEGACY'),
  ],
};

const CLAUDE_ALIASES = ['default', 'best', 'fable', 'sonnet', 'sonnet[1m]', 'opus', 'opus[1m]', 'haiku', 'opusplan'];

test('Claude off Bedrock answers with the built-in catalog', async () => {
  const models = new ClaudeProviderModels({ readBedrockTarget: async () => null, readModelRestrictions: noRestrictions });

  assert.equal(await models.getSupportedModels(), CLAUDE_PREDEFINED_MODELS);
  assert.equal(await models.refreshSupportedModels(), CLAUDE_PREDEFINED_MODELS);
});

test('Claude on Bedrock lists the aliases, then one row per Anthropic inference profile whose model Bedrock lists', async () => {
  await withBedrock(CLAUDE_ANSWERS, async ({ loadCatalog }) => {
    const models = new ClaudeProviderModels({
      readBedrockTarget: async () => CLAUDE_TARGET,
      loadBedrockCatalog: loadCatalog,
      readModelRestrictions: noRestrictions,
    });

    const catalog = await models.getSupportedModels();

    assert.deepEqual(catalog.OPTIONS.map((option) => option.value), [
      ...CLAUDE_ALIASES,
      // Releases the built-in catalog pins, in its order, then the rest newest first.
      'global.anthropic.claude-fable-5-2',
      'us.anthropic.claude-fable-5-2',
      'us.anthropic.claude-opus-4-6-v1',
      'us.anthropic.claude-opus-4-5-20251101-v1:0',
      'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
    ]);
    assert.equal(catalog.DEFAULT, 'default');
    assert.deepEqual(catalog.BEDROCK, { region: 'us-east-1', refreshedAt: '2026-12-03T00:00:00.000Z' });

    const row = (value: string) => catalog.OPTIONS.find((option) => option.value === value);
    assert.equal(row('global.anthropic.claude-fable-5-2')?.label, 'Fable 5.2 (Global)');
    assert.equal(row('us.anthropic.claude-fable-5-2')?.label, 'Fable 5.2 (US)');
    assert.equal(row('us.anthropic.claude-fable-5-2')?.description, 'Routes requests to anthropic.claude-fable-5-2.');
    assert.equal(row('us.anthropic.claude-opus-4-6-v1')?.label, 'Opus 4.6 (US)');
    assert.equal(
      row('us.anthropic.claude-sonnet-4-5-20250929-v1:0')?.description,
      'Routes requests to anthropic.claude-sonnet-4-5-20250929-v1:0. Legacy on Amazon Bedrock.',
    );
  });
});

test('a Claude Bedrock row takes the effort control of the same release in the built-in catalog', async () => {
  await withBedrock(CLAUDE_ANSWERS, async ({ loadCatalog }) => {
    const models = new ClaudeProviderModels({
      readBedrockTarget: async () => CLAUDE_TARGET,
      loadBedrockCatalog: loadCatalog,
      readModelRestrictions: noRestrictions,
    });

    const catalog = await models.getSupportedModels();
    const row = (value: string) => catalog.OPTIONS.find((option) => option.value === value);
    const builtIn = (value: string) => CLAUDE_PREDEFINED_MODELS.OPTIONS.find((option) => option.value === value);

    assert.deepEqual(row('us.anthropic.claude-fable-5-2')?.effort, builtIn('claude-fable-5-2')?.effort);
    assert.deepEqual(row('us.anthropic.claude-opus-4-6-v1')?.effort, builtIn('claude-opus-4-6')?.effort);
    // Copies: a change to one row's levels reaches no other row.
    assert.notEqual(row('us.anthropic.claude-fable-5-2')?.effort?.values, builtIn('claude-fable-5-2')?.effort?.values);
    assert.notEqual(
      row('us.anthropic.claude-fable-5-2')?.effort?.values,
      row('global.anthropic.claude-fable-5-2')?.effort?.values,
    );
    // The built-in catalog pins no Opus 4.5.
    assert.equal(row('us.anthropic.claude-opus-4-5-20251101-v1:0')?.effort, undefined);
  });
});

test('Claude on Bedrock keeps the built-in catalog while Bedrock cannot be listed, and carries the reason', async () => {
  await withBedrock({ refuseWith: 403 }, async ({ loadCatalog }) => {
    const models = new ClaudeProviderModels({
      readBedrockTarget: async () => CLAUDE_TARGET,
      loadBedrockCatalog: loadCatalog,
      readModelRestrictions: noRestrictions,
    });

    const catalog = await models.getSupportedModels();

    assert.equal(catalog.OPTIONS, CLAUDE_PREDEFINED_MODELS.OPTIONS);
    assert.equal(catalog.DEFAULT, 'default');
    assert.deepEqual(catalog.BEDROCK, {
      region: 'us-east-1',
      refreshedAt: null,
      error: 'Amazon Bedrock answered 403 for bedrock.us-east-1.amazonaws.com/inference-profiles: User is not authorized',
    });
  });
});

test('Claude lists Bedrock once, answers later reads from the stored catalog, and lists again on a refresh', async () => {
  await withBedrock(CLAUDE_ANSWERS, async ({ loadCatalog, requests }) => {
    const models = new ClaudeProviderModels({
      readBedrockTarget: async () => CLAUDE_TARGET,
      loadBedrockCatalog: loadCatalog,
      readModelRestrictions: noRestrictions,
    });

    await models.getSupportedModels();
    await models.getSupportedModels();
    assert.deepEqual(requests, [
      'bedrock.us-east-1.amazonaws.com/inference-profiles',
      'bedrock.us-east-1.amazonaws.com/foundation-models',
    ]);

    const refreshed = await models.refreshSupportedModels();
    assert.equal(requests.length, 4);
    assert.equal(refreshed.OPTIONS.length, CLAUDE_ALIASES.length + 5);
  });
});

/** One model of `codex debug models`, with the fields the adapter reads and one it must ignore. */
const cliModel = (
  slug: string,
  displayName: string,
  { visibility = 'list', efforts = ['low', 'medium', 'high'] }: { visibility?: string; efforts?: string[] } = {},
) => ({
  slug,
  display_name: displayName,
  description: `${displayName}, as the CLI describes it.`,
  visibility,
  default_reasoning_level: 'medium',
  supported_reasoning_levels: efforts.map((effort) => ({ effort, description: `${effort} reasoning` })),
  base_instructions: 'A long prompt.',
});

const MANTLE_TARGET: BedrockTarget = { endpoint: 'mantle', profile: 'example-profile', region: 'us-east-1' };

const MANTLE_CLI_CATALOG = {
  models: [
    cliModel('openai.gpt-6.2-sol', 'GPT-6.2 Sol', { efforts: ['low', 'medium', 'high', 'xhigh'] }),
    cliModel('openai.gpt-6-astra', 'GPT-6-Astra'),
    cliModel('openai.gpt-6-luna', 'GPT-6 Luna'),
    cliModel('openai.gpt-5.5', 'GPT-5.5'),
    cliModel('openai.codex-auto-review', 'Codex Auto Review', { visibility: 'hide' }),
  ],
};

const MANTLE_ANSWERS: BedrockAnswers = {
  mantleModels: [
    { id: 'openai.gpt-6-astra', status: 'available' },
    { id: 'openai.gpt-6.2-sol', status: 'available' },
    { id: 'openai.gpt-5.5', status: 'unavailable', status_reason: 'Not available under data retention mode.' },
    // On Mantle, and no model of the Codex CLI.
    { id: 'openai.gpt-oss-120b', status: 'available' },
    { id: 'openai.codex-auto-review', status: 'available' },
  ],
};

test('Codex off Bedrock answers with the built-in catalog', async () => {
  const models = new CodexProviderModels({ readBedrockTarget: async () => null });

  assert.equal(await models.getSupportedModels(), CODEX_PREDEFINED_MODELS);
  assert.equal(await models.refreshSupportedModels(), CODEX_PREDEFINED_MODELS);
});

test('Codex on amazon-bedrock lists the models the CLI knows for it and Mantle reports as available', async () => {
  await withBedrock(MANTLE_ANSWERS, async ({ loadCatalog, requests }) => {
    const models = new CodexProviderModels({
      readBedrockTarget: async () => MANTLE_TARGET,
      loadBedrockCatalog: loadCatalog,
      readCliCatalog: async () => MANTLE_CLI_CATALOG,
      readConfiguredModel: async () => 'openai.gpt-6-astra',
    });

    const catalog = await models.getSupportedModels();

    assert.deepEqual(catalog.OPTIONS, [
      {
        // The built-in catalog has no GPT-6.2 Sol: the CLI's name and description stand.
        value: 'openai.gpt-6.2-sol',
        label: 'GPT-6.2 Sol',
        description: 'GPT-6.2 Sol, as the CLI describes it.',
        effort: { default: 'medium', values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] },
      },
      {
        // Label and description of the built-in `gpt-6-astra`, effort levels of the CLI.
        value: 'openai.gpt-6-astra',
        label: 'GPT-6 Astra',
        description: 'Our most capable model for complex, demanding work.',
        effort: { default: 'medium', values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
      },
    ]);
    assert.equal(catalog.DEFAULT, 'openai.gpt-6-astra');
    assert.deepEqual(catalog.BEDROCK, { region: 'us-east-1', refreshedAt: '2026-12-03T00:00:00.000Z' });
    assert.deepEqual(requests, ['bedrock-mantle.us-east-1.api.aws/v1/models']);
  });
});

test('the Codex default is the first listed model when config.toml names one Bedrock does not list', async () => {
  await withBedrock(MANTLE_ANSWERS, async ({ loadCatalog }) => {
    const models = new CodexProviderModels({
      readBedrockTarget: async () => MANTLE_TARGET,
      loadBedrockCatalog: loadCatalog,
      readCliCatalog: async () => MANTLE_CLI_CATALOG,
      readConfiguredModel: async () => 'gpt-5.6-sol',
    });

    assert.equal((await models.getSupportedModels()).DEFAULT, 'openai.gpt-6.2-sol');
  });
});

test('Codex on amazon-bedrock-runtime lists the CLI models that have an active inference profile, with the geography', async () => {
  await withBedrock(
    {
      inferenceProfiles: [
        inferenceProfile('us.openai.gpt-6-sol', 'openai.gpt-6-sol', '2026-09-22T18:15:28Z'),
        inferenceProfile('global.openai.gpt-6-sol', 'openai.gpt-6-sol', '2026-09-22T18:15:28Z'),
        inferenceProfile('us.anthropic.claude-fable-5-2', 'anthropic.claude-fable-5-2', '2026-11-06T06:22:39Z'),
      ],
    },
    async ({ loadCatalog, requests }) => {
      const models = new CodexProviderModels({
        readBedrockTarget: async () => ({ ...MANTLE_TARGET, endpoint: 'runtime' }),
        loadBedrockCatalog: loadCatalog,
        readCliCatalog: async () => ({
          models: [
            cliModel('global.openai.gpt-6-sol', 'GPT-6 Sol'),
            cliModel('us.openai.gpt-6-sol', 'GPT-6 Sol'),
            cliModel('us.openai.gpt-6-luna', 'GPT-6 Luna'),
          ],
        }),
        readConfiguredModel: async () => undefined,
      });

      const catalog = await models.getSupportedModels();

      assert.deepEqual(
        catalog.OPTIONS.map((option) => [option.value, option.label]),
        [
          ['global.openai.gpt-6-sol', 'GPT-6 Sol (Global)'],
          ['us.openai.gpt-6-sol', 'GPT-6 Sol (US)'],
        ],
      );
      assert.equal(catalog.DEFAULT, 'global.openai.gpt-6-sol');
      assert.deepEqual(requests, ['bedrock.us-east-1.amazonaws.com/inference-profiles']);
    },
  );
});

test('Codex keeps every model the CLI lists when Bedrock cannot be asked, and carries the reason', async () => {
  await withBedrock(
    MANTLE_ANSWERS,
    async ({ loadCatalog, requests }) => {
      const models = new CodexProviderModels({
        readBedrockTarget: async () => MANTLE_TARGET,
        loadBedrockCatalog: loadCatalog,
        readCliCatalog: async () => MANTLE_CLI_CATALOG,
        readConfiguredModel: async () => undefined,
      });

      const catalog = await models.getSupportedModels();

      assert.deepEqual(
        catalog.OPTIONS.map((option) => option.value),
        ['openai.gpt-6.2-sol', 'openai.gpt-6-astra', 'openai.gpt-6-luna', 'openai.gpt-5.5'],
      );
      assert.equal(catalog.BEDROCK?.refreshedAt, null);
      assert.match(catalog.BEDROCK?.error ?? '', /AWS credentials for profile "example-profile" could not be resolved: The SSO session/);
      assert.equal(requests.length, 0);
    },
    { withKeys: false },
  );
});

test('a Codex credential command isolates CLI-only reads and refreshes from the ambient profile catalog', async () => {
  const sol = 'us.openai.gpt-6-sol';
  const luna = 'us.openai.gpt-6-luna';
  await withBedrock(
    { inferenceProfiles: [inferenceProfile(sol, 'openai.gpt-6-sol', NOW.toISOString())] },
    async ({ loadCatalog, requests }) => {
      const runtime: BedrockTarget = { endpoint: 'runtime', region: 'us-east-1' };
      let target = runtime;
      let cliReads = 0;
      const models = new CodexProviderModels({
        readBedrockTarget: async () => target,
        loadBedrockCatalog: loadCatalog,
        readCliCatalog: async () => {
          cliReads++;
          return { models: [cliModel(sol, 'Sol'), cliModel(luna, 'Luna')] };
        },
        readConfiguredModel: async () => luna,
      });

      const verified = await models.getSupportedModels();
      assert.equal(verified.BEDROCK?.refreshedAt, NOW.toISOString());
      assert.deepEqual(verified.OPTIONS.map(({ value }) => value), [sol]);
      assert.equal(requests.length, 1);

      target = { ...runtime, authentication: 'command' };
      const local = await models.getSupportedModels();
      assert.deepEqual(local.OPTIONS.map(({ value }) => value), [sol, luna]);
      assert.equal(local.DEFAULT, luna);
      assert.equal(local.BEDROCK?.refreshedAt, null);
      assert.match(local.BEDROCK?.error ?? '', /unverified.*credential command/i);
      assert.deepEqual(await models.getSupportedModels(), local);
      assert.equal(cliReads, 2);
      assert.deepEqual(await models.refreshSupportedModels(), local);
      assert.equal(cliReads, 3);
      assert.equal(requests.length, 1);

      target = runtime;
      assert.deepEqual(await models.getSupportedModels(), verified);
    },
    { env: { AWS_PROFILE: 'example-profile' } },
  );
});

test('Codex falls back to the built-in catalog when the CLI cannot list its models', async () => {
  await withBedrock(MANTLE_ANSWERS, async ({ loadCatalog }) => {
    const models = new CodexProviderModels({
      readBedrockTarget: async () => MANTLE_TARGET,
      loadBedrockCatalog: loadCatalog,
      readCliCatalog: async () => {
        throw new Error('The Codex CLI is not installed.');
      },
      readConfiguredModel: async () => 'openai.gpt-6-astra',
    });

    const catalog = await models.getSupportedModels();

    assert.equal(catalog.OPTIONS, CODEX_PREDEFINED_MODELS.OPTIONS);
    assert.equal(catalog.DEFAULT, CODEX_PREDEFINED_MODELS.DEFAULT);
    assert.deepEqual(catalog.BEDROCK, {
      region: 'us-east-1',
      refreshedAt: null,
      error: 'The Codex CLI is not installed.',
    });
  });
});

test('a Codex credential command keeps the configured default and reports an empty or failed CLI catalog', async () => {
  await withBedrock({}, async ({ loadCatalog, requests }) => {
    let cliCatalog: unknown;
    const model = 'us.openai.gpt-6-sol';
    const models = new CodexProviderModels({
      readBedrockTarget: async () => ({ endpoint: 'runtime', authentication: 'command' }),
      loadBedrockCatalog: loadCatalog,
      readCliCatalog: async () => {
        if (!cliCatalog) throw new Error('Codex CLI unavailable');
        return cliCatalog;
      },
      readConfiguredModel: async () => model,
    });
    const failed = await models.getSupportedModels();
    assert.deepEqual(failed.OPTIONS, []);
    assert.equal(failed.DEFAULT, model);
    assert.equal(failed.BEDROCK?.refreshedAt, null);
    assert.equal(failed.BEDROCK?.error, 'Codex CLI unavailable');

    cliCatalog = { models: [] };
    const empty = await models.refreshSupportedModels();
    assert.deepEqual(empty.OPTIONS, []);
    assert.match(empty.BEDROCK?.error ?? '', /Codex CLI lists no models/);
    assert.equal(empty.BEDROCK?.refreshedAt, null);

    cliCatalog = { models: [cliModel(model, 'Sol')] };
    const recovered = await models.refreshSupportedModels();
    assert.deepEqual(recovered.OPTIONS.map(({ value }) => value), [model]);
    assert.equal(recovered.BEDROCK?.refreshedAt, null);
    assert.deepEqual(requests, []);
  });
});

test('Codex asks the CLI and Bedrock once, and again on a refresh', async () => {
  await withBedrock(MANTLE_ANSWERS, async ({ loadCatalog, requests }) => {
    let cliReads = 0;
    const models = new CodexProviderModels({
      readBedrockTarget: async () => MANTLE_TARGET,
      loadBedrockCatalog: loadCatalog,
      readCliCatalog: async () => {
        cliReads += 1;
        return MANTLE_CLI_CATALOG;
      },
      readConfiguredModel: async () => undefined,
    });

    await models.getSupportedModels();
    await models.getSupportedModels();
    assert.equal(cliReads, 1);
    assert.equal(requests.length, 1);

    await models.refreshSupportedModels();
    assert.equal(cliReads, 2);
    assert.equal(requests.length, 2);
  });
});
