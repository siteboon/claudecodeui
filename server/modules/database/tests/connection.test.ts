import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

import { closeConnection, copyDatabaseFile, getConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';

const isWindows = process.platform === 'win32';
const modeOf = (filePath: string) => fs.statSync(filePath).mode & 0o777;

async function withUmask(run: (directory: string) => void | Promise<void>): Promise<void> {
  const previousPath = process.env.DATABASE_PATH;
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'database-connection-'));
  const previousUmask = process.umask(0o022);
  closeConnection();
  try {
    await run(directory);
  } finally {
    closeConnection();
    process.umask(previousUmask);
    if (previousPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousPath;
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test('a new data directory and its database files are owner-only', { skip: isWindows }, async () => {
  await withUmask(async (directory) => {
    const databasePath = path.join(directory, 'data', 'auth.db');
    process.env.DATABASE_PATH = databasePath;
    await initializeDatabase();
    getConnection().pragma('journal_mode = WAL');
    getConnection().exec('CREATE TABLE wal_probe (id INTEGER)');

    assert.equal(modeOf(path.dirname(databasePath)), 0o700);
    for (const suffix of ['', '-wal', '-shm']) {
      assert.equal(modeOf(databasePath + suffix), 0o600, `auth.db${suffix}`);
    }
  });
});

test('files of an earlier version are tightened, a directory the user made is not', { skip: isWindows }, async () => {
  await withUmask(async (directory) => {
    const shared = path.join(directory, 'shared');
    fs.mkdirSync(shared, { mode: 0o755 });
    const databasePath = path.join(shared, 'auth.db');
    process.env.DATABASE_PATH = databasePath;
    await initializeDatabase();
    closeConnection();
    fs.chmodSync(databasePath, 0o644);

    getConnection();
    assert.equal(modeOf(databasePath), 0o600);
    assert.equal(modeOf(shared), 0o755);
  });
});

test('an in-memory database leaves no file behind', async () => {
  await withUmask(async (directory) => {
    const previousDirectory = process.cwd();
    process.chdir(directory);
    try {
      process.env.DATABASE_PATH = ':memory:';
      await initializeDatabase();

      assert.equal(getConnection().memory, true);
      assert.deepEqual(fs.readdirSync(directory), []);
    } finally {
      process.chdir(previousDirectory);
    }
  });
});

test('a migrated copy is owner-only, whole, and leaves no temporary file', { skip: isWindows }, async () => {
  await withUmask((directory) => {
    const source = path.join(directory, 'legacy.db');
    const target = path.join(directory, 'auth.db');
    // Over two copy buffers, ending part-way through the third.
    const contents = randomBytes(2 * 1024 * 1024 + 12345);
    fs.writeFileSync(source, contents, { mode: 0o644 });
    // Left by an earlier start that was killed mid-copy.
    fs.writeFileSync(`${target}.migrating`, 'stale', { mode: 0o600 });

    copyDatabaseFile(source, target);

    assert.equal(modeOf(target), 0o600);
    assert.ok(fs.readFileSync(target).equals(contents));
    assert.deepEqual(fs.readdirSync(directory).sort(), ['auth.db', 'legacy.db']);
  });
});

test('a copy that fails part-way leaves neither a target nor a temporary file', async () => {
  await withUmask((directory) => {
    const source = path.join(directory, 'legacy.db');
    const target = path.join(directory, 'auth.db');
    fs.writeFileSync(source, randomBytes(2 * 1024 * 1024 + 1));
    const realWriteSync = fs.writeSync;
    let writes = 0;
    const writeSync = mock.method(fs, 'writeSync', (...args: Parameters<typeof fs.writeSync>) => {
      writes += 1;
      if (writes === 2) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      return Reflect.apply(realWriteSync, fs, args);
    });
    try {
      assert.throws(() => copyDatabaseFile(source, target), /no space left/);
    } finally {
      writeSync.mock.restore();
    }

    assert.equal(writes, 2);
    assert.deepEqual(fs.readdirSync(directory), ['legacy.db']);
  });
});
