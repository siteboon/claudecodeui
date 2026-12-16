import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import TOML from '@iarna/toml';

test('bedrock-runtime CLI', async (t) => {
  const fixture = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cloudcli-bedrock-cli-')));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const home = path.join(fixture, 'home');
  const project = path.join(fixture, 'project');
  const codexHome = path.join(fixture, 'codex');
  const sqliteHome = path.join(fixture, 'sqlite');
  await Promise.all([home, project, codexHome, sqliteHome].map((directory) => mkdir(directory)));
  const storageConfig = `sqlite_home = ${JSON.stringify(sqliteHome)}\nlog_dir = ${JSON.stringify(sqliteHome)}\n`;
  await writeFile(path.join(codexHome, 'config.toml'), storageConfig);

  const run = (args: string[], env: NodeJS.ProcessEnv = {}) => execFileSync(process.execPath, [
    fileURLToPath(import.meta.resolve('tsx/cli')),
    '--tsconfig', fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)),
    fileURLToPath(new URL('../cli.ts', import.meta.url)), 'bedrock-runtime', ...args,
  ], {
    cwd: project,
    env: {
      ...process.env,
      PATH: '', // Exercise the bundled Codex.
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: codexHome,
      CODEX_SQLITE_HOME: sqliteHome,
      DATABASE_PATH: path.join(fixture, 'auth.db'),
      ...env,
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30_000,
  });

  await t.test('a fresh installation leaves auth.db absent', () => {
    const databaseDirectory = path.join(home, '.cloudcli');
    assert.match(run([], { DATABASE_PATH: path.join(databaseDirectory, 'auth.db') }), /^\S+\.openai\.\S+$/m);
    assert.equal(existsSync(databaseDirectory), false);
  });

  await t.test('an invalid auth.db still allows model listing', async () => {
    const databasePath = path.join(home, 'invalid.db');
    const contents = 'This file is not a SQLite database.';
    await writeFile(databasePath, contents);
    assert.match(run([], { DATABASE_PATH: databasePath }), /^\S+\.openai\.\S+$/m);
    assert.equal(await readFile(databasePath, 'utf8'), contents);
  });

  const selectListedModel = async (env: NodeJS.ProcessEnv, configPath: string) => {
    const model = run([], env).split(/\r?\n/).find((line) => /^\S+\.openai\.\S+$/.test(line));
    assert.ok(model, 'The catalog must list a Runtime model');
    run([model], env);
    const config = TOML.parse(await readFile(configPath, 'utf8'));
    assert.equal(config.model_provider, 'amazon-bedrock-runtime');
    assert.equal(config.model, model);
  };

  await t.test('lists and selects a model with CODEX_HOME and no account home directory', async () => {
    const missingHome = path.join(fixture, 'nonexistent');
    await selectListedModel({ HOME: missingHome, USERPROFILE: missingHome }, path.join(codexHome, 'config.toml'));
    assert.equal(existsSync(missingHome), false);
  });

  await t.test('resolves a relative CODEX_HOME from the caller and ignores project configuration', async () => {
    const settings = 'codex settings';
    await mkdir(path.join(project, settings));
    const configPath = path.join(project, settings, 'config.toml');
    await writeFile(configPath, `${storageConfig}[projects.${JSON.stringify(project)}]\ntrust_level = "trusted"\n`);
    await mkdir(path.join(project, '.git'));
    await mkdir(path.join(project, '.codex'));
    await writeFile(path.join(project, '.codex', 'config.toml'), '[invalid TOML');
    const fallback = path.join(fixture, 'fallback');
    await mkdir(fallback);
    await selectListedModel({ CODEX_HOME: settings, CODEX_SQLITE_HOME: fallback }, configPath);
    assert.deepEqual(await readdir(fallback), []);
  });

  await t.test('an invalid model tells npx users how to list the IDs', () => {
    assert.throws(() => run(['invalid.model']), /Run the same command without a model ID/);
  });

  await t.test('Mantle users can keep their AWS settings with one explicit CLI choice', async () => {
    const settings = path.join(fixture, 'mantle');
    await mkdir(settings);
    const configPath = path.join(settings, 'config.toml');
    const before = [
      storageConfig,
      'model_provider = "amazon-bedrock"',
      '[model_providers.amazon-bedrock.aws]',
      'profile = "mantle-profile"',
      'region = "us-east-1"',
      // Mask any profile and Region supplied by the host Codex installation.
      '[model_providers.amazon-bedrock-runtime.aws]',
      'profile = ""',
      'region = ""',
      '',
    ].join('\n');
    await writeFile(configPath, before);
    const env = { CODEX_HOME: settings };
    const model = run([], env).split(/\r?\n/).find((line) => /^\S+\.openai\.\S+$/.test(line));
    assert.ok(model);
    assert.throws(() => run([model], env), /profile.*region.*--pin-mantle-aws.*--use-runtime-aws/s);
    assert.equal(await readFile(configPath, 'utf8'), before);

    run([model, '--pin-mantle-aws'], env);
    const original = TOML.parse(before);
    assert.deepEqual(TOML.parse(await readFile(configPath, 'utf8')), {
      ...original,
      model_provider: 'amazon-bedrock-runtime',
      model,
      model_providers: {
        'amazon-bedrock': { aws: { profile: 'mantle-profile', region: 'us-east-1' } },
        'amazon-bedrock-runtime': { aws: { profile: 'mantle-profile', region: 'us-east-1' } },
      },
    });

    await writeFile(configPath, before);
    run([model, '--use-runtime-aws'], env);
    assert.deepEqual(TOML.parse(await readFile(configPath, 'utf8')), {
      ...original, model_provider: 'amazon-bedrock-runtime', model,
    });
  });

  await t.test('bundled Codex keeps Runtime command auth usable after Mantle migration', async (t) => {
    const settings = path.join(fixture, 'runtime-command-auth');
    await mkdir(settings);
    const configPath = path.join(settings, 'config.toml');
    const before = [
      storageConfig,
      'model_provider = "amazon-bedrock"',
      '[model_providers.amazon-bedrock.aws]',
      'profile = "mantle-profile"',
      'region = "us-east-1"',
      '[model_providers.amazon-bedrock-runtime.auth]',
      'command = "runtime-token"',
      '',
    ].join('\n');
    await writeFile(configPath, before);
    const env = { CODEX_HOME: settings };
    // Even a temporary CODEX_HOME inherits machine AWS settings. Codex rejects
    // this fixture at startup if the machine supplies a Runtime aws table.
    const startup = spawnSync(process.execPath, [
      fileURLToPath(import.meta.resolve('@openai/codex/bin/codex.js')), 'app-server', '--print-startup-config',
    ], {
      cwd: home, env: { ...process.env, ...env, HOME: home, USERPROFILE: home, CODEX_SQLITE_HOME: sqliteHome },
      encoding: 'utf8', timeout: 30_000,
    });
    if (startup.status === 1 && startup.stdout.includes('model_providers.amazon-bedrock-runtime: provider aws cannot be combined with auth')) {
      return t.skip('Machine Runtime AWS settings conflict with the command-auth fixture');
    }
    assert.equal(startup.status, 0, startup.error?.message ?? startup.stdout + startup.stderr);

    const model = 'us.openai.gpt-6-astra';
    for (const flags of [[], ['--pin-mantle-aws'], ['--use-runtime-aws']]) {
      await t.test(flags[0] ?? 'default selection', async () => {
        await writeFile(configPath, before);
        run([model, ...flags], env);
        assert.deepEqual(TOML.parse(await readFile(configPath, 'utf8')), {
          ...TOML.parse(before), model_provider: 'amazon-bedrock-runtime', model,
        });
      });
    }
  });
});
