import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import Database from 'better-sqlite3';

import { isAntigravityConversationActive } from '@/modules/providers/list/antigravity/antigravity-runtime.provider.js';
import {
  antigravityBrainTranscriptPathFor,
  antigravityConversationDbPathFor,
  ensureTranscriptsRoot,
  transcriptPathFor,
} from '@/modules/providers/list/antigravity/antigravity-store.js';
import type { IProviderFork } from '@/shared/interfaces.js';
import { AppError } from '@/shared/utils.js';

async function removeIfExists(filePath: string): Promise<void> {
  try {
    await fsp.unlink(filePath);
  } catch {
    // Best-effort cleanup for partial fork artifacts.
  }
}

async function copyCloudcliTranscript(
  sourceJsonlPath: string,
  forkJsonlPath: string,
  forkProviderSessionId: string,
  title?: string,
): Promise<void> {
  await ensureTranscriptsRoot();
  let raw: string;
  try {
    raw = await fsp.readFile(sourceJsonlPath, 'utf8');
  } catch {
    throw new AppError('Source transcript for this Antigravity session could not be read.', {
      code: 'FORK_SOURCE_NOT_READY',
      statusCode: 409,
    });
  }

  let updatedMeta = false;
  const outputLines: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      // Exclude inherited cumulative usage records so the Usage dashboard does
      // not double-count parent turns on the forked session. Current-turn
      // context size comes from the copied native brain transcript log.
      if (parsed.type === 'usage') {
        continue;
      }
      if (!updatedMeta && parsed.type === 'meta') {
        updatedMeta = true;
        outputLines.push(JSON.stringify({
          ...parsed,
          sessionId: forkProviderSessionId,
          title: title?.trim() || parsed.title || null,
          createdAt: new Date().toISOString(),
        }));
        continue;
      }
    } catch {
      // Keep malformed line untouched.
    }
    outputLines.push(trimmed);
  }

  const body = outputLines.length > 0 ? `${outputLines.join('\n')}\n` : '';
  await fsp.writeFile(forkJsonlPath, body, { encoding: 'utf8' });
}

async function copyBrainTranscriptLog(sourceProviderSessionId: string, forkProviderSessionId: string): Promise<void> {
  const srcLog = antigravityBrainTranscriptPathFor(sourceProviderSessionId);
  if (!fsSync.existsSync(srcLog)) {
    return;
  }
  const dstLog = antigravityBrainTranscriptPathFor(forkProviderSessionId);
  await fsp.mkdir(path.dirname(dstLog), { recursive: true });
  await fsp.copyFile(srcLog, dstLog);
}

/**
 * Branches an Antigravity conversation by snapshotting agy's native SQLite
 * conversation database into a new conversation id and rewriting its
 * `trajectory_meta` (`cascade_id` and `trajectory_id`), alongside copying
 * CloudCLI's JSONL transcript and agy's per-step token log so history and
 * current-turn context usage appear immediately on the forked session.
 */
export class AntigravityForkProvider implements IProviderFork {
  async forkSession(input: {
    providerSessionId: string;
    jsonlPath: string;
    projectPath: string;
    upToAnchorId?: string;
    title?: string;
  }): Promise<{ providerSessionId: string; jsonlPath: string }> {
    if (input.upToAnchorId) {
      throw new AppError(
        'Antigravity currently supports forking a full session, not branching from an earlier message.',
        {
          code: 'FORK_ANCHOR_UNSUPPORTED',
          statusCode: 400,
        },
      );
    }

    if (isAntigravityConversationActive(input.providerSessionId)) {
      throw new AppError('Cannot fork an Antigravity session while a turn is still running.', {
        code: 'FORK_SOURCE_BUSY',
        statusCode: 409,
      });
    }

    const sourceDbPath = antigravityConversationDbPathFor(input.providerSessionId);
    if (!fsSync.existsSync(sourceDbPath)) {
      throw new AppError('Antigravity conversation database for this session was not found.', {
        code: 'FORK_SOURCE_NOT_READY',
        statusCode: 409,
      });
    }

    const forkProviderSessionId = randomUUID();
    const forkTrajectoryId = randomUUID();
    const forkDbPath = antigravityConversationDbPathFor(forkProviderSessionId);
    const forkJsonlPath = transcriptPathFor(forkProviderSessionId);

    await fsp.mkdir(path.dirname(forkDbPath), { recursive: true });

    let sourceDb: Database.Database | null = null;
    let forkDb: Database.Database | null = null;
    try {
      sourceDb = new Database(sourceDbPath, { readonly: true, fileMustExist: true });
      await sourceDb.backup(forkDbPath);
      sourceDb.close();
      sourceDb = null;

      forkDb = new Database(forkDbPath);
      const updated = forkDb
        .prepare('UPDATE trajectory_meta SET cascade_id = ?, trajectory_id = ?')
        .run(forkProviderSessionId, forkTrajectoryId);
      forkDb.close();
      forkDb = null;

      if (updated.changes < 1) {
        throw new AppError('Antigravity conversation database has no trajectory metadata to fork.', {
          code: 'FORK_FAILED',
          statusCode: 502,
        });
      }

      const sourceJsonlPath = input.jsonlPath && fsSync.existsSync(input.jsonlPath)
        ? input.jsonlPath
        : transcriptPathFor(input.providerSessionId);
      await copyCloudcliTranscript(sourceJsonlPath, forkJsonlPath, forkProviderSessionId, input.title);
      await copyBrainTranscriptLog(input.providerSessionId, forkProviderSessionId);

      return {
        providerSessionId: forkProviderSessionId,
        jsonlPath: forkJsonlPath,
      };
    } catch (error) {
      sourceDb?.close();
      forkDb?.close();
      await removeIfExists(forkDbPath);
      await removeIfExists(`${forkDbPath}-wal`);
      await removeIfExists(`${forkDbPath}-shm`);
      await removeIfExists(forkJsonlPath);
      throw error;
    }
  }
}
