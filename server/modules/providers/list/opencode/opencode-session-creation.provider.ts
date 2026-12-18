import { normalizeProjectPath } from '@/shared/index.js';

// Unknown native rows are deferred until SDK creation records exact app mappings.
// They must never hold a provider scan (and its unrelated projects) open.
const pendingCreations = new Map<string, Set<symbol>>();
const deferredIndexes = new Map<string, Map<string, () => void>>();

/** The OpenCode runtime brackets session.create and app-id registration with this scope. */
export function beginOpenCodeSessionCreation(projectPath: string): () => void {
  const key = normalizeProjectPath(projectPath);
  const pending = Symbol();
  const projectCreations = pendingCreations.get(key) ?? new Set<symbol>();
  projectCreations.add(pending);
  pendingCreations.set(key, projectCreations);
  return () => {
    if (!projectCreations.delete(pending) || projectCreations.size) return;
    pendingCreations.delete(key);
    const callbacks = deferredIndexes.get(key);
    deferredIndexes.delete(key);
    if (callbacks) queueMicrotask(() => {
      for (const reconcile of callbacks.values()) {
        try { reconcile(); }
        catch { console.warn('[OpenCodeProvider] Deferred session indexing failed.'); }
      }
    });
  };
}

/** The OpenCode synchronizer defers only unknown ids, then re-reads them after creation settles. */
export function deferOpenCodeSessionIndexing(projectPath: string, nativeId: string, reconcile: () => void): boolean {
  const key = normalizeProjectPath(projectPath);
  if (!pendingCreations.get(key)?.size) return false;
  const callbacks = deferredIndexes.get(key) ?? new Map<string, () => void>();
  callbacks.set(nativeId, reconcile);
  deferredIndexes.set(key, callbacks);
  return true;
}
