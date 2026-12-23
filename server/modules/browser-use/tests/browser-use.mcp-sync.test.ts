import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { browserUseService } from '@/modules/browser-use/browser-use.service.js';
import { closeConnection, initializeDatabase } from '@/modules/database/index.js';

const MCP_SERVER_NAME = 'cloudcli-browser';

type ClaudeConfig = {
  mcpServers?: Record<string, { command?: string; args?: string[]; env?: Record<string, string> }>;
};

// Provider config locations that can point outside the home folder.
const PROVIDER_CONFIG_ENV_KEYS = [
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_CONTENT',
  'OPENCODE_CONFIG_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
];

/**
 * Runs a test with its own home folder and database, so the provider MCP configs
 * that the service writes never touch the real user files.
 */
async function withIsolatedHome(runTest: (homeDir: string) => Promise<void>): Promise<void> {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-mcp-sync-'));
  const previousEnv = Object.fromEntries(
    ['DATABASE_PATH', 'SERVER_PORT', ...PROVIDER_CONFIG_ENV_KEYS].map((key) => [key, process.env[key]]),
  );
  for (const key of PROVIDER_CONFIG_ENV_KEYS) delete process.env[key];
  const originalHomedir = os.homedir;
  (os as any).homedir = () => tempRoot;

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempRoot, 'auth.db');
  // An existing file stops initialization from copying a legacy server/database/auth.db,
  // whose Browser setting would otherwise leak into the test.
  await fs.writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();

  try {
    await runTest(tempRoot);
  } finally {
    closeConnection();
    (os as any).homedir = originalHomedir;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
}

async function readClaudeBrowserEntry(homeDir: string) {
  const config = JSON.parse(await fs.readFile(path.join(homeDir, '.claude.json'), 'utf8')) as ClaudeConfig;
  return config.mcpServers?.[MCP_SERVER_NAME];
}

test('the Browser MCP entry follows the port of the server that starts later', { concurrency: false }, async () => {
  await withIsolatedHome(async (homeDir) => {
    process.env.SERVER_PORT = '3001';
    await browserUseService.updateSettings({ enabled: true });
    assert.equal(
      (await readClaudeBrowserEntry(homeDir))?.env?.CLOUDCLI_BROWSER_USE_API_URL,
      'http://127.0.0.1:3001/api/browser-use-mcp',
    );

    // A later start on another port, with Browser still on from the earlier run.
    process.env.SERVER_PORT = '18887';
    await browserUseService.syncAgentMcp();

    assert.equal(
      (await readClaudeBrowserEntry(homeDir))?.env?.CLOUDCLI_BROWSER_USE_API_URL,
      'http://127.0.0.1:18887/api/browser-use-mcp',
    );
  });
});

test('the startup sync does not register the Browser MCP entry when Browser is off', { concurrency: false }, async () => {
  await withIsolatedHome(async (homeDir) => {
    process.env.SERVER_PORT = '18887';
    await browserUseService.syncAgentMcp();

    const claudeConfig = await fs.readFile(path.join(homeDir, '.claude.json'), 'utf8').catch(() => null);
    assert.equal(claudeConfig === null || !(JSON.parse(claudeConfig) as ClaudeConfig).mcpServers?.[MCP_SERVER_NAME], true);
  });
});
