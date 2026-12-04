import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

import { closeConnection, copyDatabaseFiles, getConnection, migrateLegacyDatabase } from '@/modules/database/connection.js';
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

/** Replaces `fs[name]` while `run` runs; the `failOn`-th call throws ENOSPC, the others go through. */
function failingCall<Name extends 'writeSync' | 'renameSync'>(name: Name, failOn: number, run: () => void): number {
  const real = fs[name] as (...args: unknown[]) => unknown;
  let calls = 0;
  const replaced = mock.method(fs, name, ((...args: unknown[]) => {
    calls += 1;
    if (calls === failOn) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    return Reflect.apply(real, fs, args);
  }) as never);
  try {
    run();
  } finally {
    replaced.mock.restore();
  }
  return calls;
}

test('a migrated copy is owner-only, whole, and leaves no temporary file', { skip: isWindows }, async () => {
  await withUmask((directory) => {
    const source = path.join(directory, 'legacy.db');
    const target = path.join(directory, 'auth.db');
    // Over two copy buffers, ending part-way through the third.
    const contents = randomBytes(2 * 1024 * 1024 + 12345);
    fs.writeFileSync(source, contents, { mode: 0o644 });
    // Left by an earlier start that was killed mid-copy.
    fs.writeFileSync(`${target}.migrating`, 'stale', { mode: 0o600 });

    copyDatabaseFiles(source, target);

    assert.equal(modeOf(target), 0o600);
    assert.ok(fs.readFileSync(target).equals(contents));
    assert.deepEqual(fs.readdirSync(directory).sort(), ['auth.db', 'legacy.db']);
  });
});

test('the write-ahead log and shared memory files are copied with the database', { skip: isWindows }, async () => {
  await withUmask((directory) => {
    const source = path.join(directory, 'legacy.db');
    const target = path.join(directory, 'auth.db');
    const contents = new Map(['', '-wal', '-shm'].map((suffix) => [suffix, randomBytes(4096)]));
    for (const [suffix, bytes] of contents) fs.writeFileSync(source + suffix, bytes, { mode: 0o644 });

    copyDatabaseFiles(source, target);

    for (const [suffix, bytes] of contents) {
      assert.equal(modeOf(target + suffix), 0o600, `auth.db${suffix}`);
      assert.ok(fs.readFileSync(target + suffix).equals(bytes), `auth.db${suffix}`);
    }
    assert.equal(fs.readdirSync(directory).length, 6);
  });
});

test('a copy that fails part-way leaves neither a target nor a temporary file', async () => {
  await withUmask((directory) => {
    const source = path.join(directory, 'legacy.db');
    const target = path.join(directory, 'auth.db');
    fs.writeFileSync(source, randomBytes(2 * 1024 * 1024 + 1));

    const writes = failingCall('writeSync', 2, () => {
      assert.throws(() => copyDatabaseFiles(source, target), /no space left/);
    });

    assert.equal(writes, 2);
    assert.deepEqual(fs.readdirSync(directory), ['legacy.db']);
  });
});

test('a database whose log cannot be copied is not migrated without it', async () => {
  await withUmask((directory) => {
    const source = path.join(directory, 'legacy.db');
    const target = path.join(directory, 'auth.db');
    fs.writeFileSync(source, randomBytes(4096));
    fs.writeFileSync(`${source}-wal`, randomBytes(4096));

    // The database's one write goes through; the log's fails.
    failingCall('writeSync', 2, () => {
      assert.throws(() => copyDatabaseFiles(source, target), /no space left/);
    });
    assert.deepEqual(fs.readdirSync(directory).sort(), ['legacy.db', 'legacy.db-wal']);

    // Nothing of the failed attempt is in the way of another.
    copyDatabaseFiles(source, target);
    assert.ok(fs.readFileSync(`${target}-wal`).equals(fs.readFileSync(`${source}-wal`)));
  });
});

test('a rename that fails removes the copies already in place and the temporary files', async () => {
  await withUmask((directory) => {
    const source = path.join(directory, 'legacy.db');
    const target = path.join(directory, 'auth.db');
    fs.writeFileSync(source, randomBytes(4096));
    fs.writeFileSync(`${source}-wal`, randomBytes(4096));

    // The log is renamed first; the database, last, fails.
    const renames = failingCall('renameSync', 2, () => {
      assert.throws(() => copyDatabaseFiles(source, target), /no space left/);
    });

    assert.equal(renames, 2);
    assert.deepEqual(fs.readdirSync(directory).sort(), ['legacy.db', 'legacy.db-wal']);
  });
});

test('a log left beside the target by a killed start, placed or temporary, is not kept with a database that has none', async () => {
  await withUmask((directory) => {
    const source = path.join(directory, 'legacy.db');
    const target = path.join(directory, 'auth.db');
    fs.writeFileSync(source, randomBytes(4096));
    // Renamed into place before the start was killed; the legacy log has since been checkpointed away.
    fs.writeFileSync(`${target}-wal`, randomBytes(4096));
    fs.writeFileSync(`${target}-shm.migrating`, randomBytes(4096));
    fs.writeFileSync(`${target}-wal.migrating`, randomBytes(4096));

    copyDatabaseFiles(source, target);

    assert.deepEqual(fs.readdirSync(directory).sort(), ['auth.db', 'legacy.db']);
  });
});

test('a migration that fails stops the start, so the next one migrates', async () => {
  await withUmask((directory) => {
    const legacy = path.join(directory, 'legacy.db');
    const target = path.join(directory, 'data', 'auth.db');
    fs.mkdirSync(path.dirname(target));
    fs.writeFileSync(legacy, randomBytes(4096));

    failingCall('writeSync', 1, () => {
      assert.throws(() => migrateLegacyDatabase(target, legacy), (error: Error) => {
        assert.match(error.message, /Could not migrate the legacy database .*no space left on device/);
        assert.equal((error.cause as NodeJS.ErrnoException).code, 'ENOSPC');
        return true;
      });
    });
    assert.deepEqual(fs.readdirSync(path.dirname(target)), []);

    const log = mock.method(console, 'log', () => {});
    try {
      migrateLegacyDatabase(target, legacy);
    } finally {
      log.mock.restore();
    }
    assert.ok(fs.readFileSync(target).equals(fs.readFileSync(legacy)));
  });
});
