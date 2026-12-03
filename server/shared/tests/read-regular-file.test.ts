import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { readJsonConfig, readRegularFile } from '@/shared/utils.js';

async function createDirectory(context: TestContext): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'read-regular-file-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('readRegularFile returns the contents of a regular file within the limit', async (context) => {
  const directory = await createDirectory(context);
  const filePath = path.join(directory, 'tasks.json');
  await writeFile(filePath, '{"tasks":[]}');
  assert.equal((await readRegularFile(filePath, 64)).toString('utf8'), '{"tasks":[]}');
  await assert.rejects(readRegularFile(filePath, 4), { code: 'FILE_TOO_LARGE' });
});

test('a FIFO, also behind a link, is refused at once', { skip: process.platform === 'win32', timeout: 10_000 }, async (context) => {
  const directory = await createDirectory(context);
  const fifo = path.join(directory, 'pipe');
  execFileSync('mkfifo', [fifo]);
  await symlink('pipe', path.join(directory, '.mcp.json'));

  // More reads than the filesystem pool has threads: none may stay pending.
  await Promise.all(Array.from({ length: 6 }, async () => {
    await assert.rejects(readRegularFile(fifo, 1024), { code: 'NOT_REGULAR_FILE' });
    await assert.rejects(readJsonConfig(path.join(directory, '.mcp.json')), { code: 'NOT_REGULAR_FILE' });
  }));
});

test('readJsonConfig still treats a missing file as an empty config', async (context) => {
  const directory = await createDirectory(context);
  assert.deepEqual(await readJsonConfig(path.join(directory, 'missing.json')), {});
});
