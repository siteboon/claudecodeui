import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  AntigravityMcpProvider,
  splitCommandTokens,
} from '@/modules/providers/list/antigravity/antigravity-mcp.provider.js';
import { AppError } from '@/shared/utils.js';

test('AntigravityMcpProvider preserves spaces in command paths and arguments when reading mcp_config.json', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-mcp-test-'));
  const configPath = path.join(tmpDir, 'mcp_config.json');
  const prevPath = process.env.ANTIGRAVITY_MCP_CONFIG_PATH;
  process.env.ANTIGRAVITY_MCP_CONFIG_PATH = configPath;

  try {
    await fs.writeFile(configPath, JSON.stringify({
      mcpServers: {
        'local-tool': {
          command: 'C:\\My Tools\\node.exe',
          args: ['--workspace', 'C:\\My Project\\app', '--flag=two words'],
          env: { API_KEY: 'secret' },
        },
        context7: {
          disabled: false,
          serverUrl: 'https://mcp.context7.com/mcp',
          headers: { Authorization: 'Bearer tok' },
        },
      },
    }));

    const provider = new AntigravityMcpProvider();
    const servers = await provider.listServersForScope('user');
    const byName = new Map(servers.map((server) => [server.name, server]));

    assert.deepEqual(byName.get('local-tool'), {
      provider: 'antigravity',
      name: 'local-tool',
      scope: 'user',
      transport: 'stdio',
      command: 'C:\\My Tools\\node.exe',
      args: ['--workspace', 'C:\\My Project\\app', '--flag=two words'],
      url: undefined,
      env: { API_KEY: 'secret' },
      headers: undefined,
    });

    assert.deepEqual(byName.get('context7'), {
      provider: 'antigravity',
      name: 'context7',
      scope: 'user',
      transport: 'http',
      command: undefined,
      args: undefined,
      url: 'https://mcp.context7.com/mcp',
      env: undefined,
      headers: { Authorization: 'Bearer tok' },
    });

    await assert.rejects(
      () => provider.upsertServer({ name: 'bad-stdio', scope: 'user', transport: 'stdio' }),
      (error: unknown) => error instanceof AppError && error.statusCode === 400 && error.code === 'INVALID_MCP_SERVER',
    );
    await assert.rejects(
      () => provider.upsertServer({ name: 'bad-http', scope: 'user', transport: 'http' }),
      (error: unknown) => error instanceof AppError && error.statusCode === 400 && error.code === 'INVALID_MCP_SERVER',
    );
  } finally {
    if (prevPath === undefined) {
      delete process.env.ANTIGRAVITY_MCP_CONFIG_PATH;
    } else {
      process.env.ANTIGRAVITY_MCP_CONFIG_PATH = prevPath;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('splitCommandTokens preserves quoted arguments with spaces', () => {
  assert.deepEqual(
    splitCommandTokens('"/opt/My Bin/node" --dir "C:\\My Project" \'single arg\' plain'),
    ['/opt/My Bin/node', '--dir', 'C:\\My Project', 'single arg', 'plain'],
  );
});
