import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { sessionsDb } from '@/modules/database/index.js';

/**
 * One file of a completed patch, as Codex writes it into the session rollout:
 * an update carries its unified diff, a new or deleted file its whole text.
 */
export type CodexRolloutFileDiff = { type: string; unified_diff?: string; content?: string };

type RolloutFileChange = { key: string; changes: Record<string, CodexRolloutFileDiff> };

type CodexFileChangeDiffReaderOptions = {
  /** The thread being resumed, or null when the run opens a new one. */
  threadId: string | null;
  codexHome?: string;
  /** Changes written before this moment belong to earlier runs. */
  startedAt?: number;
  delays?: number[];
  /** The indexed rollout path of a thread, replaceable in tests. */
  findIndexedRollout?: (threadId: string) => string | null | undefined;
};

const RETRY_DELAYS_MS = [0, 150, 400];

const readIndexedRollout = (threadId: string): string | null | undefined => {
  try {
    return sessionsDb.getSessionByProviderSessionId(threadId)?.jsonl_path;
  } catch {
    // No database (tests, a broken install): the folder scan still works.
    return null;
  }
};

/** The rollout file of a Codex thread: the indexed path, or a scan of the last days' folders. */
async function findRollout(
  threadId: string,
  codexHome: string,
  now: Date,
  findIndexedRollout: (threadId: string) => string | null | undefined,
): Promise<string | null> {
  const indexed = findIndexedRollout(threadId);
  if (indexed) return indexed;
  for (let back = 0; back < 3; back += 1) {
    const day = new Date(now.getTime() - back * 86_400_000);
    const folder = path.join(
      codexHome,
      'sessions',
      String(day.getFullYear()),
      String(day.getMonth() + 1).padStart(2, '0'),
      String(day.getDate()).padStart(2, '0'),
    );
    try {
      const match = (await fsp.readdir(folder)).find((name) => name.endsWith(`-${threadId}.jsonl`));
      if (match) return path.join(folder, match);
    } catch {
      // No sessions that day.
    }
  }
  return null;
}

const pathsKey = (paths: string[]): string => [...paths].sort().join('\n');

/** The applied FileChange a rollout row records, or null for any other row. */
function parseFileChange(line: string, startedAt: number): RolloutFileChange | null {
  if (!line.includes('"FileChange"')) return null;
  try {
    const row = JSON.parse(line) as {
      timestamp?: string;
      payload?: { type?: string; item?: { type?: string; status?: string; changes?: unknown } };
    };
    const item = row.payload?.item;
    if (row.payload?.type !== 'item_completed' || item?.type !== 'FileChange') return null;
    // A declined or failed patch has a row too, but no completed live event.
    if (item.status !== undefined && item.status !== 'completed') return null;
    if (Date.parse(row.timestamp ?? '') < startedAt) return null;
    if (!item.changes || typeof item.changes !== 'object') return null;
    return { key: pathsKey(Object.keys(item.changes)), changes: item.changes as Record<string, CodexRolloutFileDiff> };
  } catch {
    return null;
  }
}

/**
 * Used by the Codex runtime, one reader per run: the SDK's live `file_change`
 * item names the files but carries no diff, so the card could show neither the
 * lines nor the +/- counts until the history reloaded. Codex writes the same
 * change with its diffs into the session rollout; the reader reads them back.
 *
 * The live item and the rollout row share no id, so they are paired by order:
 * the n-th completed change of one set of files in this run is the n-th such
 * row written since the run started. A file edited twice therefore waits for
 * its second row instead of showing the first edit's diff again.
 *
 * Create it before the turn starts (it notes where the rollout ends). The
 * returned function answers null when the row does not appear in time; the
 * card then stays without lines until the history reloads.
 */
export async function createCodexFileChangeDiffReader(
  options: CodexFileChangeDiffReaderOptions,
): Promise<(threadId: string, paths: string[]) => Promise<Record<string, CodexRolloutFileDiff> | null>> {
  const codexHome = options.codexHome ?? process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
  const findIndexedRollout = options.findIndexedRollout ?? readIndexedRollout;
  const startedAt = options.startedAt ?? Date.now();
  const locate = (threadId: string) => findRollout(threadId, codexHome, new Date(), findIndexedRollout);

  const seen: RolloutFileChange[] = [];
  const asked = new Map<string, number>();
  let rollout: string | null = null;
  let offset = 0;

  if (options.threadId) {
    try {
      rollout = await locate(options.threadId);
      if (rollout) offset = (await fsp.stat(rollout)).size;
    } catch {
      // Not readable yet: `startedAt` still keeps earlier runs' rows out.
      rollout = null;
    }
  }

  /** Takes in the complete rows written since the last call. */
  const readNewRows = async (threadId: string): Promise<void> => {
    rollout ??= await locate(threadId);
    if (!rollout) return;
    const handle = await fsp.open(rollout, 'r');
    try {
      const { size } = await handle.stat();
      if (size <= offset) return;
      const buffer = Buffer.alloc(size - offset);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      // The last row may still be half written; it is read again next time.
      const end = buffer.subarray(0, bytesRead).lastIndexOf(0x0a) + 1;
      offset += end;
      for (const line of buffer.toString('utf8', 0, end).split('\n')) {
        const change = parseFileChange(line, startedAt);
        if (change) seen.push(change);
      }
    } finally {
      await handle.close();
    }
  };

  return async (threadId, paths) => {
    if (!threadId || paths.length === 0) return null;
    const key = pathsKey(paths);
    const index = asked.get(key) ?? 0;
    asked.set(key, index + 1);
    for (const delay of options.delays ?? RETRY_DELAYS_MS) {
      if (delay > 0) await new Promise((resolve) => { setTimeout(resolve, delay); });
      try {
        await readNewRows(threadId);
      } catch {
        // Try again: Codex may still be creating the file.
      }
      const match = seen.filter((change) => change.key === key)[index];
      if (match) return match.changes;
    }
    return null;
  };
}
