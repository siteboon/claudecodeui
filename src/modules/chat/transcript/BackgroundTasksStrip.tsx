import { memo, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { X } from 'lucide-react';

import type { BackgroundTaskSummary, ChatMessage } from '@/shared/types';
import {
  describeWorkflowAgent,
  findCurrentWorkflowAgent,
  listRunningBackgroundLaunches,
  ownBackgroundTasks,
  readBackgroundTaskId,
  readBackgroundTaskStatus,
} from '@/modules/chat/utils/backgroundTasks';
import { parseToolPayload } from '@/modules/chat/utils/messageTransforms';
import { parseWorkflowMeta } from '@/modules/chat/utils/workflowScriptMeta';

type BackgroundTasksStripProps = {
  /** Every loaded row of the session, not the visible window: a task launched pages ago is still running. */
  messages: ChatMessage[];
  /**
   * The session's running tasks as the activity map has them — from the
   * running-sessions poll after a reload, or the rows themselves once the
   * turn ended. A task whose launch row is on a page not loaded yet has no
   * row to draw from and is listed from here, so it can still be stopped.
   */
  tasks?: BackgroundTaskSummary[];
  /** The session the tasks belong to, which `chat.stop-task` names; null before one exists. */
  sessionId: string | null;
  /** The chat websocket's send, for stopping a task. */
  sendMessage: (message: unknown) => void;
  /**
   * Brings a row into view. Owned by the pane's session state because the
   * row may sit outside the visible window or in an unmounted lazy row, so
   * it takes more than an element lookup to reach it.
   */
  onReveal: (message: ChatMessage) => void;
  /** Loads the rest of the transcript, for a task whose launch row is not loaded yet. */
  onLoadAll: () => void;
};

// How long "Stop all" waits for its second press before it stops asking.
const STOP_ALL_CONFIRM_MS = 4_000;
// How long "Stop all" stays off after it was sent. A stop that worked takes
// its task off the strip within a moment; tasks still listed after this long
// mean the request was dropped (no connection) or refused, and the button has
// to be there to try again.
const STOP_ALL_RETRY_MS = 10_000;

/** The one-line description the launch was given, as the card reads it. */
function readLaunchDescription(message: ChatMessage): string {
  if (message.workflow?.description) {
    return message.workflow.description;
  }
  const input = parseToolPayload(message.toolInput);
  const { description, script } = input && typeof input === 'object'
    ? (input as { description?: unknown; script?: unknown })
    : { description: undefined, script: undefined };
  if (typeof description === 'string' && description) {
    return description;
  }
  // The CLI sets a workflow's description in the script's `meta` header, not
  // in the tool input, and reports it back as the run's first summary.
  return typeof script === 'string' ? parseWorkflowMeta(script).description ?? '' : '';
}

/** What one running task's chip says: its kind, its name, and how far it has got. */
function describeTask(message: ChatMessage, t: TFunction) {
  const live = message.taskStatus;
  const name = message.toolName === 'Workflow'
    ? message.workflow?.name || live?.workflowName || ''
    : message.subagent?.description || live?.description || '';
  const kind = message.toolName === 'Workflow'
    ? t('workflow.title', 'Workflow')
    : message.toolName === 'Bash'
      ? t('workflow.backgroundCommand', 'Command')
      : message.toolName === 'Monitor'
        ? t('workflow.backgroundMonitor', 'Monitor')
        : t('workflow.backgroundAgent', 'Agent');

  // A workflow reports on each agent it spawned — "2/6 agents · audit:sidebar"
  // says how many have finished and the one it is on. Short of that, its own
  // summary, unless it merely restates the launch's description (a workflow's
  // progress opens with it) or the chip's name — that says nothing new and it
  // is long. An agent reports only what it has spent. The history-loaded agent
  // counts stand in for a workflow the live stream has not described yet.
  let agentsProgress = '';
  if (live?.agents?.length) {
    const finished = live.agents.filter((agent) => agent.state === 'done' || agent.state === 'failed').length;
    const current = findCurrentWorkflowAgent(live.agents);
    agentsProgress = t('workflow.agentsProgress', { finished, count: live.agents.length, defaultValue_one: '{{finished}}/{{count}} agent', defaultValue_other: '{{finished}}/{{count}} agents' });
    if (current) {
      agentsProgress += ` · ${describeWorkflowAgent(current)}`;
    }
  }
  const description = readLaunchDescription(message);
  const summary = live?.summary && live.summary !== description && live.summary !== name ? live.summary : '';
  const progress = agentsProgress
    || summary
    || (live?.usage ? `${live.usage.toolUses} ${live.usage.toolUses === 1 ? 'tool' : 'tools'}` : '')
    || (message.workflow && message.workflow.agentCounts.total > 0
      ? `${message.workflow.agentCounts.completed + message.workflow.agentCounts.failed}/${message.workflow.agentCounts.total}`
      : '');

  return { kind, name, progress };
}

/**
 * Rendered by chat's ChatMessagesPane above the transcript: one chip per
 * background task — workflow, agent or command — that is still running, each
 * scrolling to its card when clicked and stoppable from its ✕, and with
 * several of them one "Stop all". Renders nothing while nothing runs, which
 * is most of the time.
 */
export const BackgroundTasksStrip = memo(({ messages, tasks, sessionId, sendMessage, onReveal, onLoadAll }: BackgroundTasksStripProps) => {
  const { t } = useTranslation();
  const running = listRunningBackgroundLaunches(messages);
  // A loaded row that has a word on its task — settled or not — is the word;
  // a task whose row is not loaded, or is loaded without one (a backgrounded
  // command's launch row from history says nothing until the poll does), is
  // drawn from the map.
  const settledToolIds = new Set(
    messages.filter((message) => readBackgroundTaskStatus(message) !== undefined).map((message) => message.toolId),
  );
  const fromMap = ownBackgroundTasks(tasks ?? []).filter((task) => !settledToolIds.has(task.toolUseId));

  // Every task the strip can stop: the ones with a ✕ of their own. Each once,
  // since a resumed agent names its task on more than one running row.
  const stoppableTaskIds = sessionId
    ? [...new Set([
      ...running.map((message) => readBackgroundTaskId(message)).filter((taskId): taskId is string => Boolean(taskId)),
      ...fromMap.map((task) => task.taskId),
    ])]
    : [];
  // Names the set, not the order it is drawn in: loading a task's row moves
  // its chip to the front, and that is still the same set of tasks.
  const stoppableKey = [...stoppableTaskIds].sort().join('|');

  // "Stop all" ends work that cannot be brought back, so its first press only
  // asks. Holds the set of tasks the question was asked about: a set that has
  // changed since is a different question, and the button asks again.
  const [armedFor, setArmedFor] = useState<string | null>(null);
  // The set of tasks "Stop all" was last sent for. Until one of them is gone,
  // or STOP_ALL_RETRY_MS has passed, the button stays off, so a second press
  // cannot stop a task twice and come back as an error for work that is
  // already ending.
  const [stopSentFor, setStopSentFor] = useState<string | null>(null);
  const isArmed = armedFor === stoppableKey;

  // Nothing tells the strip that a stop was dropped or refused; the tasks
  // just stay. The button comes back after a while so it can be tried again.
  useEffect(() => {
    if (stopSentFor === null) {
      return undefined;
    }
    const timer = window.setTimeout(() => setStopSentFor(null), STOP_ALL_RETRY_MS);
    return () => window.clearTimeout(timer);
  }, [stopSentFor]);

  // A question nobody answers goes away instead of waiting for a stray click.
  useEffect(() => {
    if (armedFor === null) {
      return undefined;
    }
    const timer = window.setTimeout(() => setArmedFor(null), STOP_ALL_CONFIRM_MS);
    return () => window.clearTimeout(timer);
  }, [armedFor]);

  if (running.length === 0 && fromMap.length === 0) {
    return null;
  }

  const stopAll = () => {
    if (!isArmed) {
      setArmedFor(stoppableKey);
      return;
    }
    for (const taskId of stoppableTaskIds) {
      sendMessage({ type: 'chat.stop-task', sessionId, taskId });
    }
    setArmedFor(null);
    setStopSentFor(stoppableKey);
  };

  return (
    <div
      role="status"
      aria-label={t('workflow.backgroundTasks', 'Background tasks')}
      className="flex max-w-full flex-wrap items-center gap-1.5 rounded-md border border-border/60 bg-background/95 px-2 py-1 text-[11px] text-muted-foreground shadow-sm backdrop-blur"
    >
      {running.map((message) => {
        const { kind, name, progress } = describeTask(message, t);
        const taskId = readBackgroundTaskId(message);
        const title = [kind, name, progress].filter(Boolean).join(' · ');
        return (
          <span key={message.toolId} className="flex min-w-0 max-w-full items-center">
            <button
              type="button"
              onClick={() => onReveal(message)}
              title={title}
              className="flex min-w-0 max-w-xs items-center gap-1.5 rounded px-1.5 py-0.5 hover:bg-muted hover:text-foreground"
            >
              <span className="h-1.5 w-1.5 flex-shrink-0 animate-pulse rounded-full bg-purple-500 dark:bg-purple-400" />
              <span className="flex-shrink-0 font-medium text-foreground">{kind}</span>
              {name && <span className="min-w-0 truncate">{name}</span>}
              {progress && <span className="min-w-0 truncate text-muted-foreground/70">· {progress}</span>}
            </button>
            {sessionId && taskId && (
              <button
                type="button"
                onClick={() => sendMessage({ type: 'chat.stop-task', sessionId, taskId })}
                aria-label={t('workflow.stopTask', 'Stop')}
                title={t('workflow.stopTask', 'Stop')}
                className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded text-muted-foreground/60 hover:bg-muted hover:text-destructive"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </span>
        );
      })}
      {fromMap.map((task) => {
        const kind = task.taskType === 'local_workflow'
          ? t('workflow.title', 'Workflow')
          : task.taskType === 'local_bash'
            ? t('workflow.backgroundCommand', 'Command')
            : t('workflow.backgroundAgent', 'Agent');
        const name = task.workflowName ?? task.description;
        const label = (
          <>
            <span className="h-1.5 w-1.5 flex-shrink-0 animate-pulse rounded-full bg-purple-500 dark:bg-purple-400" />
            <span className="flex-shrink-0 font-medium text-foreground">{kind}</span>
            {name && <span className="min-w-0 truncate">{name}</span>}
          </>
        );
        return (
          <span key={task.taskId} className="flex min-w-0 max-w-full items-center">
            {task.nested ? (
              // Launched by one of the session's agents: its row is in that
              // agent's transcript, so no page of this one will ever hold it.
              <span
                title={`${[kind, name].filter(Boolean).join(' · ')} · ${t('workflow.taskOfAgent', 'Launched by one of this session\'s agents')}`}
                className="flex min-w-0 max-w-xs items-center gap-1.5 rounded px-1.5 py-0.5"
              >
                {label}
              </span>
            ) : (
              <button
                type="button"
                onClick={onLoadAll}
                title={`${[kind, name].filter(Boolean).join(' · ')} · ${t('workflow.taskRowNotLoaded', 'Launched earlier in this conversation; click to load it')}`}
                className="flex min-w-0 max-w-xs items-center gap-1.5 rounded px-1.5 py-0.5 hover:bg-muted hover:text-foreground"
              >
                {label}
              </button>
            )}
            {sessionId && (
              <button
                type="button"
                onClick={() => sendMessage({ type: 'chat.stop-task', sessionId, taskId: task.taskId })}
                aria-label={t('workflow.stopTask', 'Stop')}
                title={t('workflow.stopTask', 'Stop')}
                className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded text-muted-foreground/60 hover:bg-muted hover:text-destructive"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </span>
        );
      })}
      {stoppableTaskIds.length > 1 && (
        // One task has its own ✕ right beside it; this is for the hunt
        // through several agents or a long workflow's chips.
        <button
          type="button"
          onClick={stopAll}
          onBlur={() => setArmedFor(null)}
          disabled={stopSentFor === stoppableKey}
          className={`ml-auto flex-shrink-0 rounded px-1.5 py-0.5 font-medium disabled:cursor-not-allowed disabled:opacity-50 ${isArmed
            ? 'bg-destructive text-destructive-foreground'
            : 'text-muted-foreground hover:bg-muted hover:text-destructive'}`}
        >
          {isArmed
            ? t('workflow.stopAllTasksConfirm', { count: stoppableTaskIds.length, defaultValue: 'Stop all {{count}}?' })
            : t('workflow.stopAllTasks', 'Stop all')}
        </button>
      )}
    </div>
  );
});
BackgroundTasksStrip.displayName = 'BackgroundTasksStrip';
