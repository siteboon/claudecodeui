import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import TOML from '@iarna/toml';

import { AntigravityMcpProvider } from '@/modules/providers/list/antigravity/antigravity-mcp.provider.js';
import { providerMcpService } from '@/modules/providers/services/mcp.service.js';
import { AppError } from '@/shared/utils.js';

const patchHomeDir = (nextHomeDir: string) => {
  const original = os.homedir;
  (os as any).homedir = () => nextHomeDir;
  return () => {
    (os as any).homedir = original;
  };
};

const readJson = async (filePath: string): Promise<Record<string, unknown>> => {
  const content = await fs.readFile(filePath, 'utf8');
  return JSON.parse(content) as Record<string, unknown>;
};

/**
 * This test covers Claude MCP support for all scopes (user/local/project) and all transports (stdio/http/sse),
 * including add, update/list, and remove operations.
 */
test('providerMcpService handles claude MCP scopes/transports with file-backed persistence', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-claude-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await fs.mkdir(workspacePath, { recursive: true });

  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    await providerMcpService.upsertProviderMcpServer('claude', {
      name: 'claude-user-stdio',
      scope: 'user',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'my-server'],
      env: { API_KEY: 'secret' },
    });

    await providerMcpService.upsertProviderMcpServer('claude', {
      name: 'claude-local-http',
      scope: 'local',
      transport: 'http',
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer token' },
      workspacePath,
    });

    await providerMcpService.upsertProviderMcpServer('claude', {
      name: 'claude-project-sse',
      scope: 'project',
      transport: 'sse',
      url: 'https://example.com/sse',
      headers: { 'X-API-Key': 'abc' },
      workspacePath,
    });

    const grouped = await providerMcpService.listProviderMcpServers('claude', { workspacePath });
    assert.ok(grouped.user.some((server) => server.name === 'claude-user-stdio' && server.transport === 'stdio'));
    assert.ok(grouped.local.some((server) => server.name === 'claude-local-http' && server.transport === 'http'));
    assert.ok(grouped.project.some((server) => server.name === 'claude-project-sse' && server.transport === 'sse'));

    // update behavior is the same upsert route with same name
    await providerMcpService.upsertProviderMcpServer('claude', {
      name: 'claude-project-sse',
      scope: 'project',
      transport: 'sse',
      url: 'https://example.com/sse-updated',
      headers: { 'X-API-Key': 'updated' },
      workspacePath,
    });

    const projectConfig = await readJson(path.join(workspacePath, '.mcp.json'));
    const projectServers = projectConfig.mcpServers as Record<string, unknown>;
    const projectServer = projectServers['claude-project-sse'] as Record<string, unknown>;
    assert.equal(projectServer.url, 'https://example.com/sse-updated');

    const removeResult = await providerMcpService.removeProviderMcpServer('claude', {
      name: 'claude-local-http',
      scope: 'local',
      workspacePath,
    });
    assert.equal(removeResult.removed, true);
  } finally {
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

/**
 * This test covers Codex MCP support for user/project scopes, stdio/http formats,
 * and validation for unsupported scope/transport combinations.
 */
test('providerMcpService handles codex MCP TOML config and capability validation', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-codex-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await fs.mkdir(workspacePath, { recursive: true });

  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    await providerMcpService.upsertProviderMcpServer('codex', {
      name: 'codex-user-stdio',
      scope: 'user',
      transport: 'stdio',
      command: 'python',
      args: ['server.py'],
      env: { API_KEY: 'x' },
      envVars: ['API_KEY'],
      cwd: '/tmp',
    });

    await providerMcpService.upsertProviderMcpServer('codex', {
      name: 'codex-project-http',
      scope: 'project',
      transport: 'http',
      url: 'https://codex.example.com/mcp',
      headers: { 'X-Custom-Header': 'value' },
      envHttpHeaders: { 'X-API-Key': 'MY_API_KEY_ENV' },
      bearerTokenEnvVar: 'MY_API_TOKEN',
      workspacePath,
    });

    const userTomlPath = path.join(tempRoot, '.codex', 'config.toml');
    const userConfig = TOML.parse(await fs.readFile(userTomlPath, 'utf8')) as Record<string, unknown>;
    const userServers = userConfig.mcp_servers as Record<string, unknown>;
    const userStdio = userServers['codex-user-stdio'] as Record<string, unknown>;
    assert.equal(userStdio.command, 'python');

    const projectTomlPath = path.join(workspacePath, '.codex', 'config.toml');
    const projectConfig = TOML.parse(await fs.readFile(projectTomlPath, 'utf8')) as Record<string, unknown>;
    const projectServers = projectConfig.mcp_servers as Record<string, unknown>;
    const projectHttp = projectServers['codex-project-http'] as Record<string, unknown>;
    assert.equal(projectHttp.url, 'https://codex.example.com/mcp');

    await assert.rejects(
      providerMcpService.upsertProviderMcpServer('codex', {
        name: 'codex-local',
        scope: 'local',
        transport: 'stdio',
        command: 'node',
      }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'MCP_SCOPE_NOT_SUPPORTED' &&
        error.statusCode === 400,
    );

    await assert.rejects(
      providerMcpService.upsertProviderMcpServer('codex', {
        name: 'codex-sse',
        scope: 'project',
        transport: 'sse',
        url: 'https://example.com/sse',
        workspacePath,
      }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'MCP_TRANSPORT_NOT_SUPPORTED' &&
        error.statusCode === 400,
    );
  } finally {
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

/**
 * This test covers OpenCode MCP support for user/project config files, JSONC-compatible
 * reads, and validation for unsupported scope/transport combinations.
 */
test('providerMcpService handles opencode MCP config and capability validation', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-opencode-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await fs.mkdir(workspacePath, { recursive: true });
  await fs.mkdir(path.join(tempRoot, '.config', 'opencode'), { recursive: true });
  await fs.writeFile(
    path.join(tempRoot, '.config', 'opencode', 'opencode.jsonc'),
    `{
      // Existing comments should not block OpenCode MCP reads.
      "mcp": {}
    }\n`,
    'utf8',
  );

  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    await providerMcpService.upsertProviderMcpServer('opencode', {
      name: 'opencode-user-stdio',
      scope: 'user',
      transport: 'stdio',
      command: 'node',
      args: ['server.js'],
      env: { API_KEY: 'x' },
    });

    await providerMcpService.upsertProviderMcpServer('opencode', {
      name: 'opencode-project-http',
      scope: 'project',
      transport: 'http',
      url: 'https://opencode.example.com/mcp',
      headers: { Authorization: 'Bearer token' },
      workspacePath,
    });

    const userConfig = await readJson(path.join(tempRoot, '.config', 'opencode', 'opencode.jsonc'));
    const userServers = userConfig.mcp as Record<string, unknown>;
    const userStdio = userServers['opencode-user-stdio'] as Record<string, unknown>;
    assert.equal(userStdio.type, 'local');
    assert.deepEqual(userStdio.command, ['node', 'server.js']);
    assert.deepEqual(userStdio.environment, { API_KEY: 'x' });

    const projectConfig = await readJson(path.join(workspacePath, 'opencode.json'));
    const projectServers = projectConfig.mcp as Record<string, unknown>;
    const projectHttp = projectServers['opencode-project-http'] as Record<string, unknown>;
    assert.equal(projectHttp.type, 'remote');
    assert.equal(projectHttp.url, 'https://opencode.example.com/mcp');

    const grouped = await providerMcpService.listProviderMcpServers('opencode', { workspacePath });
    assert.ok(grouped.user.some((server) => server.name === 'opencode-user-stdio' && server.transport === 'stdio'));
    assert.ok(grouped.project.some((server) => server.name === 'opencode-project-http' && server.transport === 'http'));

    await assert.rejects(
      providerMcpService.upsertProviderMcpServer('opencode', {
        name: 'opencode-local',
        scope: 'local',
        transport: 'stdio',
        command: 'node',
      }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'MCP_SCOPE_NOT_SUPPORTED' &&
        error.statusCode === 400,
    );

    await assert.rejects(
      providerMcpService.upsertProviderMcpServer('opencode', {
        name: 'opencode-sse',
        scope: 'project',
        transport: 'sse',
        url: 'https://example.com/sse',
        workspacePath,
      }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'MCP_TRANSPORT_NOT_SUPPORTED' &&
        error.statusCode === 400,
    );
  } finally {
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

/**
 * This test covers Cursor MCP JSON format and user/project scope persistence.
 */
test('providerMcpService handles cursor MCP JSON config formats', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-gc-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await fs.mkdir(workspacePath, { recursive: true });

  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    await providerMcpService.upsertProviderMcpServer('cursor', {
      name: 'cursor-stdio',
      scope: 'project',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'mcp-server'],
      env: { API_KEY: 'value' },
      workspacePath,
    });

    await providerMcpService.upsertProviderMcpServer('cursor', {
      name: 'cursor-http',
      scope: 'user',
      transport: 'http',
      url: 'http://localhost:3333/mcp',
      headers: { API_KEY: 'value' },
    });

    const cursorUserConfig = await readJson(path.join(tempRoot, '.cursor', 'mcp.json'));
    const cursorHttpServer = (cursorUserConfig.mcpServers as Record<string, unknown>)['cursor-http'] as Record<string, unknown>;
    assert.equal(cursorHttpServer.url, 'http://localhost:3333/mcp');
    assert.equal(cursorHttpServer.type, undefined);
  } finally {
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

/**
 * This test covers Antigravity MCP support for user/project scopes and its `serverUrl` field,
 * and that an edit keeps what only the CLI manages, such as a server being switched off.
 */
test('providerMcpService handles antigravity MCP JSON config formats', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-antigravity-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  const userConfigPath = path.join(tempRoot, '.gemini', 'config', 'mcp_config.json');
  await fs.mkdir(path.dirname(userConfigPath), { recursive: true });
  await fs.writeFile(userConfigPath, JSON.stringify({
    theme: 'kept',
    mcpServers: {
      switchedOff: { serverUrl: 'https://old.example.com/mcp', disabled: true, disabledTools: ['delete'] },
      untouched: { command: 'node', args: ['server.js'], disabled: true },
      emptyCommand: { command: '   ' },
      emptyUrl: { serverUrl: '' },
    },
  }), 'utf8');

  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    await providerMcpService.upsertProviderMcpServer('antigravity', {
      name: 'switchedOff',
      scope: 'user',
      transport: 'http',
      url: 'https://new.example.com/mcp',
      headers: { Authorization: 'Bearer value' },
    });
    await providerMcpService.upsertProviderMcpServer('antigravity', {
      name: 'project-stdio',
      scope: 'project',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'mcp-server'],
      env: { API_KEY: 'value' },
      workspacePath,
    });

    const userConfig = await readJson(userConfigPath);
    assert.equal(userConfig.theme, 'kept');
    const userServers = userConfig.mcpServers as Record<string, Record<string, unknown>>;
    assert.deepEqual(userServers.switchedOff, {
      disabled: true,
      disabledTools: ['delete'],
      serverUrl: 'https://new.example.com/mcp',
      headers: { Authorization: 'Bearer value' },
    });
    assert.deepEqual(userServers.untouched, { command: 'node', args: ['server.js'], disabled: true });

    const grouped = await providerMcpService.listProviderMcpServers('antigravity', { workspacePath });
    assert.deepEqual(grouped.user.map((server) => [server.name, server.transport]), [
      ['switchedOff', 'http'],
      ['untouched', 'stdio'],
    ]);
    assert.deepEqual(grouped.project.map((server) => [server.name, server.env]), [
      ['project-stdio', { API_KEY: 'value' }],
    ]);

    // Changing the transport leaves nothing of the old address behind.
    await providerMcpService.upsertProviderMcpServer('antigravity', {
      name: 'switchedOff', scope: 'user', transport: 'stdio', command: 'node',
    });
    const changed = (await readJson(userConfigPath)).mcpServers as Record<string, Record<string, unknown>>;
    assert.deepEqual(changed.switchedOff, {
      disabled: true, disabledTools: ['delete'], command: 'node', args: [], env: {},
    });

    const removed = await providerMcpService.removeProviderMcpServer('antigravity', { name: 'switchedOff', scope: 'user' });
    assert.equal(removed.removed, true);
    assert.equal('switchedOff' in ((await readJson(userConfigPath)).mcpServers as Record<string, unknown>), false);
  } finally {
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

/**
 * The MCP form has no working-directory field for Antigravity, so an edit sends
 * none. The one a server's entry has in the config file stays with its command.
 */
test('editing an antigravity server keeps the working directory its config file sets', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-antigravity-cwd-'));
  const userConfigPath = path.join(tempRoot, '.gemini', 'config', 'mcp_config.json');
  await fs.mkdir(path.dirname(userConfigPath), { recursive: true });
  await fs.writeFile(userConfigPath, JSON.stringify({
    mcpServers: { local: { command: 'node', args: ['old.js'], cwd: '/srv/tools' } },
  }), 'utf8');
  const readLocal = async () => ((await readJson(userConfigPath)).mcpServers as Record<string, unknown>).local;

  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    await providerMcpService.upsertProviderMcpServer('antigravity', {
      name: 'local', scope: 'user', transport: 'stdio', command: 'node', args: ['new.js'],
    });
    assert.deepEqual(await readLocal(), { command: 'node', args: ['new.js'], env: {}, cwd: '/srv/tools' });

    // An address is not started in a folder.
    await providerMcpService.upsertProviderMcpServer('antigravity', {
      name: 'local', scope: 'user', transport: 'http', url: 'https://example.com/mcp',
    });
    assert.deepEqual(await readLocal(), { serverUrl: 'https://example.com/mcp', headers: {} });
  } finally {
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

/**
 * `agy acp` does not start a project's own servers, so a chat is handed them:
 * those of the workspace and of the folders above it, up to the repository.
 */
test('antigravity chats are handed the servers of the project and its repository', { concurrency: false }, async (context) => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-antigravity-project-'));
  context.after(() => fs.rm(tempRoot, { recursive: true, force: true }));
  const warnings = context.mock.method(console, 'warn', () => {});
  const repository = path.join(tempRoot, 'repository');
  const workspacePath = path.join(repository, 'packages', 'app');
  const writeServers = async (folder: string, content: string) => {
    await fs.mkdir(path.join(folder, '.agents'), { recursive: true });
    await fs.writeFile(path.join(folder, '.agents', 'mcp_config.json'), content, 'utf8');
  };
  await fs.mkdir(path.join(repository, '.git'), { recursive: true });
  await writeServers(tempRoot, JSON.stringify({ mcpServers: { outside: { command: 'outside' } } }));
  await writeServers(repository, JSON.stringify({ mcpServers: {
    shared: { command: 'from-repository' },
    off: { command: 'from-repository' },
    docs: { serverUrl: 'https://docs.example.com/mcp', headers: { Authorization: 'Bearer value' } },
  } }));
  await writeServers(path.join(repository, 'packages'), '{ not json');
  await writeServers(workspacePath, JSON.stringify({ mcpServers: {
    shared: { command: 'npx', args: ['-y', 'mcp-server'], env: { API_KEY: 'value' } },
    off: { command: 'from-workspace', disabled: true },
  } }));

  assert.deepEqual(await new AntigravityMcpProvider().listAcpProjectServers(workspacePath), [
    { name: 'shared', command: 'npx', args: ['-y', 'mcp-server'], env: [{ name: 'API_KEY', value: 'value' }] },
    { type: 'http', name: 'docs', url: 'https://docs.example.com/mcp', headers: [{ name: 'Authorization', value: 'Bearer value' }] },
  ]);
  assert.equal(warnings.mock.callCount(), 1, 'the unreadable file is skipped and reported');
});

/**
 * A folder switches a server of the repository off by name. It does not have
 * to repeat how that server starts.
 */
test('an antigravity project switches off a server of its repository by name alone', { concurrency: false }, async (context) => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-antigravity-off-'));
  context.after(() => fs.rm(tempRoot, { recursive: true, force: true }));
  const workspacePath = path.join(tempRoot, 'packages', 'app');
  const writeServers = async (folder: string, servers: Record<string, unknown>) => {
    await fs.mkdir(path.join(folder, '.agents'), { recursive: true });
    await fs.writeFile(path.join(folder, '.agents', 'mcp_config.json'), JSON.stringify({ mcpServers: servers }), 'utf8');
  };
  await fs.mkdir(path.join(tempRoot, '.git'), { recursive: true });
  await writeServers(tempRoot, { docs: { command: 'from-repository' }, kept: { command: 'kept' } });
  await writeServers(workspacePath, { docs: { disabled: true } });

  assert.deepEqual(await new AntigravityMcpProvider().listAcpProjectServers(workspacePath), [
    { name: 'kept', command: 'kept', args: [], env: [] },
  ]);
});

/**
 * The Antigravity CLI leaves an empty config file behind on its first start.
 */
test('providerMcpService lists and adds antigravity servers while the CLI\'s config file is still empty', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-antigravity-empty-'));
  const configPath = path.join(tempRoot, '.gemini', 'config', 'mcp_config.json');
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, '', 'utf8');

  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    assert.deepEqual((await providerMcpService.listProviderMcpServers('antigravity')).user, []);
    await providerMcpService.upsertProviderMcpServer('antigravity', {
      name: 'first', scope: 'user', transport: 'stdio', command: 'node',
    });
    assert.deepEqual((await readJson(configPath)).mcpServers, { first: { command: 'node', args: [], env: {} } });
  } finally {
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

/**
 * This test covers the global MCP adder requirement: only http/stdio are allowed and
 * one payload is written to all providers.
 */
test('providerMcpService global adder writes to all providers and rejects unsupported transports', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-global-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await fs.mkdir(workspacePath, { recursive: true });

  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    const globalResult = await providerMcpService.addMcpServerToAllProviders({
      name: 'global-http',
      scope: 'project',
      transport: 'http',
      url: 'https://global.example.com/mcp',
      workspacePath,
    });

    assert.equal(globalResult.length, 5);
    assert.ok(globalResult.every((entry) => entry.created === true));

    const claudeProject = await readJson(path.join(workspacePath, '.mcp.json'));
    assert.ok((claudeProject.mcpServers as Record<string, unknown>)['global-http']);

    const codexProject = TOML.parse(await fs.readFile(path.join(workspacePath, '.codex', 'config.toml'), 'utf8')) as Record<string, unknown>;
    assert.ok((codexProject.mcp_servers as Record<string, unknown>)['global-http']);

    const opencodeProject = await readJson(path.join(workspacePath, 'opencode.json'));
    assert.ok((opencodeProject.mcp as Record<string, unknown>)['global-http']);

    const cursorProject = await readJson(path.join(workspacePath, '.cursor', 'mcp.json'));
    assert.ok((cursorProject.mcpServers as Record<string, unknown>)['global-http']);

    const antigravityProject = await readJson(path.join(workspacePath, '.agents', 'mcp_config.json'));
    assert.ok((antigravityProject.mcpServers as Record<string, unknown>)['global-http']);

    await assert.rejects(
      providerMcpService.addMcpServerToAllProviders({
        name: 'global-sse',
        scope: 'project',
        transport: 'sse',
        url: 'https://example.com/sse',
        workspacePath,
      }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'INVALID_GLOBAL_MCP_TRANSPORT' &&
        error.statusCode === 400,
    );
  } finally {
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

