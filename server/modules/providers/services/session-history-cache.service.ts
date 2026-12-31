import type { BigIntStats } from 'node:fs';
import fsp from 'node:fs/promises';

import type { FetchHistoryResult, HistoryCacheDependencies } from '@/shared/index.js';

/**
 * Full-transcript cache for session history reads.
 *
 * Every provider history reader materializes the complete normalized
 * transcript and then slices out the requested page, so serving a 20-row page
 * of a large session re-read and re-parsed the whole transcript file on every
 * request — opening a session, each older page while scrolling up, and every
 * post-turn refresh. For a multi-megabyte JSONL that is most of a second of
 * CPU per request.
 *
 * Entries are keyed by app session id and validated against the transcript
 * file's identity and version, so
 * only the first read after the file changes pays the parse. Anything that
 * rewrites history (a new turn, an edit, a rewind, a fork) touches the file
 * and invalidates naturally.
 *
 * One thing the file cannot tell: whether the CLI process behind the session
 * is still running. Claude's history reader answers a background agent's
 * status from that, so a session's entry is also dropped explicitly when its
 * process starts or ends (`invalidate`) — otherwise a page read while the
 * process was up would keep reporting `running` after it had gone, until the
 * next row happened to land in the file. A Codex subagent can start another
 * turn or update its history without a parent file write. The Codex reader
 * records the secondary files and directories used to build its result. A
 * cache hit checks their metadata without reading the history again.
 *
 * Only history readers that read `jsonl_path` itself may use this cache —
 * callers pass `transcriptPath: null` for providers whose messages live
 * elsewhere (Cursor's store.db, OpenCode's shared SQLite, a failed Antigravity
 * turn's conversation database), which bypasses caching entirely.
 */

type DependencyVersion = {
  version: string | null;
  emptyIsMissing: boolean;
};

type CacheEntry = {
  transcriptPath: string;
  version: string;
  dependencies: ReadonlyMap<string, DependencyVersion>;
  /** Parent transcript bytes plus the retained Codex child activity and outcomes. */
  size: number;
  full: FetchHistoryResult;
};

type GetFullHistoryArgs = {
  sessionId: string;
  /** Path of the file the provider's history reader actually parses, or null to bypass. */
  transcriptPath: string | null | undefined;
  /** Loads the complete transcript (`limit: null, offset: 0`) from the provider. */
  loadFull: (dependencies: HistoryCacheDependencies) => Promise<FetchHistoryResult>;
};

/**
 * A transcript entry's heap cost is roughly the file it was parsed from, so
 * the budget is expressed in file bytes. The newest entry is always retained
 * even when it alone exceeds the budget — evicting it would just re-parse the
 * same file on the next request. A Codex entry whose child history puts
 * it over budget is returned to the requester without retaining it.
 */
const MAX_CACHED_TRANSCRIPT_FILE_BYTES = 256 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 8;
const DEPENDENCY_CHECK_BATCH_SIZE = 8;

function fileVersion(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

async function dependencyVersion(filePath: string, emptyIsMissing: boolean): Promise<string | null> {
  try {
    const stat = await fsp.stat(filePath, { bigint: true });
    return emptyIsMissing && stat.size === 0n ? null : fileVersion(stat);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

async function dependenciesUnchanged(versions: CacheEntry['dependencies'], batchSize: number): Promise<boolean> {
  try {
    const batch: Promise<boolean>[] = [];
    for (const [filePath, { version, emptyIsMissing }] of versions) {
      batch.push(dependencyVersion(filePath, emptyIsMissing).then((actual) => actual === version));
      if (batch.length === batchSize) {
        if (!(await Promise.all(batch)).every(Boolean)) return false;
        batch.length = 0;
      }
    }
    return (await Promise.all(batch)).every(Boolean);
  } catch {
    return false;
  }
}

/** Used by the sessions service and provider tests to reuse full transcript reads. */
export function createSessionHistoryCache(
  maxTotalFileBytes = MAX_CACHED_TRANSCRIPT_FILE_BYTES,
  maxEntries = MAX_CACHE_ENTRIES,
) {
  const entries = new Map<string, CacheEntry>();
  const pendingLoads = new Map<string, Pick<CacheEntry, 'transcriptPath' | 'version' | 'dependencies'> & {
    full: Promise<FetchHistoryResult>;
    isCacheable: () => boolean;
  }>();

  function evictOverBudget(): void {
    let totalBytes = 0;
    for (const entry of entries.values()) {
      totalBytes += entry.size;
    }
    for (const key of entries.keys()) {
      if (entries.size <= 1 || (totalBytes <= maxTotalFileBytes && entries.size <= maxEntries)) {
        break;
      }
      totalBytes -= entries.get(key)!.size;
      entries.delete(key);
    }
  }

  /**
   * Keep the entry out of the loader's async frame so an outdated history
   * can be collected before its replacement is read, even on a child-only
   * change. A concurrent replacement must validate its own dependencies.
   */
  async function takeCurrentHistory(
    sessionId: string,
    transcriptPath: string,
    version: string,
  ): Promise<FetchHistoryResult | 'retry' | null> {
    const cached = entries.get(sessionId);
    if (!cached) return null;
    if (cached.transcriptPath !== transcriptPath || cached.version !== version) {
      entries.delete(sessionId);
      return null;
    }

    if (cached.dependencies.size) {
      const unchanged = await dependenciesUnchanged(cached.dependencies, DEPENDENCY_CHECK_BATCH_SIZE);
      // Even a dependency miss can race a parent write or another reader.
      if (await dependencyVersion(transcriptPath, false).catch(() => null) !== version) return 'retry';
      if (entries.get(sessionId) !== cached) return 'retry';
      if (!unchanged) {
        entries.delete(sessionId);
        return null;
      }
    }

    entries.delete(sessionId);
    entries.set(sessionId, cached);
    return cached.full;
  }

  return {
    /**
     * Returns the session's full transcript through the cache, or null when
     * the session is not cacheable (no transcript path, or the file cannot be
     * stat'ed) — the caller then falls back to a plain provider read.
     */
    async getFullHistory({ sessionId, transcriptPath, loadFull }: GetFullHistoryArgs): Promise<FetchHistoryResult | null> {
      if (!transcriptPath) {
        return null;
      }

      let stat: BigIntStats;
      let version: string;
      selectVersion: for (;;) {
        try {
          stat = await fsp.stat(transcriptPath, { bigint: true });
        } catch {
          entries.delete(sessionId);
          return null;
        }
        if (!stat.isFile()) {
          entries.delete(sessionId);
          return null;
        }

        version = fileVersion(stat);
        const current = await takeCurrentHistory(sessionId, transcriptPath, version);
        if (current === 'retry') continue;
        if (current) return current;

        // One parse per transcript version. If the source changes during the
        // parse, the next request sees a different parent or dependency version.
        let pending = pendingLoads.get(sessionId);
        while (pending?.transcriptPath === transcriptPath && pending.version === version) {
          // A dependency observed before this request may have changed while
          // the older parse was waiting for the rest of its inputs. Check the
          // growing dependency map one at a time so later entries remain visible.
          const unchanged = pending.isCacheable() && await dependenciesUnchanged(pending.dependencies, 1);
          if (await dependencyVersion(transcriptPath, false).catch(() => null) !== version) {
            continue selectVersion;
          }
          const latest = pendingLoads.get(sessionId);
          const completed = entries.get(sessionId)?.dependencies === pending.dependencies;
          // A provider can enter fallback while the dependency stats are in flight.
          if (unchanged && pending.isCacheable() && (latest === pending || (!latest && completed))) {
            return pending.full;
          }
          if (latest === pending) break;
          pending = latest;
        }
        break;
      }

      const versions = new Map<string, DependencyVersion>();
      let cacheable = true;
      let observedInputs = false;
      const dependencies: HistoryCacheDependencies = {
        async watch(filePath, { emptyIsMissing = false } = {}) {
          observedInputs = true;
          if (filePath === transcriptPath) return true;
          const previous = versions.get(filePath);
          if (previous) return previous.version !== null;
          try {
            const version = await dependencyVersion(filePath, emptyIsMissing);
            versions.set(filePath, { version, emptyIsMissing });
            return version !== null;
          } catch {
            cacheable = false;
            return false;
          }
        },
        skip() {
          cacheable = false;
        },
      };

      const load = Promise.resolve().then(() => loadFull(dependencies)).then((full) => {
        if (pendingLoads.get(sessionId)?.full === load) {
          entries.delete(sessionId);
          // A caller that does not wire Codex dependency tracking must
          // continue to reload child-dependent results between requests.
          if (cacheable && (observedInputs
            || !full.messages.some((message) => message.provider === 'codex' && message.subagent))) {
            let childBytes = 0;
            for (const message of full.messages) {
              if (message.provider !== 'codex') continue;
              if (message.subagentTools?.length) {
                childBytes += Buffer.byteLength(JSON.stringify(message.subagentTools));
              }
              if (message.subagent && message.toolName === 'Task' && message.toolResult?.content) {
                childBytes += Buffer.byteLength(message.toolResult.content);
              }
            }
            const size = Number(stat.size) + childBytes;
            if (childBytes === 0 || size <= maxTotalFileBytes) {
              entries.set(sessionId, { transcriptPath, version, size, dependencies: versions, full });
              evictOverBudget();
            }
          }
        }
        return full;
      });
      pendingLoads.set(sessionId, {
        transcriptPath, version, dependencies: versions, full: load, isCacheable: () => cacheable,
      });
      try {
        return await load;
      } finally {
        if (pendingLoads.get(sessionId)?.full === load) pendingLoads.delete(sessionId);
      }
    },

    /** Forgets a session's entry so the next read re-parses its transcript. */
    invalidate(sessionId: string): void {
      entries.delete(sessionId);
      pendingLoads.delete(sessionId);
    },
  };
}

/** Shared by session reads and Claude runtime invalidation on process changes. */
export const sessionHistoryCache = createSessionHistoryCache();
