import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { AutoLearnProvider, ProviderModelsDefinition } from '@/shared/types.js';

import { createAutoLearnService } from '../auto-learn.service.js';

const catalog = (values: string[], defaultValue = values[0]): ProviderModelsDefinition => ({
  OPTIONS: values.map((value) => ({ value, label: value })),
  DEFAULT: defaultValue,
});

const BUILT_IN_CLAUDE = catalog(['default', 'sonnet', 'haiku', 'claude-haiku-5-5']);
const BEDROCK_CLAUDE = catalog([
  'default',
  'haiku',
  'global.anthropic.claude-opus-5-5',
  'us.anthropic.claude-haiku-4-5-20251001-v1:0',
  'global.anthropic.claude-haiku-5-5',
  'us.anthropic.claude-haiku-5-5',
]);
const BUILT_IN_CODEX = catalog(['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-luna', 'gpt-5.6-sol'], 'gpt-5.6-sol');

/** A home with the config directories of the named CLIs, and a service wired to it. */
async function setup(options: {
  clis?: AutoLearnProvider[];
  catalogs?: Partial<Record<AutoLearnProvider, ProviderModelsDefinition>>;
} = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'auto-learn-service-'));
  const hookFiles: Record<AutoLearnProvider, { filePath: string; event: string }> = {
    claude: { filePath: path.join(home, '.claude', 'settings.json'), event: 'SessionEnd' },
    codex: { filePath: path.join(home, '.codex', 'hooks.json'), event: 'Stop' },
  };
  for (const cli of options.clis ?? ['claude', 'codex']) {
    await mkdir(path.dirname(hookFiles[cli].filePath), { recursive: true });
  }
  const dataDirectory = path.join(home, '.cloudcli', 'auto-learn');
  const catalogs = { claude: BUILT_IN_CLAUDE, codex: BUILT_IN_CODEX, ...options.catalogs };
  const catalogRequests: AutoLearnProvider[] = [];
  const service = createAutoLearnService({
    dataDirectory,
    hookFile: (provider) => hookFiles[provider],
    getModels: async (provider) => {
      catalogRequests.push(provider);
      return catalogs[provider];
    },
    resolveCommand: (provider) => (provider === 'claude' ? ['/opt/claude'] : null),
    nodeCommand: '"/usr/bin/node"',
    readHookScript: async () => '// hook script\n',
  });
  return {
    service,
    hookFiles,
    dataDirectory,
    catalogRequests,
    readJson: async (filePath: string) => JSON.parse(await readFile(filePath, 'utf8')),
    cleanup: () => rm(home, { recursive: true, force: true }),
  };
}

test('status is off with default models before anything is written', async () => {
  const { service, dataDirectory, cleanup } = await setup();
  try {
    const status = await service.getStatus();
    assert.equal(status.enabled, false);
    assert.equal(status.reviewFilePath, path.join(dataDirectory, 'review.md'));
    assert.deepEqual(
      status.providers.map(({ provider, available, hookInstalled, model }) => ({ provider, available, hookInstalled, model })),
      [
        { provider: 'claude', available: true, hookInstalled: false, model: 'haiku' },
        { provider: 'codex', available: true, hookInstalled: false, model: 'gpt-6-luna' },
      ],
    );
    await assert.rejects(readFile(path.join(dataDirectory, 'config.json')), { code: 'ENOENT' });
  } finally {
    await cleanup();
  }
});

test('the Claude default is the newest Haiku a cloud platform lists, ahead of the alias', async () => {
  const { service, cleanup } = await setup({ catalogs: { claude: BEDROCK_CLAUDE } });
  try {
    const { providers } = await service.getStatus();
    assert.equal(providers[0].model, 'global.anthropic.claude-haiku-5-5');
  } finally {
    await cleanup();
  }
});

test('a catalog without a small model falls back to its default', async () => {
  const { service, cleanup } = await setup({
    catalogs: { claude: catalog(['my-model', 'other']), codex: catalog(['openai.gpt-6-astra', 'openai.gpt-6.1-sol']) },
  });
  try {
    const { providers } = await service.getStatus();
    assert.deepEqual(providers.map((provider) => provider.model), ['my-model', 'openai.gpt-6-astra']);
  } finally {
    await cleanup();
  }
});

test('turning it on installs the hook for each CLI and writes the script and its config', async () => {
  const { service, hookFiles, dataDirectory, readJson, cleanup } = await setup();
  try {
    const status = await service.update({ enabled: true });
    assert.equal(status.enabled, true);
    assert.deepEqual(status.providers.map((provider) => provider.hookInstalled), [true, true]);

    const scriptPath = path.join(dataDirectory, 'session-hook.mjs');
    assert.deepEqual((await readJson(hookFiles.claude.filePath)).hooks.SessionEnd, [
      { hooks: [{ type: 'command', command: `"/usr/bin/node" "${scriptPath}" hook claude` }] },
    ]);
    assert.deepEqual((await readJson(hookFiles.codex.filePath)).hooks.Stop, [
      { hooks: [{ type: 'command', command: `"/usr/bin/node" "${scriptPath}" hook codex` }] },
    ]);
    assert.equal(await readFile(scriptPath, 'utf8'), '// hook script\n');
    // The review file quotes sessions, and its directory is the owner's alone.
    assert.equal((await stat(dataDirectory)).mode & 0o777, 0o700);
    assert.deepEqual(await readJson(path.join(dataDirectory, 'config.json')), {
      models: { claude: 'haiku', codex: 'gpt-6-luna' },
      commands: { claude: ['/opt/claude'] },
      quietPeriodMs: 300_000,
    });
  } finally {
    await cleanup();
  }
});

test('turning it off removes the hooks and keeps the chosen models', async () => {
  const { service, hookFiles, dataDirectory, readJson, cleanup } = await setup();
  try {
    await service.update({ enabled: true, models: { claude: 'sonnet' } });
    const status = await service.update({ enabled: false });

    assert.equal(status.enabled, false);
    assert.equal(status.providers[0].model, 'sonnet');
    assert.deepEqual(await readJson(hookFiles.claude.filePath), {});
    assert.deepEqual(await readJson(hookFiles.codex.filePath), {});
    assert.equal((await readJson(path.join(dataDirectory, 'config.json'))).models.claude, 'sonnet');
  } finally {
    await cleanup();
  }
});

test('a CLI the user has not set up gets no hooks file', async () => {
  const { service, hookFiles, cleanup } = await setup({ clis: ['codex'] });
  try {
    const status = await service.update({ enabled: true });
    assert.equal(status.enabled, true);
    assert.deepEqual(
      status.providers.map(({ available, hookInstalled }) => ({ available, hookInstalled })),
      [{ available: false, hookInstalled: false }, { available: true, hookInstalled: true }],
    );
    await assert.rejects(readFile(hookFiles.claude.filePath), { code: 'ENOENT' });
  } finally {
    await cleanup();
  }
});

test('turning it on with no CLI set up fails and says so', async () => {
  const { service, cleanup } = await setup({ clis: [] });
  try {
    await assert.rejects(service.update({ enabled: true }), { code: 'AUTO_LEARN_HOOK_NOT_INSTALLED', statusCode: 409 });
  } finally {
    await cleanup();
  }
});

test('a broken hooks file of one CLI is reported and does not hold back the other', async () => {
  const { service, hookFiles, cleanup } = await setup();
  try {
    await writeFile(hookFiles.codex.filePath, '{ broken');
    const status = await service.update({ enabled: true });

    assert.equal(status.enabled, true);
    assert.equal(status.providers[0].hookInstalled, true);
    assert.equal(status.providers[1].hookInstalled, false);
    assert.match(status.providers[1].error ?? '', /is not valid JSON/);
    assert.equal(await readFile(hookFiles.codex.filePath, 'utf8'), '{ broken');
  } finally {
    await cleanup();
  }
});

test('a model change is checked against the catalog and leaves the hooks file alone', async () => {
  const { service, hookFiles, cleanup } = await setup();
  try {
    await service.update({ enabled: true });
    const before = await readFile(hookFiles.claude.filePath, 'utf8');

    await assert.rejects(service.update({ models: { claude: 'gpt-6-luna' } }), {
      code: 'AUTO_LEARN_MODEL_UNKNOWN',
      statusCode: 400,
    });
    const status = await service.update({ models: { codex: 'gpt-6-astra' } });

    assert.deepEqual(status.providers.map((provider) => provider.model), ['haiku', 'gpt-6-astra']);
    assert.equal(await readFile(hookFiles.claude.filePath, 'utf8'), before);
  } finally {
    await cleanup();
  }
});

test('the startup refresh does nothing while off and rewrites the script while on', async () => {
  const { service, dataDirectory, catalogRequests, cleanup } = await setup();
  const scriptPath = path.join(dataDirectory, 'session-hook.mjs');
  try {
    await service.refreshInstalledHooks();
    await assert.rejects(readFile(scriptPath), { code: 'ENOENT' });
    // A server start with Auto learn off asks no provider for its models.
    assert.deepEqual(catalogRequests, []);

    await service.update({ enabled: true });
    await writeFile(scriptPath, '// stale\n');
    await service.refreshInstalledHooks();
    assert.equal(await readFile(scriptPath, 'utf8'), '// hook script\n');
  } finally {
    await cleanup();
  }
});
