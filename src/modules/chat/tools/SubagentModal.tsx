import { useCallback, useEffect, useLayoutEffect, useRef, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Bot, CircleAlert, CircleCheck, CircleDashed, SendHorizontal, X } from 'lucide-react';

import type { BackgroundTaskStatus } from '@/shared/types';
import { Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import { cn } from '@/shared/utils';
import { useSubagentChat } from '@/modules/chat/context/SubagentChatContext';
import type { SubagentSendResult } from '@/modules/chat/utils/subagentRelay';

export type SubagentSentMessage = { id: number; text: string; result: SubagentSendResult };

type SubagentModalProps = {
  open: boolean;
  onClose: () => void;
  agentId?: string;
  label: string;
  description?: string;
  status: BackgroundTaskStatus;
  /** The agent's task, activity and result, as the card draws them. */
  children: ReactNode;
  /** Messages sent from this window; kept by the caller so they outlive it. */
  sent: SubagentSentMessage[];
  onSent: (message: SubagentSentMessage) => void;
  /** The text not sent yet; kept by the caller so closing the window does not lose it. */
  draft: string;
  onDraftChange: (draft: string) => void;
};

const STATUS_KEY: Record<BackgroundTaskStatus, string> = {
  running: 'subagentWindow.status.running',
  completed: 'subagentWindow.status.completed',
  failed: 'subagentWindow.status.failed',
  stopped: 'subagentWindow.status.stopped',
};

/** A phone keyboard's Enter is a line break; there the send button sends. */
const enterSends = () => typeof window === 'undefined' || !window.matchMedia?.('(pointer: coarse)').matches;

/**
 * A subagent in a window of its own: the live run on top, a composer below
 * that writes to the agent the way the terminal does once an agent is opened.
 */
export function SubagentModal({ open, onClose, agentId, label, description, status, children, sent, onSent, draft, onDraftChange }: SubagentModalProps) {
  const { t } = useTranslation('chat');
  const { sendToSubagent } = useSubagentChat();
  const bodyRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const pinnedRef = useRef(true);
  const nextIdRef = useRef(sent.length);
  const canSend = Boolean(sendToSubagent && agentId);

  const handleScroll = useCallback(() => {
    const element = bodyRef.current;
    if (element) {
      pinnedRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
    }
  }, []);

  // Follow the run while the reader is at the bottom; leave a reader who
  // scrolled up where they are.
  useLayoutEffect(() => {
    const element = bodyRef.current;
    if (open && element && pinnedRef.current) {
      element.scrollTop = element.scrollHeight;
    }
  });

  // The dialog focuses its first element, the close button, in an animation
  // frame it asked for just before; this one runs after it. Not on a touch
  // device, where the focus would raise the keyboard over the run.
  useEffect(() => {
    if (!open) {
      return;
    }
    pinnedRef.current = true;
    if (!canSend || !enterSends()) {
      return;
    }
    const frame = requestAnimationFrame(() => textareaRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open, canSend]);

  const submit = useCallback(() => {
    const text = draft.trim();
    if (!text || !sendToSubagent || !agentId) {
      return;
    }
    const result = sendToSubagent({ id: agentId, label }, text);
    nextIdRef.current += 1;
    onSent({ id: nextIdRef.current, text, result });
    if (result !== 'refused') {
      onDraftChange('');
    }
    pinnedRef.current = true;
  }, [agentId, draft, label, onDraftChange, onSent, sendToSubagent]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    submit();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || !enterSends()) {
      return;
    }
    event.preventDefault();
    submit();
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        aria-label={t('subagentWindow.title', { agent: label })}
        className="flex h-[min(92dvh,46rem)] w-[calc(100vw-1rem)] max-w-3xl flex-col overflow-hidden rounded-2xl border-border/80 bg-popover p-0 shadow-2xl sm:w-[min(94vw,52rem)]"
      >
        <DialogTitle>{t('subagentWindow.title', { agent: label })}</DialogTitle>

        <header className="flex flex-shrink-0 items-center gap-2 border-b border-border/60 px-4 py-3">
          <Bot className="h-4 w-4 flex-shrink-0 text-purple-500 dark:text-purple-400" />
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-medium text-foreground">{label}</div>
            {description && <div className="truncate text-xs text-muted-foreground">{description}</div>}
          </div>
          <span
            className={cn(
              'flex flex-shrink-0 items-center gap-1 text-xs',
              status === 'running' ? 'text-purple-600 dark:text-purple-300' : status === 'failed' ? 'text-red-600 dark:text-red-400' : 'text-muted-foreground',
            )}
          >
            {status === 'running' && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-purple-500 dark:bg-purple-400" />}
            {status === 'failed' && <CircleAlert className="h-3 w-3" />}
            {status === 'completed' && <CircleCheck className="h-3 w-3" />}
            {status === 'stopped' && <CircleDashed className="h-3 w-3" />}
            {t(STATUS_KEY[status])}
          </span>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('subagentWindow.close')}
            className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        <div ref={bodyRef} onScroll={handleScroll} className="min-h-0 flex-1 space-y-2 overflow-y-auto px-4 py-3">
          {children}
          {sent.map((message) => (
            <div key={message.id} className="flex justify-end">
              <div
                className={cn(
                  'max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-sm px-3 py-2 text-sm',
                  message.result === 'refused' ? 'bg-red-500/10 text-red-700 dark:text-red-300' : 'bg-primary text-primary-foreground',
                )}
              >
                {message.text}
                {message.result !== 'sent' && <div className="mt-1 text-[11px] opacity-80">{t(`subagentWindow.${message.result}`)}</div>}
              </div>
            </div>
          ))}
        </div>

        <form onSubmit={handleSubmit} className="flex-shrink-0 border-t border-border/60 p-3">
          <div className="flex items-end gap-2">
            <textarea
              ref={textareaRef}
              value={draft}
              onChange={(event) => onDraftChange(event.target.value)}
              onKeyDown={handleKeyDown}
              disabled={!canSend}
              rows={2}
              placeholder={canSend ? t('subagentWindow.placeholder', { agent: label }) : t('subagentWindow.unavailable')}
              className="max-h-40 min-h-12 flex-1 resize-y rounded-xl border border-border bg-background px-3 py-2 text-sm text-foreground outline-none focus:border-primary disabled:opacity-60"
            />
            <button
              type="submit"
              disabled={!canSend || !draft.trim()}
              aria-label={t('subagentWindow.send')}
              className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl bg-primary text-primary-foreground transition-opacity disabled:opacity-40"
            >
              <SendHorizontal className="h-4 w-4" />
            </button>
          </div>
          <p className="mt-1.5 text-[11px] text-muted-foreground">
            {t('subagentWindow.hint', { agent: label })}
            {enterSends() && ` ${t('subagentWindow.newlineHint')}`}
          </p>
        </form>
      </DialogContent>
    </Dialog>
  );
}
