/**
 * Database connection management.
 *
 * Owns the single SQLite connection used across all repositories.
 * Handles path resolution, directory creation, legacy database migration,
 * and eager app_config bootstrap so the auth middleware can read the
 * JWT secret before the full schema is applied.
 *
 * Consumers should never create their own Database instance — they use
 * `getConnection()` to obtain the shared singleton.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import Database from 'better-sqlite3';

import { APP_CONFIG_TABLE_SCHEMA_SQL } from '@/modules/database/schema.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---------------------------------------------------------------------------
// Path resolution
// ---------------------------------------------------------------------------

/**
 * Resolves the database file path from environment or falls back
 * to the legacy location inside the server/database/ folder.
 *
 * Priority:
 *   1. DATABASE_PATH environment variable (set by cli.js or load-env-vars.js)
 *   2. Legacy path: server/database/auth.db
 */
function resolveDatabasePath(): string {
    // process.env.DATABASE_PATH is set by load-env-vars.js to either the .env value or a default(~/.cloudcli/auth.db) in the user's home directory. 
    return process.env.DATABASE_PATH || resolveLegacyDatabasePath();
}

/**
 * Resolves the legacy database path (always inside server/database/).
 * Used for the one-time migration to the new external location.
 */
function resolveLegacyDatabasePath(): string {
  const serverDir = path.resolve(__dirname, '..', '..', '..');
  return path.join(serverDir, 'database', 'auth.db');
}

// ---------------------------------------------------------------------------
// Directory & migration helpers
// ---------------------------------------------------------------------------

function ensureDatabaseDirectory(dbPath: string): void {
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    console.log('Created database directory:', dir);
  }
}

/**
 * Limits the database files to their owner. They hold the token signing secret,
 * API keys and git credentials in plain text. A directory that already existed
 * keeps its mode: it can be a shared one the user picked. A file the process
 * may not change (another owner, a read-only mount) is reported, not fatal.
 * Windows has no POSIX modes; there the profile directory's ACL applies.
 */
function restrictDatabaseFiles(databasePath: string): void {
  if (process.platform === 'win32') return;

  // SQLite gives -journal, -wal and -shm the mode of the database, but files
  // written by an earlier version can still carry the old one.
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const filePath = databasePath + suffix;
    try {
      const stats = fs.statSync(filePath, { throwIfNoEntry: false });
      if (stats?.isFile() && (stats.mode & 0o077) !== 0) {
        fs.chmodSync(filePath, 0o600);
      }
    } catch (err: any) {
      console.warn('Could not restrict database file permissions', { file: filePath, error: err.message });
    }
  }
}

/** The name SQLite opens as a private in-memory database instead of a file. */
const IN_MEMORY_DATABASE = ':memory:';

// Large enough to copy quickly, small enough that a database of any size fits.
const COPY_CHUNK_BYTES = 1024 * 1024;

/**
 * Copies a database file into one only its owner can read. `copyFileSync` would
 * give the copy the source's mode, and a legacy file the process cannot
 * restrict keeps a wide one. The copy streams through a fixed buffer, so a file
 * of any size fits, into a temporary file that is renamed into place: SQLite
 * never opens a partial copy. Used by the legacy migration below, and exported
 * for the connection tests.
 */
export function copyDatabaseFile(sourcePath: string, targetPath: string): void {
  const temporaryPath = `${targetPath}.migrating`;
  // A start that was killed mid-copy left its temporary file, with the same
  // secrets; the migration runs once, at startup, before anything else opens it.
  fs.rmSync(temporaryPath, { force: true });
  const target = fs.openSync(temporaryPath, 'wx', 0o600);
  let copied = false;
  try {
    const source = fs.openSync(sourcePath, 'r');
    try {
      const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
      let bytesRead: number;
      while ((bytesRead = fs.readSync(source, buffer, 0, buffer.length, null)) > 0) {
        let bytesWritten = 0;
        while (bytesWritten < bytesRead) {
          bytesWritten += fs.writeSync(target, buffer, bytesWritten, bytesRead - bytesWritten);
        }
      }
    } finally {
      fs.closeSync(source);
    }
    fs.fsyncSync(target);
    copied = true;
  } finally {
    fs.closeSync(target);
    if (!copied) fs.rmSync(temporaryPath, { force: true });
  }
  fs.renameSync(temporaryPath, targetPath);
}

/** Creates a missing database file owner-only, before SQLite would create it with the umask's mode. */
function createDatabaseFile(dbPath: string): void {
  if (!fs.existsSync(dbPath)) {
    fs.closeSync(fs.openSync(dbPath, 'a', 0o600));
  }
}

/**
 * If the database was moved to an external location (e.g. ~/.cloudcli/)
 * but the user still has a legacy auth.db inside the install directory,
 * copy it to the new location as a one-time migration.
 */
function migrateLegacyDatabase(targetPath: string): void {
  const legacyPath = resolveLegacyDatabasePath();

  if (targetPath === legacyPath) return;
  if (fs.existsSync(targetPath)) return;
  if (!fs.existsSync(legacyPath)) return;

  try {
    copyDatabaseFile(legacyPath, targetPath);
    console.log('Migrated legacy database', { from: legacyPath, to: targetPath });


    // copy the write-ahead log and shared memory files (auth.db-wal, auth.db-shm) if they exist, to preserve any uncommitted transactions
    for (const suffix of ['-wal', '-shm']) {
      const src = legacyPath + suffix;
      if (fs.existsSync(src)) {
        copyDatabaseFile(src, targetPath + suffix);
      }
    }
  } catch (err: any) {
    console.error('Could not migrate legacy database', { error: err.message });
  }
}


// ---------------------------------------------------------------------------
// Singleton connection
// ---------------------------------------------------------------------------

let instance: Database.Database | null = null;

/**
 * Returns the shared database connection, creating it on first call.
 *
 * The first invocation:
 *   1. Resolves the target database path
 *   2. Ensures the parent directory exists
 *   3. Migrates from the legacy install-directory path if needed
 *   4. Limits the database files to their owner
 *   5. Opens the SQLite connection
 *   6. Eagerly creates the app_config table (auth reads JWT secret at import time)
 */
export function getConnection(): Database.Database {
  if (instance) return instance;

  const dbPath = resolveDatabasePath();

  ensureDatabaseDirectory(dbPath);
  // An in-memory database has no file to migrate into, create or restrict,
  // and opening one leaves the files on disk as they are.
  if (dbPath !== IN_MEMORY_DATABASE) {
    // The migration leaves the legacy file in place, with the same secrets.
    restrictDatabaseFiles(resolveLegacyDatabasePath());
    migrateLegacyDatabase(dbPath);
    createDatabaseFile(dbPath);
    restrictDatabaseFiles(dbPath);
  }

  instance = new Database(dbPath);

  // app_config must exist immediately — the auth middleware reads
  // the JWT secret at module-load time, before initializeDatabase() runs.
  instance.exec(APP_CONFIG_TABLE_SCHEMA_SQL);

  return instance;
}

/**
 * Returns the resolved database file path without opening a connection.
 * Useful for diagnostics and CLI status commands.
 */
export function getDatabasePath(): string {
  return resolveDatabasePath();
}

/**
 * Closes the database connection and clears the singleton.
 * Primarily used for graceful shutdown or testing.
 */
export function closeConnection(): void {
  if (instance) {
    instance.close();
    instance = null;
    console.log('Database connection closed');
  }
}
