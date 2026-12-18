import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import TOML from '@iarna/toml';

import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import { CodexProviderAuth } from '@/modules/providers/list/codex/codex-auth.provider.js';
import { CODEX_PREDEFINED_MODELS, CodexProviderModels, configureCodexBedrockRuntime } from '@/modules/providers/list/codex/codex-models.provider.js';

const require = createRequire(import.meta.url);

const findCodexModel = (value: string) =>
  CODEX_PREDEFINED_MODELS.OPTIONS.find((option) => option.value === value);

/**
 * Runs the Codex CLI that chats spawn, with a throwaway CODEX_HOME so no user
 * config or login is read. The SDK spawns the native binary of the
 * `@openai/codex-<platform>` package installed next to the `@openai/codex` it
 * resolves; that package's own launcher, resolved the same way, runs it too.
 */
const runChatCodexCli = async (args: string[]): Promise<string> => {
  const sdkRequire = createRequire(import.meta.resolve('@openai/codex-sdk'));
  const packageJsonPath = sdkRequire.resolve('@openai/codex/package.json');
  const { bin } = sdkRequire('@openai/codex/package.json') as { bin: { codex: string } };
  const codexHome = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-codex-models-'));
  try {
    await writeFile(path.join(codexHome, 'config.toml'), TOML.stringify({ sqlite_home: codexHome, log_dir: codexHome }));
    return execFileSync(process.execPath, [path.join(path.dirname(packageJsonPath), bin.codex), ...args], {
      encoding: 'utf8',
      env: { ...process.env, CODEX_HOME: codexHome, CODEX_SQLITE_HOME: codexHome },
      // Piped, not inherited: the CLI warns on stderr that it skips its helper
      // binaries under a temp CODEX_HOME, which these commands do not need.
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    });
  } finally {
    await rm(codexHome, { recursive: true, force: true });
  }
};

test('migrates the active Codex home to Runtime while keeping explicit AWS settings and unrelated configuration', async () => {
  const codexHome = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-bedrock-runtime-'));
  const configPath = path.join(codexHome, 'config.toml');
  // System settings can point Runtime and local storage outside the fixture.
  const before = [
    '# Preserve this comment.',
    `sqlite_home = ${JSON.stringify(codexHome)}`,
    `log_dir = ${JSON.stringify(codexHome)}`,
    'model_provider = "amazon-bedrock"',
    'model = "openai.gpt-6-astra"',
    'model_reasoning_effort = "high"',
    '[model_providers.amazon-bedrock.aws]',
    'profile = "example"',
    'region = "us-east-1"',
    '[model_providers.amazon-bedrock-runtime.aws]',
    'profile = "runtime-profile"',
    'region = "us-west-2"',
    '',
  ].join('\n');
  const previousHomes = {
    CODEX_HOME: process.env.CODEX_HOME,
    CODEX_SQLITE_HOME: process.env.CODEX_SQLITE_HOME,
  };
  try {
    process.env.CODEX_HOME = codexHome;
    process.env.CODEX_SQLITE_HOME = codexHome;
    await writeFile(configPath, before);
    const ids = await configureCodexBedrockRuntime();
    const model = 'us.openai.gpt-6-astra';
    assert.ok(ids?.includes(model));
    await assert.rejects(configureCodexBedrockRuntime('openai.gpt-6-astra'), /does not list/);
    assert.equal(await readFile(configPath, 'utf8'), before);

    await configureCodexBedrockRuntime(model);
    const auth = new CodexProviderAuth(path.join(codexHome, 'system.toml'));
    const models = new CodexProviderModels({ readConfiguredModel: () => auth.readConfiguredModel() });
    assert.deepEqual(await auth.readBedrockTarget(), { endpoint: 'runtime', profile: 'runtime-profile', region: 'us-west-2' });
    assert.equal((await models.getCurrentActiveModel()).model, model);
    const after = await readFile(configPath, 'utf8');
    assert.match(after, /# Preserve this comment\./);
    const config = TOML.parse(before);
    assert.deepEqual(TOML.parse(after), {
      ...config,
      model_provider: 'amazon-bedrock-runtime',
      model,
    });
    await configureCodexBedrockRuntime(model);
    assert.equal(await readFile(configPath, 'utf8'), after);
  } finally {
    for (const [key, value] of Object.entries(previousHomes)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(codexHome, { recursive: true, force: true });
  }
});

test('Mantle migration honours the owner of each Runtime AWS setting', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-bedrock-layers-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const machinePath = path.join(dir, 'machine.json');
  const batchPath = path.join(dir, 'batch.json');
  const fixture = path.join(import.meta.dirname, 'fixtures', `bedrock-config-rpc${path.extname(import.meta.filename)}`);
  t.mock.method(codexAppServer, 'resolveCommand', () => ({
    command: process.execPath,
    args: ['--import', import.meta.resolve('tsx/esm'), fixture, machinePath, batchPath],
    // The fixture has no project imports and runs outside the test runner's cwd.
    env: { ...process.env, TSX_TSCONFIG_PATH: undefined },
  }));

  const model = 'us.openai.gpt-6-astra';
  const selection = [
    { keyPath: 'model_provider', value: 'amazon-bedrock-runtime', mergeStrategy: 'replace' },
    { keyPath: 'model', value: model, mergeStrategy: 'replace' },
  ];
  const batch = async () => JSON.parse(await readFile(batchPath, 'utf8'));
  const nextRuntime = { aws: { profile: 'admin-runtime', region: 'us-west-2' } };
  const setup = async (runtime: object, mantle: object = { aws: { profile: 'inherited-mantle' } }) => {
    await rm(batchPath, { force: true });
    await writeFile(machinePath, JSON.stringify({ mantle, runtime, nextRuntime }));
  };

  for (const [key, runtime] of [
    ['profile', { aws: { region: 'us-west-2' } }],
    ['region', { aws: { profile: 'admin-runtime' } }],
  ] as const) {
    await t.test(`a missing ${key} requires a choice before any write, and a retry inherits the machine update`, async () => {
      await setup(runtime);
      await assert.rejects(codexAppServer.setBedrockRuntimeModel(model), (error: Error) => {
        assert.match(error.message, new RegExp(key));
        assert.match(error.message, /--pin-mantle-aws/);
        assert.match(error.message, /--use-runtime-aws/);
        return true;
      });
      await assert.rejects(batch(), { code: 'ENOENT' });
      assert.deepEqual(JSON.parse(await readFile(machinePath, 'utf8')).runtime, nextRuntime);

      await codexAppServer.setBedrockRuntimeModel(model);
      assert.deepEqual(await batch(), { expectedVersion: 'user-version', edits: selection });
    });
  }

  await t.test('choosing Runtime leaves both AWS keys available to the concurrent machine writer', async () => {
    await setup({});
    await codexAppServer.setBedrockRuntimeModel(model, 'use-runtime');
    assert.deepEqual(await batch(), { expectedVersion: 'user-version', edits: selection });
    assert.deepEqual(JSON.parse(await readFile(machinePath, 'utf8')).runtime, nextRuntime);
  });

  await t.test('pinning copies just the missing effective Mantle field into the user batch', async () => {
    await setup({ aws: { region: 'us-west-2' } });
    await codexAppServer.setBedrockRuntimeModel(model, 'pin-mantle');
    assert.deepEqual(await batch(), {
      expectedVersion: 'user-version',
      edits: [...selection, {
        keyPath: 'model_providers.amazon-bedrock-runtime.aws.profile', value: 'inherited-mantle', mergeStrategy: 'replace',
      }],
    });
  });

  await t.test('a Runtime credential exporter keeps its credentials and can pin a missing Region', async () => {
    const exporter = { command: 'runtime-credentials' };
    await setup({ aws: { credential_export: exporter, region: 'us-west-2' } });
    await codexAppServer.setBedrockRuntimeModel(model);
    assert.deepEqual(await batch(), { expectedVersion: 'user-version', edits: selection });

    await setup({ aws: { credential_export: exporter } });
    await assert.rejects(codexAppServer.setBedrockRuntimeModel(model), /missing region configured in Mantle/);
    await assert.rejects(batch(), { code: 'ENOENT' });

    await setup({ aws: { credential_export: exporter } });
    await codexAppServer.setBedrockRuntimeModel(model, 'pin-mantle');
    assert.deepEqual(await batch(), {
      expectedVersion: 'user-version',
      edits: [...selection, {
        keyPath: 'model_providers.amazon-bedrock-runtime.aws.region', value: 'us-east-1', mergeStrategy: 'replace',
      }],
    });
  });

  await t.test('an inherited Runtime auth command keeps AWS settings out of the user batch', async () => {
    for (const choice of [undefined, 'pin-mantle', 'use-runtime'] as const) {
      await setup({ auth: { command: 'runtime-token' } });
      await codexAppServer.setBedrockRuntimeModel(model, choice);
      assert.deepEqual(await batch(), { expectedVersion: 'user-version', edits: selection });
    }
  });

  await t.test('Mantle-only credential helpers leave a configured Runtime migration free to proceed', async () => {
    const mantle = { aws: { credential_export: { command: 'example-helper' }, auth_refresh: { command: 'aws' } } };
    await setup(nextRuntime, mantle);
    await codexAppServer.setBedrockRuntimeModel(model);
    assert.deepEqual(await batch(), { expectedVersion: 'user-version', edits: selection });
  });
});

test('lists GPT-6 Sol and GPT-6 Luna with the effort levels the Codex CLI accepts', () => {
  const sol = findCodexModel('gpt-6-sol');
  assert.equal(sol?.label, 'GPT-6 Sol');
  assert.equal(sol?.effort?.default, 'medium');
  assert.deepEqual(
    sol?.effort?.values.map((effort) => effort.value),
    ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  );

  const luna = findCodexModel('gpt-6-luna');
  assert.equal(luna?.label, 'GPT-6 Luna');
  assert.equal(luna?.effort?.default, 'medium');
  assert.deepEqual(
    luna?.effort?.values.map((effort) => effort.value),
    ['low', 'medium', 'high', 'xhigh', 'max'],
  );
});

test('lists GPT-6.1 Sol and GPT-6.1 Terra with the effort levels the Codex CLI accepts', () => {
  const sol = findCodexModel('gpt-6.1-sol');
  assert.equal(sol?.label, 'GPT-6.1 Sol');
  assert.equal(sol?.effort?.default, 'low');
  assert.deepEqual(
    sol?.effort?.values.map((effort) => effort.value),
    ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  );

  const terra = findCodexModel('gpt-6.1-terra');
  assert.equal(terra?.label, 'GPT-6.1 Terra');
  assert.equal(terra?.effort?.default, 'low');
  assert.deepEqual(
    terra?.effort?.values.map((effort) => effort.value),
    ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  );
});

test('lists only models the bundled Codex CLI has metadata for', async () => {
  // Any other model still runs, but on fallback metadata: the CLI warns "Model
  // metadata ... not found" (the chat never shows it), sends no default effort
  // and leaves tools such as apply_patch out. Codex 0.158.0 dropped gpt-5.4
  // from its bundled catalog. The CLI also matches a model by slug prefix,
  // which hands it another model's metadata, so each entry must be a slug.
  const { models } = JSON.parse(await runChatCodexCli(['debug', 'models', '--bundled'])) as {
    models: Array<{ slug: string }>;
  };
  const bundledSlugs = new Set(models.map((model) => model.slug));
  assert.deepEqual(
    CODEX_PREDEFINED_MODELS.OPTIONS
      .map((option) => option.value)
      .filter((value) => !bundledSlugs.has(value)),
    [],
  );
});

test('defaults Codex chats to a model the picker lists', () => {
  assert.ok(
    CODEX_PREDEFINED_MODELS.OPTIONS.some((option) => option.value === CODEX_PREDEFINED_MODELS.DEFAULT),
    `DEFAULT ${CODEX_PREDEFINED_MODELS.DEFAULT} is not a listed Codex model`,
  );
});

test('bundles a Codex CLI new enough to know the GPT-6.1 Sol and Terra models', () => {
  // The GPT-6.1 models entered the CLI's bundled catalog in 0.160.0. An older
  // CLI still sends the request, but on fallback metadata: it warns
  // "Model metadata ... not found" and quietly drops `ultra` to a lower tier.
  const { version } = require('@openai/codex/package.json') as { version: string };
  const [major, minor] = version.split('.').map(Number);
  assert.ok(major > 0 || minor >= 160, `bundled @openai/codex ${version} predates 0.160.0`);
});

test('bundles a Codex CLI new enough to know the GPT-6 Sol and Luna models', () => {
  // Codex only ships metadata for gpt-6-sol / gpt-6-luna from 0.155.0 on. An
  // older CLI still sends the request, but on fallback metadata: it warns
  // "Model metadata ... not found" and quietly drops `ultra` to `medium`.
  const { version } = require('@openai/codex/package.json') as { version: string };
  const [major, minor] = version.split('.').map(Number);
  assert.ok(major > 0 || minor >= 155, `bundled @openai/codex ${version} predates 0.155.0`);
});
