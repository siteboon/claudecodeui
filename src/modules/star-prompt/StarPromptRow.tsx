import { useLayoutEffect, useRef } from 'react';
import { Check, ExternalLink, Star, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useStarPrompt } from '@/modules/star-prompt/hooks/useStarPrompt';
import { recordRepositoryOpened } from '@/modules/star-prompt/utils/repositoryOpened';
import { GITHUB_REPO_URL } from '@/shared/constants';
import type { ServerEvent } from '@/shared/types';
import { Button, buttonVariants } from '@/shared/ui';

type StarPromptRowProps = {
  /** The session on screen; a reply that finishes in another one does not bring up the prompt. */
  sessionId: string | null;
  /** While an agent works or waits for an answer, the space above the message box belongs to that. */
  isBusy: boolean;
  /** The websocket context's subscribe, which reports finished replies. */
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  /** Called once the row takes up space, which hides the end of the transcript unless it is scrolled along. */
  onShown: () => void;
};

/**
 * Rendered by the chat module above the message box to ask for a GitHub star
 * after a finished reply. It pushes the transcript up instead of covering it.
 */
export function StarPromptRow({ sessionId, isBusy, subscribe, onShown }: StarPromptRowProps) {
  const { t } = useTranslation('chat');
  const { view, star, close } = useStarPrompt(sessionId, subscribe);
  const isShown = view !== null && !isBusy;

  // The callback changes as the user scrolls; only the row appearing may call it.
  const onShownRef = useRef(onShown);
  useLayoutEffect(() => {
    onShownRef.current = onShown;
  });
  useLayoutEffect(() => {
    if (isShown) onShownRef.current();
  }, [isShown]);

  if (!isShown) return null;

  const account = view.status === 'ask' ? view.account : null;
  const linksToGitHub = view.status === 'failed' || (view.status === 'ask' && !account);

  return (
    <div className="chat-content-width mx-auto mb-2 flex items-center gap-2 rounded-xl border border-border bg-card px-2 py-2 text-card-foreground shadow-sm">
      <p role="status" className="flex min-h-9 min-w-0 flex-1 items-center gap-2 px-2 text-sm">
        {view.status === 'starred' && <Check className="h-4 w-4 shrink-0 text-primary" aria-hidden />}
        {view.status === 'starred' && t('starPrompt.thanks')}
        {view.status === 'failed' && t('starPrompt.failed')}
        {(view.status === 'ask' || view.status === 'starring') && (
          <span>
            <span className="font-medium">{t('starPrompt.question')}</span>
            {' '}
            {t('starPrompt.message')}
          </span>
        )}
      </p>

      {account && (
        <Button type="button" variant="outline" size="sm" className="min-w-0 max-w-[60%]" onClick={() => void star()}>
          <Star aria-hidden />
          <span className="truncate">{t('starPrompt.starAs', { account })}</span>
        </Button>
      )}
      {view.status === 'starring' && (
        <Button type="button" variant="outline" size="sm" disabled>
          <Star aria-hidden />
          {t('starPrompt.starring')}
        </Button>
      )}
      {linksToGitHub && (
        <a
          href={GITHUB_REPO_URL}
          target="_blank"
          rel="noopener noreferrer"
          onClick={recordRepositoryOpened}
          className={buttonVariants({ variant: 'outline', size: 'sm' })}
        >
          <ExternalLink aria-hidden />
          {t('starPrompt.openGitHub')}
        </a>
      )}

      {view.status !== 'starring' && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="shrink-0 px-2 text-muted-foreground"
          onClick={close}
          aria-label={t('starPrompt.close')}
        >
          <X aria-hidden />
        </Button>
      )}
    </div>
  );
}
