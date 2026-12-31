import { messagesRepresentSamePersistedRow } from '@/modules/chat/utils/sessionMessagePagination';
import type { NormalizedMessage } from '@/shared/types';

const LOCAL_USER_DEDUPE_WINDOW_MS = 5 * 60 * 1000;
const LOCAL_USER_DEDUPE_CLOCK_SKEW_MS = 10_000;
const LOCAL_ATTACHMENT_ONLY_DEDUPE_WINDOW_MS = 30_000;

type UserTurnFingerprint = {
  text: string;
  /** What was typed, where the provider stored the prompt as the arguments of a command (Antigravity's `/plan`). */
  commandArgs?: string;
  imageCount: number;
  fileCount: number;
};

function userTurnFingerprint(message: NormalizedMessage): UserTurnFingerprint | null {
  if (message.kind !== 'text' || message.role !== 'user') return null;

  const text = (message.content || '').trim();
  const imageCount = Array.isArray(message.images) ? message.images.length : 0;
  const fileCount = Array.isArray(message.files) ? message.files.length : 0;
  if (!text && imageCount === 0 && fileCount === 0) return null;

  // Only Antigravity rewrites an ordinary prompt as the arguments of /plan.
  const commandArgs = message.provider === 'antigravity' && message.commandName === '/plan' && !message.isLocalCommand
    ? message.commandArgs?.trim()
    : undefined;
  return { text, commandArgs, imageCount, fileCount };
}

function userTurnFingerprintsMatch(
  local: UserTurnFingerprint,
  server: UserTurnFingerprint,
): boolean {
  return (
    (local.text === server.text || local.text === server.commandArgs)
    && local.imageCount === server.imageCount
    && local.fileCount === server.fileCount
  );
}

function readMessageTime(message: NormalizedMessage): number | null {
  const time = Date.parse(message.timestamp);
  return Number.isFinite(time) ? time : null;
}

/** Where the saved rows begin that can be the copy of a message sent from here. */
function findFirstEligibleIndex(
  localMessage: NormalizedMessage,
  serverMessages: NormalizedMessage[],
): number {
  // The echo of an edited message may only be retired by a row that was not
  // in the transcript when the cut was made. Text and a time window are not
  // enough for it: a rewind that branches re-stamps every surviving turn to
  // the moment of the copy, so an earlier turn with the same words — "yes",
  // "continue", the typo being corrected — lands inside the window and would
  // retire the message the user just sent.
  if (localMessage.replacesAfterRowCount !== undefined) {
    return localMessage.replacesAfterRowCount;
  }

  const { sentAfterSavedPrompt } = localMessage;
  return sentAfterSavedPrompt
    ? serverMessages.findIndex((message) => messagesRepresentSamePersistedRow(message, sentAfterSavedPrompt)) + 1
    : 0;
}

function findServerEchoForLocalUser(
  localMessage: NormalizedMessage,
  serverMessages: NormalizedMessage[],
  claimedServerIds: Set<string>,
): NormalizedMessage | null {
  const localFingerprint = userTurnFingerprint(localMessage);
  const localTime = readMessageTime(localMessage);
  if (!localFingerprint || localTime === null) {
    return null;
  }

  const firstEligibleIndex = findFirstEligibleIndex(localMessage, serverMessages);
  const dedupeWindow = localFingerprint.text
    ? LOCAL_USER_DEDUPE_WINDOW_MS
    : LOCAL_ATTACHMENT_ONLY_DEDUPE_WINDOW_MS;
  let closestMatch: NormalizedMessage | null = null;
  let closestTimeDifference = Number.POSITIVE_INFINITY;

  for (let index = firstEligibleIndex; index < serverMessages.length; index++) {
    const serverMessage = serverMessages[index];
    if (claimedServerIds.has(serverMessage.id)) {
      continue;
    }

    const serverFingerprint = userTurnFingerprint(serverMessage);
    if (!serverFingerprint || !userTurnFingerprintsMatch(localFingerprint, serverFingerprint)) {
      continue;
    }

    const serverTime = readMessageTime(serverMessage);
    if (
      serverTime === null
      || serverTime < localTime - LOCAL_USER_DEDUPE_CLOCK_SKEW_MS
      || serverTime - localTime > dedupeWindow
    ) {
      continue;
    }

    const timeDifference = Math.abs(serverTime - localTime);
    if (timeDifference < closestTimeDifference) {
      closestMatch = serverMessage;
      closestTimeDifference = timeDifference;
    }
  }

  return closestMatch;
}

/**
 * Removes local optimistic user rows once a corresponding persisted turn is
 * available. Matches are one-to-one so repeated sends cannot claim one row.
 */
export function removeOptimisticUserEchoes(
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): NormalizedMessage[] {
  const claimedServerIds = new Set<string>();

  return realtimeMessages.filter((message) => {
    if (!message.id.startsWith('local_')) {
      return true;
    }

    const serverEcho = findServerEchoForLocalUser(message, serverMessages, claimedServerIds);
    if (!serverEcho) {
      return true;
    }

    claimedServerIds.add(serverEcho.id);
    return false;
  });
}

/** The session store recognizes execution-scoped SDK rows by their provider and ID. */
export function isCodexLiveRow(message: NormalizedMessage): boolean {
  return message.provider === 'codex' && message.id.startsWith('codex-live:');
}

function codexReplyText(message: NormalizedMessage): string | undefined {
  if (message.provider !== 'codex') return;
  if (message.kind === 'text' && message.role === 'assistant') return message.content?.trim();
  if (message.kind !== 'tool_use' || message.toolName !== 'ExitPlanMode') return;

  // History serializes the plan input while the SDK supplies an object.
  let input = message.toolInput;
  if (typeof input === 'string') {
    try {
      input = JSON.parse(input);
    } catch {
      return;
    }
  }
  if (input && typeof input === 'object' && 'plan' in input && typeof input.plan === 'string') {
    return input.plan.trim();
  }
}

type TimedReply = { id: string; time: number };

function matchRepeatedReplies(
  live: TimedReply[],
  saved: TimedReply[],
  matches: Map<string, string>,
): void {
  // Pair every occurrence on the shorter side in order. Processing latency
  // only breaks ties between possible alignments, never disqualifies a pair.
  const [short, long] = live.length <= saved.length ? [live, saved] : [saved, live];
  const cost = Array.from({ length: short.length + 1 }, () => new Float64Array(long.length + 1));
  for (let i = short.length - 1; i >= 0; i--) {
    cost[i][long.length] = Infinity;
    for (let j = long.length - 1; j >= 0; j--) {
      const distance = Math.abs(short[i].time - long[j].time);
      cost[i][j] = Math.min(cost[i][j + 1], distance + cost[i + 1][j + 1]);
    }
  }

  let i = 0;
  for (let j = 0; i < short.length && j < long.length; j++) {
    const distance = Math.abs(short[i].time - long[j].time);
    if (cost[i][j] !== distance + cost[i + 1][j + 1]) continue;
    if (short === live) matches.set(short[i].id, long[j].id);
    else matches.set(long[j].id, short[i].id);
    i++;
  }
}

/**
 * The session store uses each live ID's matched saved ID to hide an echo and to
 * retire it if history later removes its saved response. Codex exec uses its
 * own IDs, so match one-to-one by kind and content within a single turn.
 */
export function matchCodexAssistantEchoes(
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): Map<string, string> {
  const matches = new Map<string, string>();
  if (!realtimeMessages.some(isCodexLiveRow)) {
    return matches;
  }

  const messages = [
    ...serverMessages.map((message) => ({ message, time: readMessageTime(message), saved: true })),
    ...realtimeMessages.map((message) => ({ message, time: readMessageTime(message), saved: false })),
  ];
  messages.sort((a, b) => (a.time ?? 0) - (b.time ?? 0));

  const repliesByTurnAndText = new Map<string, { saved: TimedReply[]; live: TimedReply[] }>();
  const savedIds = new Set<string>();
  let turn = 0;
  for (const { message, time, saved } of messages) {
    if (message.kind === 'text' && message.role === 'user') {
      turn++;
      continue;
    }
    if (time === null || (!saved && !isCodexLiveRow(message))) continue;

    const text = codexReplyText(message);
    if (!text || (saved && savedIds.has(message.id))) continue;

    const key = JSON.stringify([turn, message.kind, text]);
    let group = repliesByTurnAndText.get(key);
    if (!group) {
      group = { saved: [], live: [] };
      repliesByTurnAndText.set(key, group);
    }
    if (saved) savedIds.add(message.id);
    (saved ? group.saved : group.live).push({ id: message.id, time });
  }

  for (const { live, saved } of repliesByTurnAndText.values()) {
    if (live.length > 0 && saved.length > 0) matchRepeatedReplies(live, saved, matches);
  }
  return matches;
}
