import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { sessionsDb } from '@/modules/database/index.js';
import { findCodexHistoryDependents } from '@/modules/providers/list/codex/codex-sessions.provider.js';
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
    const version = fileVersion(target.path);
    return version === null ? [] : [{
      ...target, batchId, fileVersion: version, directoryIdentity: directoryIdentity(target.path),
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

async function eraseBatch(records: readonly PendingTranscriptErasure[]): Promise<boolean> {
  // Reject changed entries before removing any file in this attempt. Keep the
  // committed requests so neither replacements nor active recordings are erased.
  for (const record of records) {
    const version = fileVersion(record.path);
    if (directoryIdentity(record.path) !== record.directoryIdentity
      || (version !== null && version !== record.fileVersion)) return false;
  }
  const claudeIds = new Set(records.filter((record) => record.provider === 'claude')
    .map((record) => record.providerSessionId).filter(Boolean));
  if (claudeIds.size && (await listBusyClaudeCliSessions()).some((live) => claudeIds.has(live.providerSessionId))) {
    return false;
  }
  const codexPaths = new Set(records.filter((record) => record.provider === 'codex').map((record) => record.path));
  const dependents = await findCodexHistoryDependents(codexPaths, new Set(), { includeNative: true });
  if (dependents.size) return false;

  for (const record of records) {
    const version = fileVersion(record.path);
    if (directoryIdentity(record.path) !== record.directoryIdentity
      || (version !== null && version !== record.fileVersion)) return false;
    if (version !== null) fs.unlinkSync(record.path);
    sessionsDb.completeTranscriptErasure(record.path, record.batchId);
  }
  return true;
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
