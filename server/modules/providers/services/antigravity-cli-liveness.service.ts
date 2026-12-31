import fsp from 'node:fs/promises';
import path from 'node:path';

import Database from 'better-sqlite3';

import { getAntigravityDataDir } from '@/shared/index.js';

type AntigravityCliSession = {
  providerSessionId: string;
  startedAt: number;
};

type LivenessOptions = {
  procRoot?: string;
  getDataDirectory?: () => string;
};

type NativeSummary = {
  conversation_id: string;
  last_user_input_time: string;
};

const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * How the kernel names a file in `/proc/locks`: the device's major and minor
 * number in hex, and the inode. Used below to look a presence file up, and by
 * this service's tests to write such a line.
 */
export function getLinuxFileLockIdentity(device: bigint, inode: bigint): string {
  const major = ((device >> 8n) & 0xfffn) | ((device >> 32n) & 0xfffff000n);
  const minor = (device & 0xffn) | ((device >> 12n) & 0xffffff00n);
  return `${major.toString(16)}:${minor.toString(16)}:${inode}`;
}

/**
 * The process holding each exclusive whole-file `flock`, by file identity. Only
 * a granted lock proves an owner: waiting requests, shared locks and SQLite's
 * POSIX locks are left out.
 */
function parseLinuxExclusiveFileLocks(contents: string): Map<string, number> {
  const holders = new Map<string, number>();
  for (const line of contents.split('\n')) {
    const match = /^\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+(\d+)\s+([\da-f]+):([\da-f]+):(\d+)\s+0\s+EOF\s*$/i.exec(line);
    if (!match || Number(match[1]) <= 0) continue;
    const key = `${BigInt(`0x${match[2]}`).toString(16)}:${BigInt(`0x${match[3]}`).toString(16)}:${match[4]}`;
    holders.set(key, Number(match[1]));
  }
  return holders;
}

/** Finds the conversations a running Antigravity CLI is working on. Tests pass their own folders. */
export function createAntigravityCliLivenessService(options: LivenessOptions = {}) {
  const procRoot = options.procRoot ?? '/proc';
  const getDataDirectory = options.getDataDirectory ?? getAntigravityDataDir;

  async function listSessions(): Promise<AntigravityCliSession[]> {
    if (process.platform !== 'linux') return [];
    const directory = getDataDirectory();
    const databasePath = path.join(directory, 'conversation_summaries.db');
    let summaries: NativeSummary[];
    try {
      // A read-only connection neither creates a store for an uninstalled CLI
      // nor changes AGY's own journaling. Keep it open only for this snapshot.
      await fsp.access(databasePath);
      const database = new Database(databasePath, { readonly: true, fileMustExist: true, timeout: 100 });
      try {
        summaries = database.prepare(`
          SELECT conversation_id, last_user_input_time
          FROM conversation_summaries
          WHERE killed = 0 AND (
            status IN ('CASCADE_RUN_STATUS_RUNNING', 'CASCADE_RUN_STATUS_BUSY', 'CASCADE_RUN_STATUS_CANCELING')
            OR not_fully_idle = 1
          )
        `).all() as NativeSummary[];
      } finally {
        database.close();
      }
    } catch (error) {
      // Missing/older AGY stores and a momentarily busy SQLite writer provide
      // no activity evidence. Other I/O failures remain visible to callers.
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'SQLITE_ERROR', 'SQLITE_BUSY', 'SQLITE_CANTOPEN']
        .includes((error as NodeJS.ErrnoException).code ?? '')) {
        return [];
      }
      throw error;
    }

    const sessions: AntigravityCliSession[] = [];
    for (const summary of summaries) {
      if (!CONVERSATION_ID.test(summary.conversation_id)) continue;
      try {
        const presence = await fsp.stat(path.join(directory, 'presence', `${summary.conversation_id}.lock`), { bigint: true });
        // Read after presence inspection so a newly acquired native lock is included.
        const locks = await fsp.readFile(path.join(procRoot, 'locks'), 'utf8');
        const holders = parseLinuxExclusiveFileLocks(locks);
        const pid = holders.get(getLinuxFileLockIdentity(presence.dev, presence.ino));
        if (!pid) continue;
        const processDirectory = path.join(procRoot, String(pid));
        const [owner, executable, processStat] = await Promise.all([
          fsp.stat(processDirectory),
          fsp.readlink(path.join(processDirectory, 'exe')),
          fsp.readFile(path.join(processDirectory, 'stat'), 'utf8'),
        ]);
        if (owner.uid !== process.getuid?.() || path.basename(executable.replace(/ \(deleted\)$/, '')) !== 'agy') continue;
        const state = processStat.slice(processStat.lastIndexOf(')') + 2).trim().split(/\s+/)[0];
        if (!state || state === 'Z' || state === 'X') continue;
        const startedAt = Date.parse(summary.last_user_input_time.replace(' ', 'T'));
        sessions.push({
          providerSessionId: summary.conversation_id,
          // A just-created summary can still contain Go's year-one zero time.
          startedAt: Number.isFinite(startedAt) && startedAt > 0 ? startedAt : Number(presence.mtimeMs),
        });
      } catch (error) {
        if (['ENOENT', 'ESRCH', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) continue;
        throw error;
      }
    }
    return sessions;
  }

  return { listSessions };
}

/** Used by the sessions service to show a session as busy while an Antigravity CLI outside CloudCLI works on it. */
export const antigravityCliLivenessService = createAntigravityCliLivenessService();
