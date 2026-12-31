import assert from 'node:assert/strict';
import test from 'node:test';

import type { CliEnvironment, CliOutput } from '@/shared/types.js';
import { stripAnsiSequences } from '@/shared/utils.js';

import { createCliService } from '../cli.service.js';

function createHarness({ installedVersion = '1.2.3', latestVersion = '1.2.3' } = {}) {
  const logMessages: string[] = [];
  const errorMessages: string[] = [];
  const environment: CliEnvironment = {};
  const output: CliOutput = {
    log: (message = '') => logMessages.push(message),
    error: (message = '') => errorMessages.push(message),
  };
  let serverStarts = 0;
  let packageUpdates = 0;
  let sandboxArguments: string[] = [];
  const service = createCliService({
    applicationRoot: '/application',
    defaultDatabasePath: '/home/user/.cloudcli/auth.db',
    homeDirectory: '/home/user',
    packageMetadata: {
      version: installedVersion,
      homepage: 'https://cloudcli.example',
      bugsUrl: 'https://cloudcli.example/issues',
    },
    environment,
    fileSystem: {
      pathExists: () => false,
      getFileStats: () => ({ size: 0, modifiedAt: new Date(0) }),
    },
    output,
    sandboxService: {
      execute: async (argumentsList) => {
        sandboxArguments = argumentsList;
        return 7;
      },
    },
    getLatestPackageVersion: async () => latestVersion,
    updateGlobalPackage: () => {
      packageUpdates += 1;
    },
    startServer: async () => {
      serverStarts += 1;
    },
    startBrowserUseMcp: async () => undefined,
  });

  return {
    service,
    environment,
    logMessages,
    errorMessages,
    getServerStarts: () => serverStarts,
    getPackageUpdates: () => packageUpdates,
    getSandboxArguments: () => sandboxArguments,
  };
}

test('applies CLI options to the injected environment before starting the server', async () => {
  const harness = createHarness();

  const exitCode = await harness.service.run([
    '--port',
    '8080',
    '--database-path=/data/app.db',
  ]);

  assert.equal(exitCode, 0);
  assert.equal(harness.environment.SERVER_PORT, '8080');
  assert.equal(harness.environment.DATABASE_PATH, '/data/app.db');
  assert.equal(harness.getServerStarts(), 1);
});

test('passes only sandbox arguments to the injected sandbox service', async () => {
  const harness = createHarness();

  const exitCode = await harness.service.run(['sandbox', 'ls']);

  assert.equal(exitCode, 7);
  assert.deepEqual(harness.getSandboxArguments(), ['ls']);
});

test('returns a failure code for an unknown command without exiting the process', async () => {
  const harness = createHarness();

  const exitCode = await harness.service.run(['unknown']);

  assert.equal(exitCode, 1);
  assert.match(harness.errorMessages[0], /Unknown command: unknown/);
});

test('status prints the upload size cap the server will enforce', async () => {
  const uploadLimitLine = async (value?: string) => {
    const harness = createHarness();
    if (value !== undefined) {
      harness.environment.UPLOAD_MAX_FILE_SIZE_MB = value;
    }
    assert.equal(await harness.service.run(['status']), 0);
    return stripAnsiSequences(harness.logMessages.find((line) => line.includes('UPLOAD_MAX_FILE_SIZE_MB')) ?? '').trim();
  };

  assert.equal(await uploadLimitLine(), 'UPLOAD_MAX_FILE_SIZE_MB: 200 (default)');
  assert.equal(await uploadLimitLine(' 300 '), 'UPLOAD_MAX_FILE_SIZE_MB: 300');
  assert.equal(await uploadLimitLine('1GB'), 'UPLOAD_MAX_FILE_SIZE_MB: 1GB (invalid, using 200)');
});

test('update compares pre-release versions instead of reporting them as up to date', async () => {
  const updatesInstalled = async (installedVersion: string, latestVersion: string) => {
    const harness = createHarness({ installedVersion, latestVersion });
    assert.equal(await harness.service.run(['update']), 0);
    return harness.getPackageUpdates();
  };

  assert.equal(await updatesInstalled('1.38.0-beta.1', '1.38.0'), 1);
  assert.equal(await updatesInstalled('1.38.1-beta.1', '1.38.2'), 1);
  assert.equal(await updatesInstalled('1.37.15', '1.37.16-beta.1'), 1);
  assert.equal(await updatesInstalled('1.38.0', '1.38.0-beta.1'), 0);
  assert.equal(await updatesInstalled('1.38.0', '1.38.0'), 0);
});
