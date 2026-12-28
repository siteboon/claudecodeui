import type { ChatMessage, ToolGroupItem } from '@/shared/types';
import { getToolConfig } from '@/modules/chat/tools/configs/toolConfigs';
import { LOCAL_USER_DEDUPE_WINDOW_MS } from '@/modules/chat/utils/sessionMessageReconciliation';
import { MCP_ELICITATION_TOOL_NAME } from '@/shared/constants';

export const TOOL_GROUP_THRESHOLD = 2;

/** How many of a group's tool inputs the collapsed summary line spells out. */
const PREVIEWED_TOOL_COUNT = 2;


export type MessageListItem = ChatMessage | ToolGroupItem;

/** A run of consecutive tool rows, already narrowed to the ones that can group. */
type GroupableToolRun = (ChatMessage & { toolName: string })[];

type CachedToolGroup = {
  /** The exact run the group was built from; reused only while every row keeps its identity. */
  run: GroupableToolRun;
  /** Hidden reasoning both joins runs and changes what the preview names, so it is part of the key. */
  showThinking: boolean;
  group: ToolGroupItem;
};

// Chat rows keep their identity across a stream tick (useChatMessages' own
// projection cache), but grouping re-runs on every tick over a fresh array.
// Without this cache each collapsed run gets a brand-new group object, so
// `memo(ToolGroupContainer)` cannot bail and every group on screen re-renders
// ~10 times a second while only the streaming row actually changed. Keyed
// weakly on the run's first row so entries disappear with the rows themselves.
const toolGroupCache = new WeakMap<ChatMessage, CachedToolGroup>();

function isSameRun(cachedRun: GroupableToolRun, run: GroupableToolRun): boolean {
  return cachedRun.length === run.length
    && cachedRun.every((message, index) => message === run[index]);
}

/** The group object for a run, reused unchanged while the run's rows are unchanged. */
function getToolGroup(run: GroupableToolRun, showThinking: boolean): ToolGroupItem {
  const first = run[0];
  const cached = toolGroupCache.get(first);
  if (cached && cached.showThinking === showThinking && isSameRun(cached.run, run)) {
    return cached.group;
  }

  const group: ToolGroupItem = {
    _isGroup: true,
    toolName: first.toolName,
    messages: run,
    timestamp: first.timestamp,
    preview: buildGroupPreview(run),
  };
  toolGroupCache.set(first, { run, showThinking, group });
  return group;
}

export function isToolGroupItem(item: MessageListItem): item is ToolGroupItem {
  return '_isGroup' in item && (item as ToolGroupItem)._isGroup === true;
}

// An agent's or a workflow's row is its whole card — status, timeline, result —
// so it never folds into a collapsed run with its neighbours.
function isGroupableToolMessage(message: ChatMessage): message is ChatMessage & { toolName: string } {
  return Boolean(message.isToolUse && message.toolName && !message.isSubagentContainer && message.toolName !== 'Workflow');
}

// Messages that render nothing (e.g. reasoning hidden when showThinking is off)
// shouldn't split an otherwise-continuous run of the same tool — providers like
// Codex interleave hidden reasoning between consecutive tool calls.
function rendersNothing(message: ChatMessage, showThinking: boolean): boolean {
  return Boolean(message.isThinking && !showThinking);
}

function parseToolInput(toolInput: unknown): unknown {
  if (typeof toolInput !== 'string') {
    return toolInput;
  }

  try {
    return JSON.parse(toolInput);
  } catch {
    return toolInput;
  }
}

function getToolInputPreview(message: ChatMessage): string {
  const config = getToolConfig(message.toolName || 'UnknownTool').input;
  const parsedInput = parseToolInput(message.toolInput);
  const title = typeof config.title === 'function' ? config.title(parsedInput) : config.title;
  const value = config.getValue?.(parsedInput);

  return String(value || title || message.displayText || message.content || '').trim();
}

/**
 * Builds the collapsed group's summary line.
 *
 * Computed here rather than in the component so it happens once per grouping
 * pass instead of once per group render, and skipped entirely for runs the tool
 * group cache above can reuse — a run's preview depends on the whole run, which
 * is exactly what that cache compares.
 */
function buildGroupPreview(messages: ChatMessage[]): string {
  const named = messages
    .slice(0, PREVIEWED_TOOL_COUNT)
    .map(getToolInputPreview)
    .filter(Boolean);

  const previewText = named.join(', ');
  // Subtracted from the previews actually printed, not from the two slots the
  // line reserves, so that named + extraCount === messages.length for every
  // input. A tool whose input yields no text — a Read with no file_path, an
  // input still arriving as partial JSON — is genuinely not named, so it
  // belongs in the remainder. Counting slots instead makes a group of three
  // whose first preview is empty render "/b.ts, +1 more" beside an x3 badge.
  const extraCount = messages.length - named.length;

  if (!previewText) {
    return extraCount > 0 ? `+${extraCount} more` : '';
  }

  return extraCount > 0 ? `${previewText}, +${extraCount} more` : previewText;
}

export function groupConsecutiveTools(
  messages: ChatMessage[],
  showThinking: boolean = true,
): MessageListItem[] {
  const items: MessageListItem[] = [];
  let index = 0;

  while (index < messages.length) {
    const message = messages[index];

    if (!isGroupableToolMessage(message)) {
      items.push(message);
      index += 1;
      continue;
    }

    const run: GroupableToolRun = [message];
    let nextIndex = index + 1;

    while (nextIndex < messages.length) {
      const candidate = messages[nextIndex];

      // Skip invisible interleaved messages so they don't break the run.
      if (rendersNothing(candidate, showThinking)) {
        nextIndex += 1;
        continue;
      }

      if (isGroupableToolMessage(candidate) && candidate.toolName === message.toolName) {
        run.push(candidate);
        nextIndex += 1;
        continue;
      }

      break;
    }

    if (run.length >= TOOL_GROUP_THRESHOLD) {
      items.push(getToolGroup(run, showThinking));
    } else {
      items.push(...run);
    }

    index = nextIndex;
  }

  return items;
}

// These cards carry decisions or independently changing status. They stay in
// the main conversation and also end the surrounding run of progress updates.
const STANDALONE_TOOLS = new Set(['AskUserQuestion', MCP_ELICITATION_TOOL_NAME, 'ExitPlanMode', 'exit_plan_mode', 'Workflow']);

function isActivityBoundary(message: ChatMessage): boolean {
  return (message.type !== 'assistant' && !message.isToolUse)
    || Boolean(message.sideQuestion || message.isTaskNotification || message.isTaskNotificationResult
      || message.isSubagentContainer
      || message.taskStatus || message.compact || message.contextCleared || message.isCompactSummary
      || message.isLocalCommand || message.isLocalCommandStdout || message.commandName
      || message.toolResult?.isError || message.toolStatus === 'failed'
      || (message.toolName && STANDALONE_TOOLS.has(message.toolName)));
}

/** A prompt the user sent, which starts a turn (side questions and task reports don't). */
function startsTurn(message: ChatMessage): boolean {
  return message.type === 'user' && !message.sideQuestion && !message.isTaskNotification;
}

const timeOf = (message: ChatMessage): number => new Date(message.timestamp).getTime();

/**
 * What `locateLiveTurn`'s caller carries between renders: the prompt that
 * started the run in progress or, when it was not among the loaded messages
 * from the start (a long run opened midway), the time of the oldest message
 * that was.
 */
export type LiveTurnAnchor =
  | { prompt: ChatMessage }
  | { prompt: null; oldestLoaded: number };

/**
 * Finds a prompt again after its row was replaced: an optimistic echo by the
 * saved message, or a saved message by a newly fetched copy. The words are the
 * same either way, and the time is close: an echo is only retired by a saved
 * message within the same window.
 */
function findReplacedPrompt(messages: ChatMessage[], prompts: number[], prompt: ChatMessage): number | undefined {
  const text = String(prompt.content ?? '').trim();
  const distanceTo = (index: number) => Math.abs(timeOf(messages[index]) - timeOf(prompt));
  return prompts
    .filter((index) => String(messages[index].content ?? '').trim() === text
      && distanceTo(index) <= LOCAL_USER_DEDUPE_WINDOW_MS)
    .sort((left, right) => distanceTo(left) - distanceTo(right))[0];
}

/**
 * Finds where the run in progress starts: the row after the prompt that began it.
 *
 * Messages steered into a running turn arrive as prompts too, so the start
 * can't be re-read as "the last prompt" on every render. The first call (no
 * `previous`) takes the last prompt; later calls keep that one.
 *
 * When the run's prompt is not loaded, everything that is belongs to the run
 * (start 0), and a prompt that arrives later was steered into it. If the prompt
 * was never seen, only one from before the oldest loaded message, on a page
 * loaded since, can be it.
 *
 * Pass every loaded message, not the rendered window: a prompt that merely
 * scrolled out of the window still marks the start.
 */
export function locateLiveTurn(
  messages: ChatMessage[],
  previous: LiveTurnAnchor | null,
): { start: number; anchor: LiveTurnAnchor | null } {
  // An empty transcript is still loading and says nothing about the run.
  if (!messages.length) return { start: 0, anchor: previous };

  const prompts: number[] = [];
  messages.forEach((message, index) => {
    if (startsTurn(message)) prompts.push(index);
  });

  let index: number | undefined;
  if (!previous) {
    index = prompts.at(-1);
  } else if (previous.prompt) {
    const known = messages.indexOf(previous.prompt);
    index = known >= 0 ? known : findReplacedPrompt(messages, prompts, previous.prompt);
  } else {
    const { oldestLoaded } = previous;
    index = prompts.filter((promptIndex) => timeOf(messages[promptIndex]) < oldestLoaded).at(-1);
  }

  if (index === undefined) {
    return { start: 0, anchor: previous ?? { prompt: null, oldestLoaded: timeOf(messages[0]) } };
  }
  const prompt = messages[index];
  return { start: index + 1, anchor: previous?.prompt === prompt ? previous : { prompt } };
}

/**
 * Compacts the on-screen transcript. Providers don't always mark final text:
 * retain the latest contiguous reply in each run, including when tools follow
 * it. Earlier prose separated from it by tools or reasoning is progress.
 * An array is a mixed activity group; opening it shows the individual steps.
 *
 * Rows from `liveFrom` on (the run in progress, see `locateLiveTurn`) are left
 * as they always were, only same-tool runs grouped, so thinking and tool calls
 * stay in view as they stream; they fold once the run completes. The last
 * turn of the transcript ending in activity rather than a reply was cut off
 * (stopped, or it failed): what it was doing then stays in view until the
 * next prompt.
 */
export function groupTranscriptActivity(
  messages: ChatMessage[],
  showThinking: boolean,
  liveFrom?: number,
): (MessageListItem | ChatMessage[])[] {
  if (liveFrom !== undefined) {
    return [
      ...groupTranscriptActivity(messages.slice(0, liveFrom), showThinking),
      ...groupConsecutiveTools(messages.slice(liveFrom), showThinking),
    ];
  }

  const items: (MessageListItem | ChatMessage[])[] = [];
  let run: ChatMessage[] = [];
  let replyStart = 0;
  let replyEnd = 0;

  function appendActivity(steps: ChatMessage[]) {
    if (!steps.length) return;
    // A single row or an existing same-tool group already takes just one row.
    const first = steps[0];
    if (steps.length === 1) {
      items.push(first);
    } else if (steps.every((step): step is ChatMessage & { toolName: string } =>
      isGroupableToolMessage(step) && step.toolName === first.toolName)) {
      items.push(getToolGroup(steps, showThinking));
    } else {
      items.push(steps);
    }
  }

  function flush(endOfTranscript = false) {
    appendActivity(run.slice(0, replyStart));
    for (let i = replyStart; i < replyEnd; i++) items.push(run[i]);
    if (endOfTranscript) {
      items.push(...groupConsecutiveTools(run.slice(replyEnd), showThinking));
    } else {
      appendActivity(run.slice(replyEnd));
    }
    run = [];
    replyStart = 0;
    replyEnd = 0;
  }

  for (const message of messages) {
    if (rendersNothing(message, showThinking)) continue;
    if (isActivityBoundary(message)) {
      flush();
      items.push(message);
      continue;
    }
    if (!message.isToolUse && !message.isThinking) {
      if (replyEnd !== run.length) replyStart = run.length;
      replyEnd = run.length + 1;
    }
    run.push(message);
  }
  flush(true);
  return items;
}
