import { Loader2, MessageSquarePlus } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { SessionTabView } from '@/shared/types';
import { LLMProviderLogo } from '@/shared/ui';

/**
 * Rendered by SessionTab and SessionTabList at the start of a session tab: a
 * spinner while the session is working, otherwise the logo of its provider.
 */
export default function SessionTabIcon({ tab }: { tab: SessionTabView }) {
  const { t } = useTranslation();

  return (
    <span className="flex h-4 w-4 shrink-0 items-center justify-center">
      {tab.isWorking ? (
        <Loader2
          role="img"
          aria-label={t('sessionTabs.working', { defaultValue: 'Working' })}
          className="h-3.5 w-3.5 animate-spin text-primary motion-reduce:animate-none"
        />
      ) : tab.isDraft ? (
        <MessageSquarePlus aria-hidden="true" className="h-3.5 w-3.5" />
      ) : (
        <LLMProviderLogo provider={tab.provider} className="h-3.5 w-3.5" />
      )}
    </span>
  );
}
