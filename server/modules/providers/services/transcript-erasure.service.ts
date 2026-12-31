import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { sessionsDb } from '@/modules/database/index.js';
import { scanCodexHistoryForErasure } from '@/modules/providers/list/codex/codex-sessions.provider.js';
import { antigravityCliLivenessService } from '@/modules/providers/services/antigravity-cli-liveness.service.js';
import { listBusyClaudeCliSessions } from '@/modules/providers/services/claude-cli-liveness.service.js';
import { AppError } from '@/shared/index.js';
import type { PendingTranscriptErasure, TranscriptErasureTarget } from '@/shared/index.js';

const runningBatches = new Map<string, Promise<boolean>>();

function directoryIdentity(filePath: string): string {
  const { dev, ino } = fs.statSync(path.dirname(filePath), { bigint: true });
  return `${dev}:${ino}`;
}

function fileVersion(filePath: string): string | null {
  try {
    const file = fs.lstatSync(filePath, { bigint: true });
    if (!file.isFile()) throw new Error('Expected a regular transcript file.');
    return [file.dev, file.ino, file.ctimeNs, file.mtimeNs, file.size].join(':');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Captures the regular files selected by session removal before any delete is committed. */
export function prepareTranscriptErasures(targets: readonly TranscriptErasureTarget[]): PendingTranscriptErasure[] {
  const batchId = randomUUID();
  const uniqueTargets = new Map(targets.map((target) => [target.path, target]));
  return Array.from(uniqueTargets.values()).flatMap((target) => {
    let directory: string;
    try {
      directory = directoryIdentity(target.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      throw new AppError('Transcript storage is unavailable. Restore access before deleting the session.', {
        code: 'SESSION_TRANSCRIPT_STORAGE_UNVERIFIED', statusCode: 409,
      });
    }
    const version = fileVersion(target.path);
    return version === null ? [] : [{
      ...target, batchId, fileVersion: version, directoryIdentity: directory,
    }];
  });
}

/** Rechecks the selected files before session removal commits the queue. */
export function confirmTranscriptErasures(
  targets: readonly TranscriptErasureTarget[],
  erasures: readonly PendingTranscriptErasure[],
): void {
  const expected = new Map(erasures.map((record) => [record.path, record]));
  const changed = targets.some((target) => {
    const record = expected.get(target.path);
    return fileVersion(target.path) !== (record?.fileVersion ?? null)
      || (record && directoryIdentity(record.path) !== record.directoryIdentity);
  });
  if (changed) {
    throw new AppError('A transcript changed during removal. Review the sessions and try again.', {
      code: 'SESSION_REMOVAL_SCOPE_CHANGED', statusCode: 409,
    });
  }
}

/** Used by JSONL synchronizers immediately before upserting an artifact parsed earlier. */
export function indexSessionTranscript(
  providerSessionId: string,
  provider: string,
  projectPath: string,
  name: string | undefined,
  createdAt: string | undefined,
  updatedAt: string | undefined,
  filePath: string,
): string | null {
  if (sessionsDb.isTranscriptErasurePending(path.resolve(filePath), provider, providerSessionId)
    || !fs.existsSync(filePath)) return null;
  return sessionsDb.createSession(providerSessionId, provider, projectPath, name, createdAt, updatedAt, filePath);
}

/** Session removal and delayed erasure both respect turns running outside CloudCLI. */
export async function hasBusyNativeSession(
  targets: readonly Pick<TranscriptErasureTarget, 'provider' | 'providerSessionId'>[],
): Promise<boolean> {
  for (const provider of ['claude', 'antigravity']) {
    const ids = new Set(targets.filter((target) => target.provider === provider)
      .map((target) => target.providerSessionId).filter(Boolean));
    if (!ids.size) continue;
    const live = provider === 'claude'
      ? await listBusyClaudeCliSessions()
      : await antigravityCliLivenessService.listSessions();
    if (live.some((session) => ids.has(session.providerSessionId))) return true;
  }
  return false;
}

async function eraseBatch(records: readonly PendingTranscriptErasure[]): Promise<boolean> {
  // Reject changed entries before removing any file in this attempt. Keep the
  // committed requests so neither replacements nor active recordings are erased.
  for (const record of records) {
    const version = fileVersion(record.path);
    if (directoryIdentity(record.path) !== record.directoryIdentity
      || (version !== null && version !== record.fileVersion)) return false;
  }
  if (await hasBusyNativeSession(records)) return false;
  const codexPaths = new Set(records.filter((record) => record.provider === 'codex').map((record) => record.path));
  const history = await scanCodexHistoryForErasure(codexPaths, new Set());
  if (history.dependents.size) return false;

  const directories = new Map<string, number>();
  const presentFiles = new Map<string, string>();
  try {
    for (const record of records) {
      const version = fileVersion(record.path);
      if (directoryIdentity(record.path) !== record.directoryIdentity
        || (version !== null && version !== record.fileVersion)) return false;
      if (version === null) continue;

      // Linux can keep unlink bound to this directory even if the visible mount is replaced.
      let erasePath = record.path;
      if (process.platform === 'linux') {
        const directory = path.dirname(record.path);
        let fd = directories.get(directory);
        if (fd === undefined) {
          fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
          directories.set(directory, fd);
        }
        const { dev, ino } = fs.fstatSync(fd, { bigint: true });
        if (`${dev}:${ino}` !== record.directoryIdentity) return false;
        erasePath = `/proc/self/fd/${fd}/${path.basename(record.path)}`;
        if (fileVersion(erasePath) !== version) return false;
      }
      presentFiles.set(record.path, erasePath);
    }

    // Check the scanned inputs after checking target identity, with no await before unlink.
    history.confirm();
    for (const record of records) {
      const erasePath = presentFiles.get(record.path);
      if (erasePath) fs.unlinkSync(erasePath);
      if (directoryIdentity(record.path) !== record.directoryIdentity) return false;
      sessionsDb.completeTranscriptErasure(record.path, record.batchId);
    }
    return true;
  } finally {
    for (const fd of directories.values()) fs.closeSync(fd);
  }
}

/** Tries a committed removal immediately, or retries outstanding requests on a watcher tick. */
export async function retryPendingTranscriptErasures(batchId?: string): Promise<boolean> {
  const batches = new Map<string, PendingTranscriptErasure[]>();
  for (const record of sessionsDb.getPendingTranscriptErasures()) {
    if (batchId && record.batchId !== batchId) continue;
    const existing = batches.get(record.batchId);
    if (existing) existing.push(record);
    else batches.set(record.batchId, [record]);
  }

  const outcomes = await Promise.all(Array.from(batches, ([id, records]) => {
    const running = runningBatches.get(id);
    if (running) return running;
    const attempt = eraseBatch(records).catch((error: unknown) => {
      console.warn('[Sessions] Transcript erasure remains pending:', error);
      return false;
    }).finally(() => runningBatches.delete(id));
    runningBatches.set(id, attempt);
    return attempt;
  }));
  return outcomes.every(Boolean);
}
