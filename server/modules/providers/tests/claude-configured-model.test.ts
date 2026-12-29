import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { afterEach, beforeEach } from 'node:test';

import { readClaudeConfiguredModel } from '@/modules/providers/list/claude/claude-configured-model.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import { mapCliOptionsToSDK, queryClaudeSDK } from '@/modules/providers/list/claude/claude-runtime.provider.js';
import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import type { NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

/**
 * "Default" in the model picker has to mean the CLI's own default. Sent as
 * `--model default` it asked for the account's default instead and skipped
 * the model the user set in their Claude settings, so a gateway that serves
 * its own model names answered every message with an error (#1543).
 *
 * The order the settings are read in is the CLI's, as observed by running
 * Claude Code 2.1.355 against a local server that records the model asked for.
 */

let configDirectory: string;
let projectDirectory: string;
let savedConfigDirectory: string | undefined;
let savedEnvironmentModel: string | undefined;

const writeJson = async (filePath: string, value: unknown) => {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(value));
};
const writeUserSettings = (value: unknown) => writeJson(path.join(configDirectory, 'settings.json'), value);
const writeProjectSettings = (value: unknown) => writeJson(path.join(projectDirectory, '.claude', 'settings.json'), value);
const writeLocalSettings = (value: unknown) => writeJson(path.join(projectDirectory, '.claude', 'settings.local.json'), value);

beforeEach(async () => {
  configDirectory = await mkdtemp(path.join(os.tmpdir(), 'claude-configured-model-home-'));
  projectDirectory = await mkdtemp(path.join(os.tmpdir(), 'claude-configured-model-project-'));
  savedConfigDirectory = process.env.CLAUDE_CONFIG_DIR;
  savedEnvironmentModel = process.env.ANTHROPIC_MODEL;
  process.env.CLAUDE_CONFIG_DIR = configDirectory;
  delete process.env.ANTHROPIC_MODEL;
});

afterEach(async () => {
  if (savedConfigDirectory === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDirectory;
  if (savedEnvironmentModel === undefined) delete process.env.ANTHROPIC_MODEL;
  else process.env.ANTHROPIC_MODEL = savedEnvironmentModel;
  await rm(configDirectory, { recursive: true, force: true });
  await rm(projectDirectory, { recursive: true, force: true });
});

test('nothing configured means no model of the user\'s own', async () => {
  assert.equal(await readClaudeConfiguredModel(projectDirectory, {}), undefined);

  await writeUserSettings({ permissions: { allow: [] } });
  assert.equal(await readClaudeConfiguredModel(projectDirectory, {}), undefined);
});

test('the model of the user settings file is the configured one', async () => {
  await writeUserSettings({ model: 'my-gateway-model' });

  assert.equal(await readClaudeConfiguredModel(projectDirectory, {}), 'my-gateway-model');
  // A run without a project directory still has the user's file.
  assert.equal(await readClaudeConfiguredModel(undefined, {}), 'my-gateway-model');
});

test('a project\'s settings win over the user\'s, and its local file over its shared one', async () => {
  await writeUserSettings({ model: 'user-model' });
  await writeProjectSettings({ model: 'project-model' });
  assert.equal(await readClaudeConfiguredModel(projectDirectory, {}), 'project-model');

  await writeLocalSettings({ model: 'local-model' });
  assert.equal(await readClaudeConfiguredModel(projectDirectory, {}), 'local-model');
});

test('ANTHROPIC_MODEL wins over a settings model, and the settings env block over the inherited one', async () => {
  await writeUserSettings({ model: 'settings-model' });
  assert.equal(
    await readClaudeConfiguredModel(projectDirectory, { ANTHROPIC_MODEL: 'inherited-model' }),
    'inherited-model',
  );

  await writeUserSettings({ model: 'settings-model', env: { ANTHROPIC_MODEL: 'settings-env-model' } });
  assert.equal(
    await readClaudeConfiguredModel(projectDirectory, { ANTHROPIC_MODEL: 'inherited-model' }),
    'settings-env-model',
  );
});

test('a file that cannot be read as settings configures nothing', async () => {
  await mkdir(configDirectory, { recursive: true });
  await writeFile(path.join(configDirectory, 'settings.json'), '{ not json');
  assert.equal(await readClaudeConfiguredModel(projectDirectory, {}), undefined);

  await writeUserSettings({ model: 42, env: 'nope' });
  assert.equal(await readClaudeConfiguredModel(projectDirectory, {}), undefined);

  // The alias names no model of its own.
  await writeUserSettings({ model: ' default ' });
  assert.equal(await readClaudeConfiguredModel(projectDirectory, {}), undefined);
});

test('"Default" runs the configured model, and a picked model is left alone', () => {
  assert.equal(mapCliOptionsToSDK({ model: 'default', configuredModel: 'my-gateway-model' }).model, 'my-gateway-model');
  assert.equal(mapCliOptionsToSDK({ configuredModel: 'my-gateway-model' }).model, 'my-gateway-model');
  assert.equal(mapCliOptionsToSDK({ model: 'sonnet', configuredModel: 'my-gateway-model' }).model, 'sonnet');
  // With nothing configured the alias goes out as before.
  assert.equal(mapCliOptionsToSDK({ model: 'default' }).model, 'default');
  assert.equal(mapCliOptionsToSDK({}).model, 'default');
});

test('the effort picked for "Default" still applies when a configured model runs', () => {
  const options = mapCliOptionsToSDK({ model: 'default', configuredModel: 'my-gateway-model', effort: 'low' });

  assert.equal(options.model, 'my-gateway-model');
  assert.equal(options.effort, 'low');
});

/** Starts one chat turn and returns the options the SDK was started with. */
async function startTurn(model: string | undefined): Promise<Record<string, unknown>> {
  let started: Record<string, unknown> | null = null;
  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt, options }) => {
    started = options as Record<string, unknown>;
    void (async () => {
      for await (const _message of prompt) { /* the CLI reads its stdin */ }
    })();
    const iterator = (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'native-configured-model' };
      yield {
        type: 'result', subtype: 'success', session_id: 'native-configured-model', is_error: false, result: 'ok',
      };
    })();
    return Object.assign(iterator, { interrupt: async () => {}, stopTask: async () => {} }) as never;
  };
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async (_sessionId, requestedModel) => requestedModel ?? undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    createQuery,
  };
  const writer = { send: (_message: NormalizedMessage) => {}, userId: null };

  await queryClaudeSDK(
    'hello',
    { sessionId: `app-configured-model-${model}`, cwd: projectDirectory, model },
    writer as never,
    context,
  );
  assert.ok(started, 'the SDK was never started');
  return started;
}

test('a chat turn on "Default" starts the CLI with the model from the user\'s settings', async () => {
  await writeUserSettings({ model: 'my-gateway-model' });

  assert.equal((await startTurn('default')).model, 'my-gateway-model');
  assert.equal((await startTurn(undefined)).model, 'my-gateway-model');
  assert.equal((await startTurn('sonnet')).model, 'sonnet');
});

test('a chat turn on "Default" with nothing configured still asks for the default', async () => {
  assert.equal((await startTurn('default')).model, 'default');
});
