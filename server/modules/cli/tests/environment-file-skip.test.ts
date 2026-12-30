import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const applicationRoot = path.resolve(testDirectory, '..', '..', '..', '..');

/**
 * Runs the real load-env.ts from a throwaway app root whose .env sets one
 * variable, and returns the value the process ends up with.
 */
async function readProbeAfterBootstrap(environment: NodeJS.ProcessEnv): Promise<string> {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-env-file-'));
  const fixtureServerDirectory = path.join(fixtureRoot, 'server');

  try {
    await mkdir(fixtureServerDirectory, { recursive: true });
    await copyFile(
      path.join(applicationRoot, 'server', 'load-env.ts'),
      path.join(fixtureServerDirectory, 'load-env.ts'),
    );
    await writeFile(path.join(fixtureRoot, '.env'), 'ENV_FILE_PROBE=from-the-env-file\n', 'utf8');
    await writeFile(
      path.join(fixtureServerDirectory, 'probe.ts'),
      "import './load-env.js';\nprocess.stdout.write(process.env.ENV_FILE_PROBE ?? 'not set');\n",
      'utf8',
    );

    return execFileSync(process.execPath, ['--import', 'tsx', path.join(fixtureServerDirectory, 'probe.ts')], {
      cwd: applicationRoot,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: fixtureRoot, ...environment },
    });
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
}

test('the server takes variables from the .env file next to it', async () => {
  assert.equal(await readProbeAfterBootstrap({}), 'from-the-env-file');
});

test('CLOUDCLI_SKIP_ENV_FILE=1 starts the server without reading the .env file', async () => {
  assert.equal(await readProbeAfterBootstrap({ CLOUDCLI_SKIP_ENV_FILE: '1' }), 'not set');
});

test('a variable already set for the process still wins over the .env file', async () => {
  assert.equal(await readProbeAfterBootstrap({ ENV_FILE_PROBE: 'from-the-process' }), 'from-the-process');
});
