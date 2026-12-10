/**
 * Message normalization utilities.
 * Converts NormalizedMessage[] from the session store into ChatMessage[] for the UI.
 */

import type { ChatMessage, LiveTaskStatus, NormalizedMessage, PendingPermissionRequest, ResponseKind, SubagentActivity } from '@/shared/types';
import { MCP_ELICITATION_TOOL_NAME } from '@/shared/constants';
import { classifyResponse } from '@/shared/utils';
import { formatUsageLimitText } from '@/modules/chat/utils/chatFormatting';
import { parseToolPayload } from '@/modules/chat/utils/messageTransforms';

function formatToolResultContent(content: unknown): string {
  const text = typeof content === 'string' ? content : JSON.stringify(content);
  const toolUseErrorMatch = /^<tool_use_error>([\s\S]*)<\/tool_use_error>$/.exec(text.trim());
  return toolUseErrorMatch ? toolUseErrorMatch[1] : text;
}

type ParsedTaskNotification = {
  status: string;
  summary: string;
  result: string;
};

type ToolResultSource = NormalizedMessage['toolResult'] | NormalizedMessage | null;

function foldLiveQuestionAnswers(toolInput: unknown, result: ToolResultSource): unknown {
  if (!result || result.isError) return toolInput;

  const input = parseToolPayload(toolInput) as { questions?: Array<{ question?: unknown } | null> } | null;
  if (!Array.isArray(input?.questions)) return toolInput;

  let rawAnswers = (result.toolUseResult as { answers?: unknown } | undefined)?.answers;
  const content = result.content;
  if (rawAnswers == null && typeof content === 'string' && content.startsWith('Your questions have been answered:')) {
    rawAnswers = Object.fromEntries(Array.from(
      content.matchAll(/"([^"]+)"\s*=\s*"([^"]*)"/g),
      ([, question, answer]) => [question, answer],
    ));
  }
  if (!rawAnswers || typeof rawAnswers !== 'object' || Array.isArray(rawAnswers)) return toolInput;

  const questionTexts = new Set(input.questions.map((entry) => entry?.question));
  const answers = Object.fromEntries(Object.entries(rawAnswers).filter(
    ([question, answer]) => questionTexts.has(question) && typeof answer === 'string' && answer.length > 0,
  ));
  return Object.keys(answers).length > 0 ? { ...input, answers } : toolInput;
}

type CachedMessageProjection = {
  /** Unphased prose becomes an answer when its turn ends. */
  responseKind?: ResponseKind;
  /** A tool-use row also depends on a separately received tool-result row. */
  toolResultSource: ToolResultSource;
  /** A live subagent container also depends on the newest row folded into its timeline. */
  subagentActivitySource: NormalizedMessage | null;
  /** A background launch also depends on the newest `task_status` event folded onto it. */
  taskStatusSource: NormalizedMessage | null;
  messages: ChatMessage[];
};

// Normalized messages are immutable store records. Reuse the UI objects made
// from records that survived a store update so memoized message rows can skip
// work while only the active streaming record changes. Weak keys let entries
// disappear automatically after their source records are no longer retained.
const projectionCache = new WeakMap<NormalizedMessage, CachedMessageProjection>();

/**
 * Parses a background-agent `<task-notification>` block.
 *
 * The harness injects these as user-role messages when a background task stops.
 * Newer notifications carry extra fields (`<tool-use-id>`, `<note>`, `<usage>`,
 * and a `<result>` markdown payload) that the previous single-shot regex could
 * not match, so the whole raw XML block leaked through as plain user text.
 * Fields are extracted independently so the block renders as an assistant
 * notification plus, when present, the agent's markdown result.
 */
function parseTaskNotification(content: string): ParsedTaskNotification | null {
  if (!content.trimStart().startsWith('<task-notification>')) {
    return null;
  }

  const statusMatch = /<status>([\s\S]*?)<\/status>/.exec(content);
  const summaryMatch = /<summary>([\s\S]*?)<\/summary>/.exec(content);

  let result = '';
  const resultOpen = content.indexOf('<result>');
  if (resultOpen !== -1) {
    const afterOpen = content.slice(resultOpen + '<result>'.length);
    const closeIndex = afterOpen.indexOf('</result>');
    result =
      closeIndex === -1
        ? afterOpen.replace(/<\/task-notification>\s*$/, '').trim()
        : afterOpen.slice(0, closeIndex).trim();
  }

  return {
    status: statusMatch?.[1]?.trim() || 'completed',
    summary: summaryMatch?.[1]?.trim() || 'Background task finished',
    result,
  };
}

/**
 * Convert NormalizedMessage[] from the session store into ChatMessage[]
 * that the existing UI components expect.
 *
 * Truly internal/system content is already filtered server-side. Some Claude
 * transcript artifacts such as local slash commands and compact summaries are
 * intentionally preserved and annotated so they can render like normal chat.
 */
/** The CLI acknowledges a compaction in the stream with the bare word. */
const COMPACTION_NOTICE = /^Compacted\.?$/;

/**
 * Draws a compaction as one row, whichever order its parts arrive in.
 *
 * A compaction reaches the client as three separate rows: the boundary (which
 * carries the numbers), the summary it produced (flagged `isCompactSummary`),
 * and the CLI's own one-word acknowledgement. On disk the boundary comes first;
 * live, the summary does. Either way the reader wants one row — the numbers,
 * with the summary folded into it.
 *
 * Returns true when the row was handled here and the caller should move on.
 */
function appendCompactionRow(
  msg: NormalizedMessage,
  converted: ChatMessage[],
  sharedMetadata: Partial<ChatMessage>,
  state: { hasCompactionRow: boolean; foldedSummaries: Set<string> },
): boolean {
  const content = msg.content || '';
  const text = content.trim();

  // The second copy of a summary already folded into a row above.
  if (text && state.foldedSummaries.has(text)) {
    return true;
  }

  // The acknowledgement, but only where a real compaction row exists to replace
  // it: against a server that reports none it is the only trace there is.
  if (
    state.hasCompactionRow
    && msg.kind === 'text'
    && msg.role === 'assistant'
    && COMPACTION_NOTICE.test(text)
  ) {
    return true;
  }

  if (msg.isCompactSummary) {
    state.foldedSummaries.add(text);

    // The unflagged copy is wherever the stream put it, not necessarily the row
    // directly above, so it is searched for — newest first, ordinary rows only.
    for (let index = converted.length - 1; index >= 0; index -= 1) {
      const row = converted[index];
      // Assistant rows only: a user who pastes the same text is not a duplicate.
      if (row.type === 'assistant' && !row.compact && (row.content || '').trim() === text) {
        converted.splice(index, 1);
        break;
      }
    }

    const previous = converted[converted.length - 1];
    if (previous?.compact && !previous.compactSummary) {
      // Replaced rather than mutated: that row can be one the projection cache
      // handed back, which is shared across renders, and a memoized row that
      // keeps its identity while its content changes does not redraw.
      converted[converted.length - 1] = { ...previous, compactSummary: content };
      return true;
    }

    // A summary with no boundary of its own — a session compacted before the
    // CLI recorded boundaries — still gets a row to fold into.
    converted.push({
      type: 'assistant',
      content: '',
      timestamp: msg.timestamp,
      ...sharedMetadata,
      compact: { phase: 'done' },
      compactSummary: content,
    });
    return true;
  }

  if (!msg.compact) {
    return false;
  }

  // This row supersedes the one directly above it in two cases, and only when it
  // is directly above — a compaction further back belongs to itself:
  //
  //   - a `running` row, now that the compaction has finished or failed;
  //   - the summary-only row a summary makes when it arrives before its
  //     boundary, which is the live order. Its summary comes along, since this
  //     row says what that one could not.
  const previous = converted[converted.length - 1];
  const supersedes = Boolean(previous?.compact)
    && (previous.compact?.phase === 'running' || !previous.content);
  const summary = supersedes ? previous.compactSummary : undefined;
  if (supersedes) {
    converted.pop();
  }

  converted.push({
    type: 'assistant',
    content,
    timestamp: msg.timestamp,
    ...sharedMetadata,
    compactSummary: summary,
  });
  return true;
}

/**
 * Merges one live `task_status` event into the task map.
 *
 * Events arrive in order, so each one overwrites what it knows and keeps the
 * rest: a `progress` event carries usage but not the workflow name the
 * `started` event announced. `updated` names only the task id, so the id is
 * remembered from the first event that paired it with its tool call; an event
 * that cannot be tied to a call — an ambient task — has no card and is dropped.
 */
function foldTaskStatus(
  msg: NormalizedMessage,
  liveTasksByToolUseId: Map<string, LiveTaskStatus>,
  toolUseIdByTaskId: Map<string, string>,
  lastTaskSourceByToolUseId: Map<string, NormalizedMessage>,
): void {
  if (msg.taskId && msg.toolUseId) {
    toolUseIdByTaskId.set(msg.taskId, msg.toolUseId);
  }
  const toolUseId = msg.toolUseId ?? (msg.taskId ? toolUseIdByTaskId.get(msg.taskId) : undefined);
  if (!toolUseId) {
    return;
  }

  const previous = liveTasksByToolUseId.get(toolUseId);
  const settled = msg.status === 'completed' || msg.status === 'failed' || msg.status === 'stopped'
    ? msg.status
    : null;
  // A workflow's first progress events report on no agents yet; an empty list
  // must not wipe the last one that named them.
  const agents = msg.agents?.length ? msg.agents : previous?.agents;
  liveTasksByToolUseId.set(toolUseId, {
    // A settled status is final. Short of one, `started` and `progress` mean
    // the task is running, while an `updated` patch that does not change the
    // status (an end time, say) leaves it where it was.
    status: settled ?? (msg.event === 'started' || msg.event === 'progress' ? 'running' : previous?.status ?? 'running'),
    taskId: msg.taskId ?? previous?.taskId,
    taskType: msg.taskType ?? previous?.taskType,
    workflowName: msg.workflowName ?? previous?.workflowName,
    description: msg.description ?? previous?.description,
    summary: msg.summary ?? previous?.summary,
    usage: msg.usage ?? previous?.usage,
    ...(agents ? { agents } : {}),
  });
  lastTaskSourceByToolUseId.set(toolUseId, msg);
}

function planText(input: unknown): string | undefined {
  try {
    const value: unknown = typeof input === 'string' ? JSON.parse(input) : input;
    if (value && typeof value === 'object' && 'plan' in value && typeof value.plan === 'string') {
      return value.plan.trim() || undefined;
    }
  } catch {
    // A malformed payload must not interrupt transcript rendering.
  }
}

function isPlanTool(tool: string | undefined): boolean {
  return tool === 'ExitPlanMode' || tool === 'exit_plan_mode';
}

function planReadAnchorId(toolId: string | undefined): string | undefined {
  return toolId ? `plan:${toolId}` : undefined;
}

// Some providers send their question only to the composer. Extract the user-facing
// text so the transcript can give it a read position while the input panel is open.
function promptText(tool: string | undefined, raw: unknown): string | undefined {
  let input = raw;
  if (typeof raw === 'string') {
    try { input = JSON.parse(raw); } catch { return; }
  }
  if (!input || typeof input !== 'object') return;
  if (tool === MCP_ELICITATION_TOOL_NAME) {
    if ('mode' in input && input.mode === 'url') return;
    return 'message' in input && typeof input.message === 'string' ? input.message.trim() : undefined;
  }
  if (tool !== 'AskUserQuestion' && tool !== 'request_user_input' && tool !== 'request_user_input_async') return;
  if (!('questions' in input) || !Array.isArray(input.questions)) return;
  return input.questions.flatMap((q: unknown) =>
    q && typeof q === 'object' && 'question' in q && typeof q.question === 'string' ? [q.question.trim()] : [],
  ).filter(Boolean).join('\n\n');
}

/** Chat renders finalized answers and input requests as possible unread boundaries. */
export function normalizedToChatMessages(messages: NormalizedMessage[], turnComplete = false, pendingQuestions?: PendingPermissionRequest[]): ChatMessage[] {
  const converted: ChatMessage[] = [];

  // First pass: collect tool results for attachment, and fold live subagent
  // rows into their spawning tool call's timeline. A running subagent's rows
  // stream in stamped with `parentToolUseId`; rendered top-level they read as
  // the session's own tool calls, only to jump inside the container on the
  // next history load, which ships the same timeline as `subagentTools`.
  const toolResultMap = new Map<string, NormalizedMessage>();
  const toolUseIds = new Set<string>();
  const liveSubagentActivity = new Map<string, SubagentActivity[]>();
  const liveSubagentToolsById = new Map<string, SubagentActivity>();
  /** Newest folded row per container, so its cached projection knows to rebuild. */
  const lastSubagentSourceByParent = new Map<string, NormalizedMessage>();
  // The latest live word on each background task, keyed by the tool call that
  // launched it. Built here, beside the subagent fold, because both answer the
  // same question — what has this call's work done since it launched — from
  // rows the store keeps at top level.
  const liveTasksByToolUseId = new Map<string, LiveTaskStatus>();
  /** `task_updated` names only the task; the start event says which call that is. */
  const toolUseIdByTaskId = new Map<string, string>();
  /** Newest event folded per launch, so its cached projection knows to rebuild. */
  const lastTaskSourceByToolUseId = new Map<string, NormalizedMessage>();
  // Some providers do not label prose. Only the last prose group after tools
  // finish can be their reply. A later user turn also establishes that boundary when
  // a reopened transcript no longer has its original completion events.
  const unphasedAnswers = new Set<NormalizedMessage>();
  let pendingAnswer: NormalizedMessage[] = [];
  for (const msg of messages) {
    if (!msg.parentToolUseId) {
      if (msg.kind === 'text' && msg.role === 'user') {
        if (!msg.isSteeredMessage && !msg.isLocalCommand && !parseTaskNotification(msg.content ?? '')) {
          for (const block of pendingAnswer) unphasedAnswers.add(block);
          pendingAnswer = [];
        }
      } else if (msg.kind === 'text') {
        if (msg.content?.trim() || msg.images?.length || msg.files?.length) {
          if (msg.responsePhase || classifyResponse(msg, true) !== 'answer') {
            pendingAnswer = [];
          } else if (msg.responseGroupId && pendingAnswer[0]?.responseGroupId === msg.responseGroupId) {
            pendingAnswer.push(msg);
          } else {
            pendingAnswer = [msg];
          }
        }
      } else if (msg.kind === 'tool_use' || msg.kind === 'tool_result' || msg.kind === 'thinking'
        || msg.kind === 'error' || msg.compact || msg.contextCleared) {
        pendingAnswer = [];
      }
    }
    if (msg.kind === 'task_status') {
      foldTaskStatus(msg, liveTasksByToolUseId, toolUseIdByTaskId, lastTaskSourceByToolUseId);
      continue;
    }

    if (msg.parentToolUseId) {
      const parentId = msg.parentToolUseId;
      let activity = liveSubagentActivity.get(parentId);
      if (!activity) {
        activity = [];
        liveSubagentActivity.set(parentId, activity);
      }

      switch (msg.kind) {
        case 'tool_use': {
          const tool: SubagentActivity = {
            kind: 'tool',
            toolId: msg.toolId,
            toolName: msg.toolName || 'Tool',
            toolInput: msg.toolInput,
            timestamp: msg.timestamp,
          };
          activity.push(tool);
          if (msg.toolId) {
            liveSubagentToolsById.set(msg.toolId, tool);
          }
          lastSubagentSourceByParent.set(parentId, msg);
          break;
        }
        case 'tool_result': {
          const tool = msg.toolId ? liveSubagentToolsById.get(msg.toolId) : undefined;
          if (tool) {
            tool.toolResult = {
              content: formatToolResultContent(msg.content ?? ''),
              isError: Boolean(msg.isError),
            };
            lastSubagentSourceByParent.set(parentId, msg);
          }
          break;
        }
        case 'text':
        case 'thinking': {
          // Assistant prose and reasoning only, matching the timeline the
          // server builds from the subagent's transcript — user-role rows
          // there are tool results and the echoed task prompt.
          if ((msg.kind === 'thinking' || msg.role === 'assistant') && msg.content?.trim()) {
            activity.push({
              kind: msg.kind === 'thinking' ? 'thinking' : 'text',
              content: msg.content,
              timestamp: msg.timestamp,
            });
            lastSubagentSourceByParent.set(parentId, msg);
          }
          break;
        }
        default:
          break;
      }
      continue;
    }

    if (msg.kind === 'tool_use' && msg.toolId) {
      toolUseIds.add(msg.toolId);
    }

    if (msg.kind === 'tool_result' && msg.toolId) {
      toolResultMap.set(msg.toolId, msg);
      // A launch acknowledgement names its task, so an `updated` event for a
      // task launched before this page loaded — which carries no tool-use id
      // and follows no `started` event here — still finds its call.
      const launchedTaskId = (msg.toolUseResult as { taskId?: unknown } | undefined)?.taskId;
      if (typeof launchedTaskId === 'string' && launchedTaskId) {
        toolUseIdByTaskId.set(launchedTaskId, msg.toolId);
      }
    }
  }

  if (turnComplete) {
    for (const block of pendingAnswer) unphasedAnswers.add(block);
  }

  // Whether any row describes a compaction at all. Used only to suppress the
  // CLI's own one-word acknowledgement, which says strictly less than the row
  // beside it — but is all there is when no such row exists.
  const hasCompactionRow = messages.some((msg) => msg.compact);
  // Summary text already folded into a compaction row: the CLI writes the
  // summary twice, once as the flagged row that carries it into the next turn
  // and once into the live stream, and only one copy is flagged.
  const foldedSummaries = new Set<string>();

  for (const msg of messages) {
    // Subagent rows were folded into their container's timeline above.
    if (msg.parentToolUseId) {
      continue;
    }

    const toolResultSource: ToolResultSource = msg.kind === 'tool_use'
      ? msg.toolResult || (msg.toolId ? toolResultMap.get(msg.toolId) : null) || null
      : null;
    const subagentActivitySource = msg.kind === 'tool_use' && msg.toolId
      ? lastSubagentSourceByParent.get(msg.toolId) ?? null
      : null;
    const taskStatusSource = msg.kind === 'tool_use' && msg.toolId
      ? lastTaskSourceByToolUseId.get(msg.toolId) ?? null
      : null;
    const cachedProjection = projectionCache.get(msg);
    const responseKind = classifyResponse(msg, unphasedAnswers.has(msg));

    // A tool-use projection must be rebuilt when a matching result arrives,
    // even though the original tool-use record itself is unchanged. The same
    // holds for a subagent container when its live timeline grows, and for a
    // background launch when a newer task event lands on it.
    if (
      cachedProjection?.toolResultSource === toolResultSource
      && cachedProjection.subagentActivitySource === subagentActivitySource
      && cachedProjection.taskStatusSource === taskStatusSource
      && cachedProjection.responseKind === responseKind
    ) {
      converted.push(...cachedProjection.messages);
      continue;
    }

    const convertedStart = converted.length;
    const sharedMetadata = {
      ...(responseKind ? { responseKind, responseId: msg.responseId ?? msg.toolId } : {}),
      displayText: msg.displayText,
      commandName: msg.commandName,
      commandMessage: msg.commandMessage,
      commandArgs: msg.commandArgs,
      isLocalCommand: msg.isLocalCommand,
      isLocalCommandStdout: msg.isLocalCommandStdout,
      isCompactSummary: msg.isCompactSummary,
      // Carried through so a rendered user bubble can address its own
      // transcript row when the user edits or forks from it.
      transcriptAnchorId: msg.transcriptAnchorId,
      isSteeredMessage: msg.isSteeredMessage,
      compact: msg.compact,
      contextCleared: msg.contextCleared,
      // Set by the provider only on an assistant reply, and only when it knows
      // which model produced it, so every other row simply carries undefined.
      model: msg.model,
    };

    if (appendCompactionRow(msg, converted, sharedMetadata, {
      hasCompactionRow,
      foldedSummaries,
    })) {
      continue;
    }

    switch (msg.kind) {
      case 'text': {
        const content = msg.content || '';
        const images = Array.isArray(msg.images) && msg.images.length > 0 ? msg.images : undefined;
        const files = Array.isArray(msg.files) && msg.files.length > 0 ? msg.files : undefined;
        if (!content.trim() && !images && !files) break;

        if (msg.role === 'user') {
          // Parse task notifications
          const taskNotif = parseTaskNotification(content);
          if (taskNotif) {
            converted.push({
              type: 'assistant',
              content: taskNotif.summary,
              timestamp: msg.timestamp,
              isTaskNotification: true,
              taskNotificationStatus: taskNotif.status,
              ...sharedMetadata,
            });
            // Render the agent's result as a normal assistant message so its
            // markdown displays correctly instead of leaking raw XML.
            if (taskNotif.result) {
              converted.push({
                type: 'assistant',
                content: formatUsageLimitText(taskNotif.result),
                timestamp: msg.timestamp,
                ...sharedMetadata,
              });
            }
          } else {
            converted.push({
              type: 'user',
              content,
              timestamp: msg.timestamp,
              images,
              files,
              ...sharedMetadata,
            });
          }
        } else {
          const text = formatUsageLimitText(content);
          converted.push({
            type: 'assistant',
            id: msg.responseId ? msg.id : undefined,
            content: text,
            timestamp: msg.timestamp,
            memoryCitations: msg.memoryCitations,
            ...sharedMetadata,
          });
        }
        break;
      }

      case 'tool_use': {
        const tr = toolResultSource;
        // A row is a subagent container when the backend attached agent
        // metadata to it. Both providers normalize to that, so no provider or
        // tool-name special-casing is needed here; the name check only covers
        // a live spawn whose metadata has not been indexed yet.
        const isSubagentContainer = Boolean(msg.subagent)
          || msg.toolName === 'Task'
          || msg.toolName === 'Agent';

        const toolResult = tr
          ? {
              content: formatToolResultContent(tr.content),
              isError: Boolean(tr.isError),
              toolUseResult: tr.toolUseResult,
            }
          : null;

        // The server-indexed timeline arrives on a history load; the live fold
        // covers the run in progress. A mid-run refresh can attach a partial
        // server timeline while newer live rows keep streaming, so the longer
        // list is the fresher one.
        const serverActivity = Array.isArray(msg.subagentTools) ? msg.subagentTools : undefined;
        const liveActivity = msg.toolId ? liveSubagentActivity.get(msg.toolId) : undefined;
        const subagentActivity = liveActivity && liveActivity.length > (serverActivity?.length ?? 0)
          ? liveActivity
          : serverActivity;
        const toolInput = msg.toolName === 'AskUserQuestion' && !msg.toolResult
          ? foldLiveQuestionAnswers(msg.toolInput, tr)
          : msg.toolInput;

        converted.push({
          type: 'assistant',
          content: '',
          timestamp: msg.timestamp,
          isToolUse: true,
          toolName: msg.toolName,
          toolInput: typeof toolInput === 'string' ? toolInput : JSON.stringify(toolInput ?? '', null, 2),
          toolId: msg.toolId,
          readAnchorId: msg.provider === 'claude' && isPlanTool(msg.toolName) ? planReadAnchorId(msg.toolId) : undefined,
          toolResult,
          toolStatus: typeof msg.status === 'string' ? msg.status : undefined,
          isSubagentContainer,
          subagent: msg.subagent,
          subagentActivity,
          workflow: msg.workflow,
          taskStatus: msg.toolId ? liveTasksByToolUseId.get(msg.toolId) : undefined,
          memoryCitations: msg.memoryCitations,
          ...sharedMetadata,
        });
        break;
      }

      case 'thinking':
        if (msg.content?.trim()) {
          converted.push({
            type: 'assistant',
            content: msg.content,
            timestamp: msg.timestamp,
            isThinking: true,
            ...sharedMetadata,
          });
        }
        break;

      case 'error':
        converted.push({
          type: 'error',
          content: msg.content || 'Unknown error',
          timestamp: msg.timestamp,
          ...sharedMetadata,
        });
        break;

      case 'task_notification':
        converted.push({
          type: 'assistant',
          content: msg.summary || 'Background task update',
          timestamp: msg.timestamp,
          isTaskNotification: true,
          taskNotificationStatus: msg.status || 'completed',
          ...sharedMetadata,
        });
        break;

      case 'stream_delta':
        if (msg.content) {
          converted.push({
            type: 'assistant',
            content: msg.content,
            timestamp: msg.timestamp,
            isStreaming: true,
            ...sharedMetadata,
          });
        }
        break;

      // stream_end, complete, status, permission_*, session_created
      // are control events — not rendered as messages
      case 'stream_end':
      case 'complete':
      case 'status':
      case 'permission_request':
      case 'permission_resolved':
      case 'permission_cancelled':
      case 'session_created':
        // Skip — these are handled by useChatRealtimeHandlers
        break;

      // Folded onto the launching tool call in the first pass.
      case 'task_status':
        break;

      // tool_result is handled via attachment to tool_use above
      case 'tool_result': {
        if (msg.toolId && toolUseIds.has(msg.toolId)) {
          break;
        }

        // A result with a toolId but no matching tool_use in the loaded set is
        // almost always a tool_use/tool_result pair split across a pagination
        // boundary (older page not loaded yet). Rendering its raw content here
        // produces an unstyled dump that "fixes itself" once the older page
        // loads; skip it and let it attach to its tool_use when that arrives.
        if (msg.toolId) {
          break;
        }

        const content = formatToolResultContent(msg.content || '');
        if (!content.trim()) {
          break;
        }

        converted.push({
          type: msg.isError ? 'error' : 'assistant',
          content,
          timestamp: msg.timestamp,
          toolId: msg.toolId,
          ...sharedMetadata,
        });
        break;
      }

      default:
        break;
    }

    projectionCache.set(msg, {
      responseKind,
      toolResultSource,
      subagentActivitySource,
      taskStatusSource,
      // One source record can produce zero, one, or two UI messages (task
      // notifications with a result produce two), so cache the whole slice.
      messages: converted.slice(convertedStart),
    });
  }

  if (pendingQuestions?.length) {
    const nativeQuestions = new Set<string>();
    let currentTurnStart = -1;
    for (let index = converted.length - 1; index >= 0; index--) {
      const row = converted[index];
      if (row.type === 'user' && !row.isSteeredMessage && !row.isLocalCommand && !row.sideQuestion) {
        currentTurnStart = index;
        break;
      }
      const text = row.responseKind === 'question' && !row.toolResult ? promptText(row.toolName, row.toolInput) : undefined;
      if (text) nativeQuestions.add(text);
    }
    for (const request of pendingQuestions) {
      if (isPlanTool(request.toolName)) {
        const plan = planText(request.input);
        const fallbackInput = JSON.stringify({ plan });
        // A permission replay can arrive before its tool row, or independently
        // of it. Match an unfinished card in this turn before filling that gap.
        let matchingIndex = -1;
        let incompleteIndex = -1;
        for (let index = converted.length - 1; index > currentTurnStart; index--) {
          const row = converted[index];
          if (!row.isToolUse || row.toolResult || row.responseKind || !isPlanTool(row.toolName)) continue;
          if (request.toolId) {
            if (row.toolId !== request.toolId) continue;
            matchingIndex = index;
            break;
          }
          const currentPlan = planText(row.toolInput);
          if (!plan || currentPlan === plan) {
            matchingIndex = index;
            break;
          }
          if (!currentPlan && incompleteIndex === -1) incompleteIndex = index;
        }
        const index = matchingIndex >= 0 ? matchingIndex : incompleteIndex;
        if (index >= 0) {
          const row = converted[index];
          converted[index] = { ...row, responseKind: 'question', responseId: request.requestId,
            toolInput: planText(row.toolInput) ? row.toolInput : fallbackInput };
        } else {
          const receivedAt = request.receivedAt ? new Date(request.receivedAt).getTime() : Number.NaN;
          const time = Number.isFinite(receivedAt) ? receivedAt : Date.now();
          const after = converted.findIndex((message) => new Date(message.timestamp).getTime() > time);
          converted.splice(after < 0 ? converted.length : after, 0, {
            type: 'assistant', content: '', timestamp: time, isToolUse: true, toolName: request.toolName,
            toolId: request.requestId, toolInput: fallbackInput, responseKind: 'question', responseId: request.requestId,
            readAnchorId: planReadAnchorId(request.toolId),
          });
        }
        continue;
      }
      const content = promptText(request.toolName, request.input);
      if (!content || nativeQuestions.has(content) || !request.receivedAt) continue;
      const time = new Date(request.receivedAt).getTime();
      if (!Number.isFinite(time)) continue;
      const row: ChatMessage = { type: 'assistant', content, timestamp: time, responseKind: 'question',
        responseId: request.requestId };
      const after = converted.findIndex((message) => new Date(message.timestamp).getTime() > time);
      converted.splice(after < 0 ? converted.length : after, 0, row);
    }
  }
  return converted;
}
