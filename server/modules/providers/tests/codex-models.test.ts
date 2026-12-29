import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  CODEX_PREDEFINED_MODELS,
  CodexProviderModels,
} from '@/modules/providers/list/codex/codex-models.provider.js';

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
    return execFileSync(process.execPath, [path.join(path.dirname(packageJsonPath), bin.codex), ...args], {
      encoding: 'utf8',
      env: { ...process.env, CODEX_HOME: codexHome },
      // Piped, not inherited: the CLI warns on stderr that it skips its helper
      // binaries under a temp CODEX_HOME, which these commands do not need.
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    });
  } finally {
    await rm(codexHome, { recursive: true, force: true });
  }
};

test('the fallback catalog is the list the bundled Codex CLI ships', async () => {
  // The picker shows the CLI's own list. The built-in catalog stands in only
  // while the CLI cannot list, and is a copy of what the bundled CLI lists when
  // it knows nothing about the account. It must stay that copy: any other model
  // runs on fallback metadata (the CLI warns "Model metadata ... not found",
  // sends no default effort and leaves tools such as apply_patch out), and the
  // names, descriptions and effort levels would drift from the CLI's again.
  // So when this fails after a Codex upgrade, copy the new list over.
  const bundled: unknown = JSON.parse(await runChatCodexCli(['debug', 'models', '--bundled']));
  const listed = await new CodexProviderModels({
    readBedrockTarget: async () => null,
    readCliCatalog: async () => bundled,
    readConfiguredModel: async () => undefined,
  }).getSupportedModels();

  assert.deepEqual(
    listed.OPTIONS.map(({ fromCli: _fromCli, ...option }) => option),
    CODEX_PREDEFINED_MODELS.OPTIONS,
  );
  assert.equal(listed.DEFAULT, CODEX_PREDEFINED_MODELS.DEFAULT);
});

test('defaults Codex chats to a model the fallback catalog lists', () => {
  assert.ok(
    CODEX_PREDEFINED_MODELS.OPTIONS.some((option) => option.value === CODEX_PREDEFINED_MODELS.DEFAULT),
    `DEFAULT ${CODEX_PREDEFINED_MODELS.DEFAULT} is not a listed Codex model`,
  );
});
