import { useCallback, useEffect, useState } from 'react';

import { api } from '@/shared/api';
import { AUTO_LEARN_PROPOSALS_CHANGED_EVENT } from '@/shared/constants';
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

/** Used by the Auto learn settings tab for its proposal cards: the proposals that wait for a decision, and the two decisions. */
export function useAutoLearnProposals() {
  // The proposals still waiting. Null until the first load answers, and the tab shows no list until then.
  const [proposals, setProposals] = useState<AutoLearnProposal[] | null>(null);
  // The id of the proposal a decision is being sent for, so its card cannot be decided twice.
  const [pendingId, setPendingId] = useState<string | null>(null);
  // Why the last load or decision failed, shown above the cards until the next attempt.
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let isCurrent = true;
    api.autoLearn.proposals()
      .then(readProposals)
      .then((loaded) => {
        if (isCurrent) {
          setProposals(loaded);
        }
      })
      .catch((loadError: unknown) => {
        if (isCurrent) {
          setError(loadError instanceof Error ? loadError.message : String(loadError));
        }
      });
    return () => {
      isCurrent = false;
    };
  }, []);

  const decide = useCallback(async (proposalId: string, send: (id: string) => Promise<Response>) => {
    setPendingId(proposalId);
    setError(null);
    try {
      setProposals(await readProposals(await send(proposalId)));
      // The sidebar counts the same proposals.
      window.dispatchEvent(new Event(AUTO_LEARN_PROPOSALS_CHANGED_EVENT));
    } catch (decisionError) {
      setError(decisionError instanceof Error ? decisionError.message : String(decisionError));
    } finally {
      setPendingId(null);
    }
  }, []);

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
