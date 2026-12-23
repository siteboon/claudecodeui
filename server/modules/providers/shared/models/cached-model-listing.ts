/** How long a successful model listing is served before it is refreshed. */
export const MODEL_LISTING_CACHE_TTL_MS = 5 * 60_000;
/** Empty listings (CLI missing, signed out, failed, timed out) are retried sooner. */
export const MODEL_LISTING_EMPTY_CACHE_TTL_MS = 30_000;

/**
 * Caches what a provider's model-listing call (a CLI command or an SDK query)
 * returned, for the model picker.
 *
 * The first read waits for the listing, so a fresh start shows the account's
 * real models instead of the built-in catalog; later reads are served at once
 * and refresh in the background once stale. Concurrent reads share one call.
 * An empty or failed listing keeps the previous one (or `undefined` before the
 * first success) and is retried on the short schedule, so callers fall back to
 * their built-in catalog rather than to nothing.
 */
export class CachedModelListing<T> {
  private value: T[] | undefined;
  private expiresAt: number | null = null;
  private pending: Promise<void> | null = null;

  constructor(
    private readonly list: () => Promise<T[]>,
    private readonly now: () => number = Date.now,
    /** Called with every non-empty listing, e.g. to feed a provider's own model cache. */
    private readonly onListed?: (listed: T[]) => void,
  ) {}

  private refresh(): Promise<void> {
    this.pending ??= this.list()
      .catch(() => [] as T[])
      .then((listed) => {
        if (listed.length > 0) {
          this.value = listed;
          this.onListed?.(listed);
        }
        this.expiresAt = this.now() + (listed.length > 0 ? MODEL_LISTING_CACHE_TTL_MS : MODEL_LISTING_EMPTY_CACHE_TTL_MS);
      })
      .finally(() => { this.pending = null; });
    return this.pending;
  }

  /** The latest non-empty listing, or undefined when none has succeeded yet. */
  async read(): Promise<T[] | undefined> {
    if (this.expiresAt === null) await this.refresh();
    else if (this.now() >= this.expiresAt) void this.refresh();
    return this.value;
  }
}
