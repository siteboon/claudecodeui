import { Worker } from 'node:worker_threads';

/**
 * Time the worker may spend on one listing, start-up included. Ordinary
 * repositories need a few milliseconds.
 */
const MATCHING_BUDGET_MS = 3_000;

const WORKER_HEAP_LIMIT_MB = 128;

/** The same module is a `.ts` file under tsx and a `.js` file in the build. */
const WORKER_URL = new URL(
  import.meta.url.endsWith('.ts') ? './gitignore-matcher.worker.ts' : './gitignore-matcher.worker.js',
  import.meta.url,
);

type GitignoreMatcher = {
  /** Answers in input order, or `null` once the patterns can no longer be evaluated. */
  ignores(relativePaths: string[]): Promise<boolean[] | null>;
  close(): void;
};

type PendingRequest = (ignored: boolean[] | null) => void;

/**
 * Evaluates one repository's ignore patterns outside the main thread.
 *
 * Used by the File Tree service for a single project listing. The repository
 * chooses both the patterns and the file names, and their cost has no useful
 * upper bound, so the whole listing shares one time budget. When it is spent, or
 * the worker fails, the thread is terminated and every answer is `null`; the
 * caller then lists with its own exclusions. The clock runs only while an answer
 * is outstanding, so a slow disk does not use up the budget.
 */
export function createGitignoreMatcher(
  content: string,
  onUnavailable: (reason: string) => void,
): GitignoreMatcher {
  const pendingRequests = new Map<number, PendingRequest>();
  let worker: Worker | null = null;
  let closed = false;
  let nextRequestId = 0;
  let remainingBudgetMs = MATCHING_BUDGET_MS;
  let clock: { startedAt: number; timer: NodeJS.Timeout } | null = null;

  function stopClock(): void {
    if (clock) {
      clearTimeout(clock.timer);
      remainingBudgetMs -= performance.now() - clock.startedAt;
      clock = null;
    }
  }

  function close(): void {
    closed = true;
    stopClock();
    void worker?.terminate();
    worker = null;
    for (const settle of pendingRequests.values()) {
      settle(null);
    }
    pendingRequests.clear();
  }

  function fail(reason: string): void {
    if (!closed) {
      close();
      onUnavailable(reason);
    }
  }

  try {
    worker = new Worker(WORKER_URL, {
      workerData: { content },
      resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_LIMIT_MB },
    });
    worker.on('message', (response: { id: number; ignored: boolean[] }) => {
      const settle = pendingRequests.get(response.id);
      pendingRequests.delete(response.id);
      if (pendingRequests.size === 0) {
        stopClock();
      }
      settle?.(response.ignored);
    });
    worker.on('error', (error) => fail(error instanceof Error ? error.message : String(error)));
    worker.on('exit', () => fail('the matcher stopped'));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }

  return {
    ignores(relativePaths) {
      if (closed || !worker) {
        return Promise.resolve(null);
      }

      const id = nextRequestId;
      nextRequestId += 1;
      const answer = new Promise<boolean[] | null>((resolve) => {
        pendingRequests.set(id, resolve);
      });
      if (!clock) {
        clock = {
          startedAt: performance.now(),
          timer: setTimeout(() => fail('the patterns took too long'), Math.max(0, remainingBudgetMs)),
        };
      }
      worker.postMessage({ id, relativePaths });
      return answer;
    },
    close,
  };
}
