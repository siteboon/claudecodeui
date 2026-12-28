import { useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { ChatMessage } from '@/shared/types';

type ChatActivityGroupProps = {
  steps: ChatMessage[];
  /** Called after the rows are mounted or removed, when the new height can be measured. */
  onToggled?: (isOpen: boolean) => void;
  renderSteps: () => ReactNode;
};

/** Used by the chat transcript to disclose a run of intermediate agent steps. */
export function ChatActivityGroup({ steps, onToggled, renderSteps }: ChatActivityGroupProps) {
  const { t } = useTranslation('chat');
  // Mount the actual rows only once the reader or a transcript jump opens the group.
  const [isOpen, setIsOpen] = useState(false);
  const reportedOpenRef = useRef(false);
  useLayoutEffect(() => {
    if (reportedOpenRef.current === isOpen) return;
    reportedOpenRef.current = isOpen;
    onToggled?.(isOpen);
  }, [isOpen, onToggled]);

  return (
    <details className="chat-message px-3 sm:px-0" onToggle={event => setIsOpen(event.currentTarget.open)}>
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded py-1 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
        <ChevronRight aria-hidden className={`h-3.5 w-3.5 transition-transform ${isOpen ? 'rotate-90' : ''}`} />
        {t('session.messages.activitySteps', { count: steps.length })}
      </summary>
      {isOpen ? (
        <div className="mt-2 space-y-3 border-s border-border ps-3 sm:space-y-4">
          {renderSteps()}
        </div>
      ) : (
        // Search and quote jumps can locate the exact folded row before any
        // markdown, diff, or lazy-row observer needs to be mounted.
        steps.map((step, index) => (
          <span key={index} hidden data-activity-anchor="" data-message-timestamp={step.timestamp} />
        ))
      )}
    </details>
  );
}
