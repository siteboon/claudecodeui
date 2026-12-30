import { api } from '@/shared/api';

const listeners = new Set<() => void>();

/**
 * Tells the server that the user went to the repository to star it, so they
 * are not asked again on any device, and closes a prompt that is on screen.
 */
export function recordRepositoryOpened(): void {
  for (const listener of listeners) listener();
  // Losing this only means one more ask later, which is not worth an error.
  api.starPrompt.repositoryOpened().catch((error: unknown) => {
    console.error('Failed to record that the repository was opened:', error);
  });
}

/** Used by useStarPrompt to close its row. Returns the unsubscribe function. */
export function onRepositoryOpened(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
