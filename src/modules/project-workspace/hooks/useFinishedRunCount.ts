import { useState } from 'react';

import { useBusySessionIdSet } from '@/shared/context/SessionProtectionContext';

/**
 * A number that grows each time an agent stops working in any session. Used by
 * WorkspaceMain to tell the tool beside the chat that files may have changed:
 * a run is what writes them, and the tree and the git status in view would
 * otherwise show the project as it was before the run.
 */
export function useFinishedRunCount(): number {
  const busySessionIds = useBusySessionIdSet();
  // The busy sessions as of the last render, and how many times one of them has finished since
  // the workspace loaded. Compared during render, so no run that ends is missed between effects.
  const [seen, setSeen] = useState({ busySessionIds, finishedRuns: 0 });

  if (seen.busySessionIds !== busySessionIds) {
    const hasOneFinished = [...seen.busySessionIds].some((sessionId) => !busySessionIds.has(sessionId));
    setSeen({ busySessionIds, finishedRuns: seen.finishedRuns + (hasOneFinished ? 1 : 0) });
  }

  return seen.finishedRuns;
}
