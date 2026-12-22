import { memo, useCallback, useMemo, useRef, useState } from 'react';
import { Bot, ChevronRight, CircleAlert, CircleCheck, CircleDashed, Maximize2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { DiffLine, LiveTaskStatus, Project, SubagentActivity, SubagentInfo, ToolResult } from '@/shared/types';
import { cn } from '@/shared/utils';
import { SubagentTimeline } from '@/modules/chat/tools/SubagentTimeline';
import { useKeepRowMounted } from '@/modules/chat/context/KeepRowMountedContext';
import { useSubagentChat } from '@/modules/chat/context/SubagentChatContext';
import type { SubagentSendResult } from '@/modules/chat/utils/subagentRelay';
import { SubagentModal, type SubagentSentMessage } from '@/modules/chat/tools/SubagentModal';
import { useIsExportingTranscript } from '@/modules/chat/context/TranscriptRenderContext';
import { MarkdownContent } from '@/modules/chat/tools/ContentRenderers/MarkdownContent';
import { resolveBackgroundTaskStatus } from '@/modules/chat/utils/backgroundTasks';

type SubagentPanelProps = {
  /** Raw tool input of the call that spawned the agent, used for the prompt. */
  toolInput: unknown;
  toolResult?: ToolResult | null;
  subagent?: SubagentInfo;
  /** The latest live word on a background agent, from the run's task events. */
  taskStatus?: LiveTaskStatus;
  activity?: SubagentActivity[];
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  createDiff: (oldStr: string, newStr: string) => DiffLine[];
  selectedProject?: Project | null;
};

function parseToolInput(toolInput: unknown): Record<string, unknown> {
  if (typeof toolInput !== 'string') {
    return (toolInput as Record<string, unknown>) || {};
  }
  try {
    return JSON.parse(toolInput) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * Unwraps the block-array shape agent results sometimes arrive in
 * (`[{ type: 'text', text }]`) so the answer renders as markdown rather than
 * as JSON.
 */
function readResultText(content: unknown): string {
  if (Array.isArray(content)) {
    return content
      .filter((part) => typeof part === 'object' && part !== null && (part as { type?: string }).type === 'text')
      .map((part) => String((part as { text?: string }).text ?? ''))
      .join('\n\n');
  }

  const text = typeof content === 'string' ? content : content == null ? '' : JSON.stringify(content);
  const trimmed = text.trim();
  if (trimmed.startsWith('[')) {
    try {
      return readResultText(JSON.parse(trimmed));
    } catch {
      return text;
    }
  }
  return text;
}

const STATUS_STYLES: Record<SubagentInfo['status'], string> = {
  running: 'text-purple-600 dark:text-purple-300',
  completed: 'text-muted-foreground',
  failed: 'text-red-600 dark:text-red-400',
  stopped: 'text-muted-foreground/70',
};

/**
 * Rendered by chat's MessageComponent for any tool call that spawned a
 * subagent — Claude's `Agent`/`Task` and Codex's `spawn_agent` both normalize
 * to the same shape, so both render through this one panel.
 *
 * The timeline is mounted only while the panel is open. The shared Collapsible
 * keeps its children mounted when closed, which for an agent that ran a
 * hundred tools would mean a hundred tool renderers on a collapsed row.
 */
export const SubagentPanel = memo(({
  toolInput,
  toolResult,
  subagent,
  taskStatus,
  activity,
  onFileOpen,
  createDiff,
  selectedProject,
}: SubagentPanelProps) => {
  // Collapsed by default: an agent is a summary of work, and its detail is
  // only wanted on demand.
  const { t } = useTranslation('chat');
  const isExporting = useIsExportingTranscript();
  const [isOpen, setIsOpen] = useState(false);
  // Whether the agent is shown in a window of its own.
  const [isWindowOpen, setIsWindowOpen] = useState(false);
  // What was written to the agent from the window; kept here so reopening it still shows that.
  const [sentMessages, setSentMessages] = useState<SubagentSentMessage[]>([]);
  // The window's unsent text; kept here so closing the window does not lose it.
  const [windowDraft, setWindowDraft] = useState('');
  // Whether the button that opens the window has the focus, as it does after the window closes.
  const [isWindowButtonFocused, setIsWindowButtonFocused] = useState(false);
  const windowButtonRef = useRef<HTMLButtonElement>(null);
  // Scrolled far away, the card would be unmounted, and the window, the unsent
  // text, a message that may still come back and the focus would go with it.
  useKeepRowMounted(isWindowOpen || isWindowButtonFocused || Boolean(windowDraft.trim()) || sentMessages.length > 0);
  const showTimeline = isOpen || isExporting;

  const parsedInput = useMemo(() => parseToolInput(toolInput), [toolInput]);
  const resultText = useMemo(() => readResultText(toolResult?.content), [toolResult?.content]);

  const entries = activity ?? [];
  // A background agent's tool result is only its launch acknowledgement — the
  // real answer arrives later as a task notification — so its arrival says
  // nothing about whether the agent finished. Treating it as an outcome marked
  // every background agent `completed` a second after it launched, which is
  // where the spinner went. Until the server reports one on `subagent` or the
  // live stream's task events say otherwise, an async launch is still
  // outstanding.
  const isAsyncAgentLaunch = Boolean(
    (toolResult?.toolUseResult as { isAsync?: boolean } | undefined)?.isAsync,
  );
  const status = resolveBackgroundTaskStatus(subagent?.status, taskStatus?.status)
    ?? (toolResult && !isAsyncAgentLaunch ? 'completed' : 'running');
  const toolCount = entries.filter((entry) => entry.kind === 'tool').length;
  // Claude names its agent presets (Explore, Plan); Codex has none, so the
  // neutral label carries and the assigned nickname shows alongside it.
  const label = subagent?.type ?? String(parsedInput.subagent_type ?? '');
  const nickname = subagent?.name && subagent.name !== subagent.type ? subagent.name : '';
  const description = subagent?.description ?? String(parsedInput.description ?? '');
  const prompt = String(parsedInput.prompt ?? '');

  const { sendToSubagent } = useSubagentChat();
  const nextSentIdRef = useRef(0);
  const agentId = subagent?.id;
  const agentLabel = label || 'Agent';
  // Handled here rather than in the window, which may be closed by the time
  // the server has answered. The text leaves the box at once, so what is typed
  // meanwhile is the next message; one that did not go out comes back into the
  // box, unless something else has been typed there.
  const sendFromWindow = useCallback((text: string) => {
    if (!sendToSubagent || !agentId) {
      return;
    }
    nextSentIdRef.current += 1;
    const id = nextSentIdRef.current;
    setSentMessages((previous) => [...previous, { id, text, result: 'sending' }]);
    setWindowDraft('');
    sendToSubagent({ id: agentId, label: agentLabel }, text, (result: SubagentSendResult) => {
      setSentMessages((previous) => previous.map((message) => (message.id === id ? { ...message, result } : message)));
      if (result === 'refused' || result === 'unread') {
        setWindowDraft((current) => (current.trim() ? current : text));
      }
    });
  }, [agentId, agentLabel, sendToSubagent]);

  const closeWindow = useCallback(() => {
    setIsWindowOpen(false);
    // The dialog goes away with its element, so it cannot hand the focus back itself.
    windowButtonRef.current?.focus({ preventScroll: true });
  }, []);

  const renderDetails = (openFile: typeof onFileOpen) => (
    <>
      {subagent?.model && (
        <div className="text-[10px] uppercase tracking-wide text-muted-foreground/50">{subagent.model}</div>
      )}

      {prompt && (
        <div className="rounded border border-border/40 bg-muted/40 p-2 text-xs text-muted-foreground">
          <div className="mb-1 text-[10px] uppercase tracking-wide text-muted-foreground/60">Task</div>
          <div className="line-clamp-6 whitespace-pre-wrap break-words">{prompt}</div>
        </div>
      )}

      <SubagentTimeline
        activity={entries}
        activityCount={subagent?.activityCount}
        onFileOpen={openFile}
        createDiff={createDiff}
        selectedProject={selectedProject}
      />

      {resultText && (
        <div className="rounded border border-border/40 bg-muted/30 p-2">
          <div className="mb-1 text-[10px] uppercase tracking-wide text-muted-foreground/60">Result</div>
          <MarkdownContent content={resultText} className="prose prose-sm max-w-none dark:prose-invert" />
        </div>
      )}
    </>
  );

  return (
    <div className="my-1 border-l-2 border-l-purple-500 py-0.5 pl-3 dark:border-l-purple-400">
      <div className="flex items-center gap-1">
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => setIsOpen((previous) => !previous)}
        className="flex min-w-0 flex-1 select-none items-center gap-1.5 py-0.5 text-left text-xs text-muted-foreground transition-colors hover:text-foreground"
      >
        <ChevronRight className={cn('h-3 w-3 flex-shrink-0 transition-transform duration-150', isOpen && 'rotate-90')} />
        <Bot className="h-3.5 w-3.5 flex-shrink-0 text-purple-500 dark:text-purple-400" />
        <span className="min-w-0 truncate font-medium text-foreground">{label || 'Agent'}</span>
        {description && (
          <>
            <span className="flex-shrink-0 text-[10px] text-muted-foreground/40">/</span>
            <span className="min-w-0 flex-1 truncate">{description}</span>
          </>
        )}
        {nickname && (
          <span className="flex-shrink-0 rounded bg-muted px-1 text-[10px] text-muted-foreground/70">{nickname}</span>
        )}
        <span className={cn('ml-auto flex flex-shrink-0 items-center gap-1 text-[11px]', STATUS_STYLES[status])}>
          {status === 'running' ? (
            <>
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-purple-500 dark:bg-purple-400" />
              {t('subagentWindow.status.running')}
            </>
          ) : status === 'failed' ? (
            <>
              <CircleAlert className="h-3 w-3" />
              {t('subagentWindow.status.failed')}
            </>
          ) : status === 'stopped' ? (
            // Neither a spinner nor a check mark: the agent never reported and
            // the process it ran in is gone, so there is no outcome to draw.
            <span title="The run ended before this agent reported back" className="flex items-center gap-1">
              <CircleDashed className="h-3 w-3" />
              {t('subagentWindow.status.stopped')}
            </span>
          ) : (
            <>
              <CircleCheck className="h-3 w-3" />
              {toolCount > 0 ? `${toolCount} ${toolCount === 1 ? 'tool' : 'tools'}` : 'done'}
            </>
          )}
        </span>
      </button>
      {!isExporting && (
        <button
          ref={windowButtonRef}
          type="button"
          onClick={() => setIsWindowOpen(true)}
          onFocus={() => setIsWindowButtonFocused(true)}
          onBlur={() => setIsWindowButtonFocused(false)}
          aria-label={t('subagentWindow.open')}
          title={t('subagentWindow.open')}
          className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <Maximize2 className="h-3.5 w-3.5" />
        </button>
      )}
      </div>

      {showTimeline && <div className="mt-1.5 space-y-2 pl-[18px]">{renderDetails(onFileOpen)}</div>}

      {isWindowOpen && (
        <SubagentModal
          open
          onClose={closeWindow}
          label={agentLabel}
          description={description}
          status={status}
          sent={sentMessages}
          onSend={sendToSubagent ? sendFromWindow : null}
          hasAgentId={Boolean(agentId)}
          draft={windowDraft}
          onDraftChange={setWindowDraft}
        >
          {renderDetails(onFileOpen && ((...args: Parameters<NonNullable<typeof onFileOpen>>) => {
            setIsWindowOpen(false);
            onFileOpen(...args);
          }))}
        </SubagentModal>
      )}
    </div>
  );
});
SubagentPanel.displayName = 'SubagentPanel';
