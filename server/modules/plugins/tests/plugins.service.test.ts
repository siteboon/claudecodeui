import assert from 'node:assert/strict';
import test from 'node:test';

import { createPluginsService } from '../plugins.service.js';

type Dependencies = Parameters<typeof createPluginsService>[0];

function dependencies(overrides: Partial<Dependencies> = {}): Dependencies {
  return {
    scanPlugins: () => [], readConfig: () => ({}), saveConfig: () => undefined,
    getPluginDirectory: () => null, getPluginsDirectory: () => '/plugins',
    resolveAsset: () => null, assetIsFile: () => false, contentType: () => 'text/plain',
    resolveGitEnvironment: () => ({}), getRemoteUrl: async () => null,
    install: async () => ({ name: 'plugin', dirName: 'plugin' }),
    update: async () => ({ name: 'plugin', dirName: 'plugin' }),
    uninstall: async () => undefined, startServer: async () => 4000,
    stopServer: async () => undefined, getServerPort: () => undefined,
    isServerRunning: () => false, joinPath: (...parts) => parts.join('/'),
    logError: () => undefined, ...overrides,
  };
}

test('update restarts a running plugin server when the update fails', async () => {
  const operations: string[] = [];
  let running = true;
  const service = createPluginsService(dependencies({
    scanPlugins: () => [{ name: 'demo', dirName: 'demo', server: 'server.js' }],
    getPluginDirectory: () => '/plugins/demo',
    isServerRunning: () => running,
    stopServer: async () => { operations.push('stop'); running = false; },
    update: async () => { operations.push('pull'); throw new Error('git pull failed'); },
    startServer: async () => { operations.push('start'); running = true; return 4000; },
  }));
  await assert.rejects(service.update('demo', 1), /git pull failed/);
  assert.deepEqual(operations, ['stop', 'pull', 'start']);
});

test('a failed update does not start a plugin server that was not running', async () => {
  const operations: string[] = [];
  const service = createPluginsService(dependencies({
    scanPlugins: () => [{ name: 'demo', dirName: 'demo', server: 'server.js' }],
    getPluginDirectory: () => '/plugins/demo',
    update: async () => { operations.push('pull'); throw new Error('git pull failed'); },
    startServer: async () => { operations.push('start'); return 4000; },
  }));
  await assert.rejects(service.update('demo', 1), /git pull failed/);
  assert.deepEqual(operations, ['pull']);
});

test('install clones with the git environment resolved for the URL and the installing user', async () => {
  const resolved: Array<[string, number]> = [];
  const installs: Array<[string, NodeJS.ProcessEnv]> = [];
  const forgejoEnvironment = { CLOUDCLI_GIT_TOKEN: 'forgejo-secret' };
  const service = createPluginsService(dependencies({
    resolveGitEnvironment: (remoteUrl, userId) => { resolved.push([remoteUrl, userId]); return forgejoEnvironment; },
    install: async (url, gitEnvironment) => { installs.push([url, gitEnvironment]); return { name: 'plugin', dirName: 'plugin' }; },
  }));

  await service.install('  https://git.example.com/team/plugin.git  ', 7);

  assert.deepEqual(resolved, [['https://git.example.com/team/plugin.git', 7]]);
  assert.deepEqual(installs, [['https://git.example.com/team/plugin.git', forgejoEnvironment]]);
});

test('install refuses a URL it would not clone before any credential is resolved', async () => {
  let resolvedCredentials = false;
  const service = createPluginsService(dependencies({
    resolveGitEnvironment: () => { resolvedCredentials = true; return {}; },
  }));

  for (const url of ['http://git.example.com/team/plugin.git', 'file:///srv/plugin', '', 42]) {
    await assert.rejects(service.install(url, 7), /URL must start with https:\/\/ or git@/);
  }
  assert.equal(resolvedCredentials, false);
});

test('update pulls with the git environment resolved for the plugin\'s own remote', async () => {
  const operations: string[] = [];
  const forgejoEnvironment = { CLOUDCLI_GIT_TOKEN: 'forgejo-secret' };
  let pulledWith: NodeJS.ProcessEnv | undefined;
  const service = createPluginsService(dependencies({
    getRemoteUrl: async (pluginName) => { operations.push(`remote:${pluginName}`); return 'https://git.example.com/team/demo.git'; },
    resolveGitEnvironment: (remoteUrl, userId) => { operations.push(`credentials:${remoteUrl}:${userId}`); return forgejoEnvironment; },
    isServerRunning: () => true,
    stopServer: async () => { operations.push('stop'); },
    update: async (pluginName, gitEnvironment) => {
      operations.push(`pull:${pluginName}`);
      pulledWith = gitEnvironment;
      return { name: 'demo', dirName: 'demo' };
    },
  }));

  await service.update('demo', 7);

  // The remote is read while the plugin's server still runs.
  assert.deepEqual(operations, ['remote:demo', 'credentials:https://git.example.com/team/demo.git:7', 'stop', 'pull:demo']);
  assert.equal(pulledWith, forgejoEnvironment);
});

test('update of a plugin without a git remote resolves no credentials and lets git explain', async () => {
  let resolvedCredentials = false;
  let pulledWith: NodeJS.ProcessEnv | undefined = { placeholder: 'not called yet' };
  const service = createPluginsService(dependencies({
    getRemoteUrl: async () => null,
    resolveGitEnvironment: () => { resolvedCredentials = true; return {}; },
    update: async (_pluginName, gitEnvironment) => { pulledWith = gitEnvironment; return { name: 'demo', dirName: 'demo' }; },
  }));

  await service.update('demo', 7);

  assert.equal(resolvedCredentials, false);
  assert.equal(pulledWith, undefined);
});

test('setEnabled persists configuration and starts an enabled plugin server', async () => {
  const operations: string[] = [];
  const service = createPluginsService(dependencies({
    scanPlugins: () => [{ name: 'demo', dirName: 'demo', server: { entry: 'server.js' } }],
    getPluginDirectory: () => '/plugins/demo',
    saveConfig: () => operations.push('save'),
    startServer: async () => { operations.push('start'); return 4000; },
  }));
  await service.setEnabled('demo', true);
  assert.deepEqual(operations, ['save', 'start']);
});
