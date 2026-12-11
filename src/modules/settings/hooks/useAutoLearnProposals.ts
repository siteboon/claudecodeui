import { useCallback, useEffect, useRef, useState } from 'react';

import { api } from '@/shared/api';
import { AUTO_LEARN_PROPOSALS_CHANGED_EVENT, AUTO_LEARN_PROPOSALS_CHECK_INTERVAL_MS } from '@/shared/constants';
import type { AutoLearnProposal } from '@/shared/types';

type ProposalsResponse = { proposals?: AutoLearnProposal[]; error?: { message?: string } };

/** Reads the waiting proposals out of a response, or throws the server's own message. */
async function readProposals(response: Response): Promise<AutoLearnProposal[]> {
  const body = await response.json() as ProposalsResponse;
  if (!response.ok || !Array.isArray(body.proposals)) {
    throw new Error(body.error?.message || `Request failed (${response.status})`);
  }
  return body.proposals;
}

/**
 * Used by the Auto learn settings tab for its proposal cards: the proposals that wait for a
 * decision, and the two decisions. The list is read when the tab opens, when the window gets the
 * focus back, and every two minutes: the worker stores proposals while the tab stays open.
 */
export function useAutoLearnProposals() {
  // The proposals still waiting. Null until the first load answers, and the tab shows no list until then.
  const [proposals, setProposals] = useState<AutoLearnProposal[] | null>(null);
  // The id of the proposal a decision is being sent for. The tab disables every card's buttons for that time.
  const [pendingId, setPendingId] = useState<string | null>(null);
  // Why the first load or the last decision failed, shown above the cards until the next attempt.
  const [error, setError] = useState<string | null>(null);
  // The number of the newest request that may set the list. An answer to an older one is dropped:
  // a slow refresh from before a decision must not bring back the card the decision removed.
  const latestRequest = useRef(0);
  // True while a decision is on its way. Its answer holds the list, and no refresh starts over it.
  const isDeciding = useRef(false);

  /** Reads the list again. Only the first load reports a failure: a later one keeps the cards on screen. */
  const refresh = useCallback((reportFailure: boolean): Promise<void> => {
    if (isDeciding.current) {
      return Promise.resolve();
    }
    latestRequest.current += 1;
    const request = latestRequest.current;
    return api.autoLearn.proposals()
      .then(readProposals)
      .then((loaded) => {
        if (request === latestRequest.current) {
          setProposals(loaded);
        }
      })
      .catch((loadError: unknown) => {
        if (reportFailure && request === latestRequest.current) {
          setError(loadError instanceof Error ? loadError.message : String(loadError));
        }
      });
  }, []);

  useEffect(() => {
    void refresh(true);
    const refreshQuietly = () => void refresh(false);
    const timer = window.setInterval(refreshQuietly, AUTO_LEARN_PROPOSALS_CHECK_INTERVAL_MS);
    window.addEventListener('focus', refreshQuietly);
    return () => {
      // An answer that arrives after the tab closed is dropped.
      latestRequest.current += 1;
      window.clearInterval(timer);
      window.removeEventListener('focus', refreshQuietly);
    };
  }, [refresh]);

  const decide = useCallback(async (proposalId: string, send: (id: string) => Promise<Response>) => {
    isDeciding.current = true;
    latestRequest.current += 1;
    const request = latestRequest.current;
    setPendingId(proposalId);
    setError(null);
    let hasFailed = false;
    try {
      const waiting = await readProposals(await send(proposalId));
      if (request === latestRequest.current) {
        setProposals(waiting);
      }
      // The sidebar counts the same proposals.
      window.dispatchEvent(new Event(AUTO_LEARN_PROPOSALS_CHANGED_EVENT));
    } catch (decisionError) {
      hasFailed = true;
      setError(decisionError instanceof Error ? decisionError.message : String(decisionError));
    } finally {
      isDeciding.current = false;
      setPendingId(null);
    }
    // A refused decision may mean the card is out of date: its file changed, or another page decided it.
    if (hasFailed) {
      await refresh(false);
    }
  }, [refresh]);

  return {
    proposals,
    pendingId,
    error,
    // An approval names the file and the imports its card shows. The server refuses it when they have changed since.
    approve: ({ id, targetPath, targetImports }: AutoLearnProposal) => (
      decide(id, (proposalId) => api.autoLearn.approveProposal(proposalId, { targetPath, targetImports }))
    ),
    dismiss: (proposalId: string) => decide(proposalId, api.autoLearn.dismissProposal),
  };
}
