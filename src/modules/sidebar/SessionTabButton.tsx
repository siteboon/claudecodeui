import { PanelTop } from 'lucide-react';
import type { TFunction } from 'i18next';

import { useSessionTabs } from '@/shared/context/SessionTabsContext';
import { cn } from '@/shared/utils';

/** Rendered by SessionOptions and the mobile session row to open a session as a permanent tab, or let go of its tab again. */
export default function SessionTabButton({ sessionId, sessionName, projectId, t }: {
  sessionId: string;
  sessionName: string;
  /** The project that owns the session; without it no tab can be made, so nothing is shown. */
  projectId: string | null;
  t: TFunction;
}) {
  const sessionTabs = useSessionTabs();
  if (!sessionTabs || projectId === null) return null;

  const hasTab = sessionTabs.permanentSessionIds.has(sessionId);
  const label = hasTab ? t('tabs.release', 'Release tab') : t('tabs.open', 'Open as tab');
  return (
    <button
      type="button"
      className={cn(
        'flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        hasTab ? 'text-primary' : 'text-muted-foreground/50 hover:text-foreground',
      )}
      title={label}
      aria-label={`${label}: ${sessionName}`}
      aria-pressed={hasTab}
      onClick={(event) => {
        event.stopPropagation();
        event.preventDefault();
        sessionTabs.toggleSessionTab(sessionId, projectId, sessionName);
      }}
    >
      <PanelTop className={cn('h-3.5 w-3.5', hasTab && 'fill-primary/15')} />
    </button>
  );
}
