import { useCallback, useEffect, useState } from 'react';

import { onRepositoryOpened } from '@/modules/star-prompt/utils/repositoryOpened';
import { api } from '@/shared/api';
import type { ServerEvent } from '@/shared/types';

/**
 * What the row shows. `account` is the GitHub login a click stars as; without
 * one the row links to the repository, which is also what `failed` falls back to.
 */
type StarPromptView =
  | { status: 'ask'; account: string | null }
  | { status: 'starring' }
  | { status: 'starred' }
  | { status: 'failed' };

/** Long enough to read the thanks before the row closes by itself. */
const THANKS_DURATION_MS = 4000;

/**
 * Asks the server for the star prompt whenever a reply in the viewed session
 * finishes well, and runs the user's answer to it.
 *
 * The server decides whether the prompt is due and counts it as asked when it
 * hands it out, so closing the row needs no request of its own. Once shown it
 * stays until it is answered, also when the user moves to another session.
 */
export function useStarPrompt(
  sessionId: string | null,
  subscribe: (listener: (event: ServerEvent) => void) => () => void,
) {
  // What the row shows now, or null while there is nothing to ask. Only this
  // browser knows it: the server does not track an open prompt.
  const [view, setView] = useState<StarPromptView | null>(null);
  const isOpen = view !== null;

  useEffect(() => {
    if (isOpen) return;

    return subscribe((event) => {
      const isGoodReply = event.kind === 'complete' && event.success !== false && !event.aborted;
      if (!isGoodReply || !sessionId || event.sessionId !== sessionId) return;

      void (async () => {
        try {
          const response = await api.starPrompt.claim();
          if (!response.ok) return;
          const { data } = await response.json();
          if (data?.prompt) setView({ status: 'ask', account: data.prompt.account ?? null });
        } catch (error) {
          console.error('Failed to check the star prompt:', error);
        }
      })();
    });
  }, [isOpen, sessionId, subscribe]);

  const close = useCallback(() => setView(null), []);

  useEffect(() => onRepositoryOpened(close), [close]);

  useEffect(() => {
    if (view?.status !== 'starred') return;
    const timer = setTimeout(close, THANKS_DURATION_MS);
    return () => clearTimeout(timer);
  }, [close, view?.status]);

  const star = useCallback(async () => {
    setView({ status: 'starring' });
    let starred = false;
    try {
      const response = await api.starPrompt.star();
      starred = response.ok && (await response.json()).data?.starred === true;
    } catch (error) {
      console.error('Failed to star the repository:', error);
    }
    setView({ status: starred ? 'starred' : 'failed' });
  }, []);

  return { view, star, close };
}
