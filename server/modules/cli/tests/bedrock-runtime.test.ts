import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('bedrock-runtime lists Codex models without opening the CloudCLI database', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-bedrock-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const listModels = (databasePath: string) => execFileSync(process.execPath, [
    fileURLToPath(import.meta.resolve('tsx/cli')),
    '--tsconfig', 'server/tsconfig.json',
    'server/modules/cli/cli.ts', 'bedrock-runtime',
  ], {
    cwd: fileURLToPath(new URL('../../../../', import.meta.url)),
    // Use the bundled Codex and an empty home so the developer's config cannot affect the catalog.
    env: { ...process.env, PATH: '', HOME: home, USERPROFILE: home, CODEX_HOME: home, DATABASE_PATH: databasePath },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30_000,
  });

  await t.test('a fresh installation leaves auth.db absent', () => {
    const databaseDirectory = path.join(home, '.cloudcli');
    assert.match(listModels(path.join(databaseDirectory, 'auth.db')), /^\S+\.openai\.\S+$/m);
    assert.equal(existsSync(databaseDirectory), false);
  });

  await t.test('an invalid auth.db still allows model listing', async () => {
    const databasePath = path.join(home, 'invalid.db');
    const contents = 'This file is not a SQLite database.';
    await writeFile(databasePath, contents);
    assert.match(listModels(databasePath), /^\S+\.openai\.\S+$/m);
    assert.equal(await readFile(databasePath, 'utf8'), contents);
  });
});
