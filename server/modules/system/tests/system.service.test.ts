import assert from 'node:assert/strict';
import test from 'node:test';

import { createSystemUpdateService } from '../system.service.js';

type SystemUpdateDependencies = Parameters<typeof createSystemUpdateService>[0];

/** The user who asks for the update in these tests. */
const USER_ID = 7;

function createDependencies(
  overrides: Partial<SystemUpdateDependencies> = {},
): SystemUpdateDependencies {
  return {
    appRoot: '/app/cloudcli',
    homeDirectory: '/home/cloudcli',
    installMode: 'git',
    isPlatform: false,
    environment: { TEST_ENVIRONMENT: 'true' },
    // No stored forge token applies: git runs in the server's own environment.
    resolveGitUpdateEnvironment: async (_workingDirectory, _userId, environment) => environment,
    runShellCommand: async () => ({ exitCode: 0, output: 'updated', errorOutput: '' }),
    logInfo: () => undefined,
    logError: () => undefined,
    ...overrides,
  };
}

test('git installations update from the application root', async () => {
  const calls: unknown[][] = [];
  const dependencies = createDependencies({
    runShellCommand: async (command, workingDirectory, environment) => {
      calls.push([command, workingDirectory, environment]);
      return { exitCode: 0, output: 'git update complete', errorOutput: '' };
    },
  });
  const service = createSystemUpdateService(dependencies);

  const result = await service.updateSystem(USER_ID);

  assert.deepEqual(calls, [[
    'git checkout main && git pull && npm install',
    '/app/cloudcli',
    dependencies.environment,
  ]]);
  assert.deepEqual(result, {
    success: true,
    output: 'git update complete',
    message: 'Update completed. Please restart the server to apply changes.',
  });
});

test('a git installation pulls with the git environment resolved for its remote and the asking user', async () => {
  const resolved: unknown[][] = [];
  const commandEnvironments: NodeJS.ProcessEnv[] = [];
  const forgejoEnvironment = { TEST_ENVIRONMENT: 'true', CLOUDCLI_GIT_TOKEN: 'forgejo-secret' };
  const dependencies = createDependencies({
    resolveGitUpdateEnvironment: async (workingDirectory, userId, environment) => {
      resolved.push([workingDirectory, userId, environment]);
      return forgejoEnvironment;
    },
    runShellCommand: async (_command, _workingDirectory, environment) => {
      commandEnvironments.push(environment);
      return { exitCode: 0, output: 'git update complete', errorOutput: '' };
    },
  });

  const result = await createSystemUpdateService(dependencies).updateSystem(USER_ID);

  assert.equal(result.success, true);
  assert.deepEqual(resolved, [['/app/cloudcli', USER_ID, dependencies.environment]]);
  assert.deepEqual(commandEnvironments, [forgejoEnvironment]);
});

for (const installation of [
  { name: 'a global npm installation', overrides: { installMode: 'npm' as const } },
  { name: 'a platform installation', overrides: { installMode: 'git' as const, isPlatform: true } },
]) {
  test(`${installation.name} pulls nothing from git, so no forge credential is resolved`, async () => {
    let resolvedCredentials = false;
    const commandEnvironments: NodeJS.ProcessEnv[] = [];
    const dependencies = createDependencies({
      ...installation.overrides,
      resolveGitUpdateEnvironment: async () => {
        resolvedCredentials = true;
        return { CLOUDCLI_GIT_TOKEN: 'must-not-be-used' };
      },
      runShellCommand: async (_command, _workingDirectory, environment) => {
        commandEnvironments.push(environment);
        return { exitCode: 0, output: '', errorOutput: '' };
      },
    });

    await createSystemUpdateService(dependencies).updateSystem(USER_ID);

    assert.equal(resolvedCredentials, false);
    assert.deepEqual(commandEnvironments, [dependencies.environment]);
  });
}

test('a failure to resolve the git environment is reported like any other update failure', async () => {
  let commandRan = false;
  const service = createSystemUpdateService(createDependencies({
    resolveGitUpdateEnvironment: async () => {
      throw new Error('credentials database is locked');
    },
    runShellCommand: async () => {
      commandRan = true;
      return { exitCode: 0, output: '', errorOutput: '' };
    },
  }));

  assert.deepEqual(await service.updateSystem(USER_ID), {
    success: false,
    error: 'credentials database is locked',
  });
  assert.equal(commandRan, false);
});

test('global npm installations update from the user home directory', async () => {
  const calls: unknown[][] = [];
  const dependencies = createDependencies({
    installMode: 'npm',
    runShellCommand: async (command, workingDirectory, environment) => {
      calls.push([command, workingDirectory, environment]);
      return { exitCode: 0, output: '', errorOutput: '' };
    },
  });
  const service = createSystemUpdateService(dependencies);

  const result = await service.updateSystem(USER_ID);

  assert.deepEqual(calls, [[
    'npm install -g @cloudcli-ai/cloudcli@latest',
    '/home/cloudcli',
    dependencies.environment,
  ]]);
  assert.equal(result.output, 'Update completed successfully');
});

test('platform installations use the platform workflow regardless of install mode', async () => {
  const calls: unknown[][] = [];
  const dependencies = createDependencies({
    installMode: 'npm',
    isPlatform: true,
    runShellCommand: async (command, workingDirectory, environment) => {
      calls.push([command, workingDirectory, environment]);
      return { exitCode: 0, output: 'platform update complete', errorOutput: '' };
    },
  });
  const service = createSystemUpdateService(dependencies);

  await service.updateSystem(USER_ID);

  assert.deepEqual(calls, [[
    'npm run update:platform',
    '/app/cloudcli',
    dependencies.environment,
  ]]);
});

test('failed update commands retain stdout and stderr for the existing API contract', async () => {
  const service = createSystemUpdateService(createDependencies({
    runShellCommand: async () => ({
      exitCode: 1,
      output: 'installing',
      errorOutput: 'npm failed',
    }),
  }));

  assert.deepEqual(await service.updateSystem(USER_ID), {
    success: false,
    error: 'Update command failed',
    output: 'installing',
    errorOutput: 'npm failed',
  });
});

test('process startup errors retain their message for the existing API contract', async () => {
  const service = createSystemUpdateService(createDependencies({
    runShellCommand: async () => {
      throw new Error('spawn sh failed');
    },
  }));

  assert.deepEqual(await service.updateSystem(USER_ID), {
    success: false,
    error: 'spawn sh failed',
  });
});
