import { appConfigDb } from '@/modules/database/index.js';
import type { LLMProvider } from '@/shared/types.js';

/** How long a successful listing is served before it is refreshed in the background. */
const DEFAULT_TTL_MS = 30 * 60_000;
/** How soon a failed listing is tried again. A failure keeps the last good listing. */
const DEFAULT_RETRY_MS = 2 * 60_000;
/**
 * How long the first read after a start waits for the CLI before the stored
 * listing, or else the built-in catalog, stands in. The CLI keeps running and
 * fills the cache when it ends.
 */
const DEFAULT_FIRST_READ_WAIT_MS = 5_000;

/** Where the last good listing is kept across restarts. Used by the Claude, Codex, OpenCode and Antigravity model adapters. */
export type CliModelListingStore<T> = {
  load(): T | null;
  save(listing: T): void;
};

/**
 * Used by the Claude, Codex, OpenCode and Antigravity providers to keep their
 * CLI's last good listing in `app_config`. Without it, a restart followed by a
 * slow or failed listing would serve the built-in catalog in place of the
 * CLI's, and the browser would take a saved model the built-in catalog lacks
 * for removed and reset it to the default.
 *
 * Stored rows that `isUsableRow` refuses are dropped. By default a row must have
 * a usable model id as its `value`.
 */
export const createCliModelListingStore = <Row>(
  provider: LLMProvider,
  isUsableRow: (row: unknown) => boolean = (row) => isListedModelId((row as { value?: unknown } | null)?.value),
): CliModelListingStore<Row[]> => {
  const key = `provider_models_cli_listing:${provider}`;
  return {
    load: () => {
      const stored: unknown = JSON.parse(appConfigDb.get(key) ?? 'null');
      return Array.isArray(stored) ? stored.filter((row): row is Row => isUsableRow(row)) : null;
    },
    save: (listing) => appConfigDb.set(key, JSON.stringify(listing)),
  };
};

type CliModelListingOptions<T> = {
  ttlMs?: number;
  retryMs?: number;
  firstReadWaitMs?: number;
  now?: () => number;
  store?: CliModelListingStore<T>;
};

/**
 * Used by the Claude, Codex, OpenCode and Antigravity model adapters to cache the
 * models their CLI reports for this install. That list is what the picker
 * shows, so it follows the account signed in and the CLI version without a
 * CloudCLI release.
 *
 * Listing starts a CLI process and takes seconds, while every picker load and
 * every chat turn reads the catalog. So reads wait only for the first listing
 * after a start, and only for so long: once it has failed or the wait has run
 * out, no later read waits. Reads are then served from the cache and refresh it
 * in the background once it is stale. Concurrent reads share one process.
 *
 * Until a listing succeeds, the one stored before the restart is served. `null`
 * means there is none: callers then serve their built-in catalog.
 */
export class CliModelListing<T> {
  private cached: { value: T; expiresAt: number } | null = null;
  private pending: Promise<T | null> | null = null;
  private retryAt = 0;
  private firstWaitOver = false;
  private stored: T | null | undefined;
  private readonly ttlMs: number;
  private readonly retryMs: number;
  private readonly firstReadWaitMs: number;
  private readonly now: () => number;
  private readonly store: CliModelListingStore<T> | undefined;

  constructor(private readonly list: () => Promise<T>, options: CliModelListingOptions<T> = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
    this.firstReadWaitMs = options.firstReadWaitMs ?? DEFAULT_FIRST_READ_WAIT_MS;
    this.now = options.now ?? Date.now;
    this.store = options.store;
  }

  /** The cached listing, refreshed in the background once stale. */
  async read(): Promise<T | null> {
    if (this.cached) {
      if (this.now() >= this.cached.expiresAt) {
        void this.refresh();
      }
      return this.cached.value;
    }

    if (this.now() < this.retryAt) {
      return this.readStored();
    }

    const listed = this.refresh();
    if (this.firstWaitOver) {
      return this.readStored();
    }

    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<T | null>((resolve) => {
      timer = setTimeout(() => {
        this.firstWaitOver = true;
        resolve(this.readStored());
      }, this.firstReadWaitMs);
    });
    try {
      return await Promise.race([listed, waited]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Lists again now, for an explicit refresh. Resolves to the listing in force afterwards. */
  refresh(): Promise<T | null> {
    this.pending ??= this.list()
      .then((value) => {
        this.cached = { value, expiresAt: this.now() + this.ttlMs };
        try {
          this.store?.save(value);
        } catch {
          // Only a restart would have needed it; the listing itself is good.
        }
        return value;
      })
      .catch(() => {
        // The last good listing stays; it is tried again on the short schedule.
        this.firstWaitOver = true;
        this.retryAt = this.now() + this.retryMs;
        if (this.cached) {
          this.cached.expiresAt = this.retryAt;
        }
        return this.cached?.value ?? this.readStored();
      })
      .finally(() => {
        this.pending = null;
      });
    return this.pending;
  }

  /** The listing stored before the last restart, read once. */
  private readStored(): T | null {
    if (this.stored === undefined) {
      try {
        this.stored = this.store?.load() ?? null;
      } catch {
        this.stored = null;
      }
    }
    return this.stored;
  }
}

/**
 * A model id as a CLI reports it: letters, digits and the separators model ids
 * use (`claude-opus-5-6`, `gpt-6.2-sol`, `opus[1m]`, `us.anthropic.x-v1:0`).
 * Anything else in a CLI's answer is ignored rather than offered in a picker.
 * Used by the Claude and Codex model adapters.
 */
const LISTED_MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9._:@/[\]-]{0,199}$/i;

export const isListedModelId = (value: unknown): value is string => (
  typeof value === 'string' && LISTED_MODEL_ID_PATTERN.test(value)
);
