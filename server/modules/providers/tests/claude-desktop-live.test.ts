import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';

import { findActiveClaudeDesktopSession } from '@/modules/providers/list/claude/claude-desktop-live.provider.js';

const directories: string[] = [];
const originalConfigDir = process.env.CLAUDE_CONFIG_DIR;

async function registryDir(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'claude-desktop-live-'));
  directories.push(root);
  process.env.CLAUDE_CONFIG_DIR = root;
  await mkdir(path.join(root, 'sessions'), { recursive: true });
  return root;
}

afterEach(async () => {
  if (originalConfigDir === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR;
  } else {
    process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
  }
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

test('finds a live Claude Desktop session from the CLI session registry', async () => {
  const root = await registryDir();
  await writeFile(
    path.join(root, 'sessions', `${process.pid}.json`),
    JSON.stringify({
      pid: process.pid,
      sessionId: 'session-1',
      cwd: 'C:\\work',
      messagingSocketPath: '\\\\.\\pipe\\LOCAL\\cc-msg-test',
      updatedAt: 1,
    }),
    'utf8',
  );

  assert.deepEqual(await findActiveClaudeDesktopSession('session-1'), {
    pid: process.pid,
    sessionId: 'session-1',
    socketPath: '\\\\.\\pipe\\LOCAL\\cc-msg-test',
    cwd: 'C:\\work',
  });
});

test('ignores a session whose process is no longer alive', async () => {
  const root = await registryDir();
  await writeFile(
    path.join(root, 'sessions', '999999.json'),
    JSON.stringify({
      pid: 999999,
      sessionId: 'session-dead',
      messagingSocketPath: '\\\\.\\pipe\\LOCAL\\cc-msg-dead',
      updatedAt: 2,
    }),
    'utf8',
  );

  assert.equal(await findActiveClaudeDesktopSession('session-dead'), undefined);
});

test('returns undefined when no registry entry matches', async () => {
  await registryDir();
  assert.equal(await findActiveClaudeDesktopSession('missing'), undefined);
});
