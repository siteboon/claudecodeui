import { useEffect, useState } from 'react';

import { api } from '@/shared/api';
import { AUTO_LEARN_PROPOSALS_CHANGED_EVENT, AUTO_LEARN_PROPOSALS_CHECK_INTERVAL_MS } from '@/shared/constants';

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
    // The number of the newest check. An answer to an older one is dropped: a slow answer
    // from before a decision must not put back the count the decision changed.
    let latestCheck = 0;
    const check = () => {
      latestCheck += 1;
      const thisCheck = latestCheck;
      api.autoLearn.proposalCount()
        .then((response) => (response.ok ? response.json() : { count: 0 }) as Promise<{ count?: unknown }>)
        .then((body) => {
          if (isCurrent && thisCheck === latestCheck) {
            setCount(typeof body.count === 'number' ? body.count : 0);
          }
        })
        .catch(() => {
          // An offline page keeps the last count.
        });
    };

    check();
    const timer = window.setInterval(check, AUTO_LEARN_PROPOSALS_CHECK_INTERVAL_MS);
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
