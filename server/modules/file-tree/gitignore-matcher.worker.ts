import { parentPort, workerData } from 'node:worker_threads';

import ignore from 'ignore';

/**
 * Worker thread started by `gitignore-matcher.ts`. Patterns become backtracking
 * regular expressions, so they are evaluated here, where a pattern that does not
 * finish can be terminated together with its thread.
 */
const gitignore = ignore().add((workerData as { content: string }).content);

function isIgnored(relativePath: string): boolean {
  try {
    return gitignore.ignores(relativePath);
  } catch {
    // A name the matcher refuses as a path is not covered by any rule.
    return false;
  }
}

parentPort?.on('message', (request: { id: number; relativePaths: string[] }) => {
  parentPort?.postMessage({ id: request.id, ignored: request.relativePaths.map(isIgnored) });
});
