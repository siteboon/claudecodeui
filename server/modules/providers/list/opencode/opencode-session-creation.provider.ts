import { normalizeProjectPath } from '@/shared/index.js';

// A watcher must wait for an SDK creation to record its exact native id; project
// proximity alone cannot distinguish that operation from an unrelated CLI chat.
const pendingCreations = new Map<string, Set<Promise<void>>>();

/** The OpenCode runtime brackets session.create and app-id registration with this barrier. */
export function beginOpenCodeSessionCreation(projectPath: string): () => void {
  const key = normalizeProjectPath(projectPath);
  let settle!: () => void;
  const pending = new Promise<void>((resolve) => { settle = resolve; });
  const projectCreations = pendingCreations.get(key) ?? new Set<Promise<void>>();
  projectCreations.add(pending);
  pendingCreations.set(key, projectCreations);
  return () => {
    projectCreations.delete(pending);
    if (!projectCreations.size && pendingCreations.get(key) === projectCreations) pendingCreations.delete(key);
    settle();
  };
}

/** The OpenCode synchronizer waits before indexing rows from a project with an active creation. */
export async function waitForOpenCodeSessionCreation(projectPath: string): Promise<void> {
  await Promise.all(pendingCreations.get(normalizeProjectPath(projectPath)) ?? []);
}
