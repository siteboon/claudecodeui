import { useTranslation } from 'react-i18next';
import { AlertTriangle, CirclePause, Clock, X } from 'lucide-react';

import type { ScheduledMessage } from '@/shared/types';

type ScheduledMessageListProps = {
  scheduledMessages: ScheduledMessage[];
  onCancel: (id: string) => void;
};

/**
 * Rendered by ChatComposer above the input, so a message waiting to be sent is
 * visible in the session it will be sent to — and can be called off.
 *
 * Failed ones are shown too: a message that did not go is exactly the thing a
 * user needs to know about, and the server records why. Dismissing one goes
 * through the same cancel endpoint, so it stays gone across reloads.
 */
export function ScheduledMessageList({ scheduledMessages, onCancel }: ScheduledMessageListProps) {
  const { t } = useTranslation('chat');
  const visible = scheduledMessages.filter(
    (message) => message.status === 'pending' || message.status === 'failed',
  );

  if (visible.length === 0) {
    return null;
  }

  return (
    <div className="mx-auto mb-2 flex chat-content-width flex-col gap-1.5">
      {visible.map((message) => {
        const isFailed = message.status === 'failed';
        // Work the server paused before the five-hour limit: what matters is
        // when it goes on, not the text it will be continued with.
        const isLimitPause = !isFailed && Boolean(message.options?.usageLimitPause);
        const when = new Date(message.scheduledFor).toLocaleString();
        const cancelLabel = isFailed
          ? t('schedule.dismiss')
          : t(isLimitPause ? 'schedule.limitPauseCancel' : 'schedule.cancel');

        return (
          <div
            key={message.id}
            className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-xs ${
              isFailed
                ? 'border-red-500/30 bg-red-500/10'
                : 'border-border/60 bg-muted/40'
            }`}
          >
            {isFailed ? (
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-500" />
            ) : isLimitPause ? (
              <CirclePause className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <Clock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            )}
            <div className="min-w-0 flex-1">
              <p className="text-[11px] text-muted-foreground">
                {isFailed
                  ? t('schedule.failed', { reason: message.failureReason ?? '' })
                  : t(isLimitPause ? 'schedule.limitPause' : 'schedule.pending', { when })}
              </p>
              <p className={`mt-0.5 text-foreground ${isLimitPause ? '' : 'truncate'}`}>
                {isLimitPause ? t('schedule.limitPauseNote', { when }) : message.content}
              </p>
            </div>
            <button
              type="button"
              onClick={() => onCancel(message.id)}
              title={cancelLabel}
              aria-label={cancelLabel}
              className="shrink-0 rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
