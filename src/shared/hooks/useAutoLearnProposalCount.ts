import { useEffect, useState } from 'react';

import { api } from '@/shared/api';
import { AUTO_LEARN_PROPOSALS_CHANGED_EVENT } from '@/shared/constants';

// Proposals arrive minutes after a session went quiet, with nothing pushed to the page.
const CHECK_INTERVAL_MS = 2 * 60_000;

/**
 * Used by the sidebar module for its "proposals to review" cue and by the settings module for the
 * count on its Auto learn entry: how many Auto learn proposals wait for a decision. It is read when
 * the app loads, when the window gets the focus back, every two minutes, and at once after a
 * proposal was approved or dismissed on this page. A server that cannot answer counts as none.
 */
export function useAutoLearnProposalCount(): number {
  // The number of waiting proposals as the server last reported it; it decides whether the cue shows.
  const [count, setCount] = useState(0);

  useEffect(() => {
    let isCurrent = true;
    const check = () => {
      api.autoLearn.proposalCount()
        .then((response) => (response.ok ? response.json() : { count: 0 }) as Promise<{ count?: unknown }>)
        .then((body) => {
          if (isCurrent) {
            setCount(typeof body.count === 'number' ? body.count : 0);
          }
        })
        .catch(() => {
          // An offline page keeps the last count.
        });
    };

    check();
    const timer = window.setInterval(check, CHECK_INTERVAL_MS);
    window.addEventListener('focus', check);
    window.addEventListener(AUTO_LEARN_PROPOSALS_CHANGED_EVENT, check);
    return () => {
      isCurrent = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', check);
      window.removeEventListener(AUTO_LEARN_PROPOSALS_CHANGED_EVENT, check);
    };
  }, []);

  return count;
}
