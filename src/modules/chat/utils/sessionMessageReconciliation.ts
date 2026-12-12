import type { NormalizedMessage } from '@/shared/types';

const LOCAL_USER_DEDUPE_WINDOW_MS = 5 * 60 * 1000;
const LOCAL_USER_DEDUPE_CLOCK_SKEW_MS = 10_000;
const LOCAL_ATTACHMENT_ONLY_DEDUPE_WINDOW_MS = 30_000;

type UserTurnFingerprint = {
  text: string;
  imageCount: number;
  fileCount: number;
};

function userTurnFingerprint(message: NormalizedMessage): UserTurnFingerprint | null {
  if (message.kind !== 'text' || message.role !== 'user') return null;

  const text = (message.content || '').trim();
  const imageCount = Array.isArray(message.images) ? message.images.length : 0;
  const fileCount = Array.isArray(message.files) ? message.files.length : 0;
  if (!text && imageCount === 0 && fileCount === 0) return null;

  return { text, imageCount, fileCount };
}

function userTurnFingerprintsMatch(
  local: UserTurnFingerprint,
  server: UserTurnFingerprint,
): boolean {
  return (
    local.text === server.text
    && local.imageCount === server.imageCount
    && local.fileCount === server.fileCount
  );
}

function readMessageTime(message: NormalizedMessage): number | null {
  const time = Date.parse(message.timestamp);
  return Number.isFinite(time) ? time : null;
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

  // The echo of an edited message may only be retired by a row that was not
  // in the transcript when the cut was made. Text and a time window are not
  // enough for it: a rewind that branches re-stamps every surviving turn to
  // the moment of the copy, so an earlier turn with the same words — "yes",
  // "continue", the typo being corrected — lands inside the window and would
  // retire the message the user just sent.
  const firstEligibleIndex = localMessage.replacesAfterRowCount ?? 0;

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

// The saved event and the SDK frame are stamped on the same host. A short
// window keeps text-only SDK IDs from borrowing older occurrences of a reply.
const CODEX_ASSISTANT_ECHO_WINDOW_MS = 5_000;

export function isCodexLiveRow(message: NormalizedMessage): boolean {
  return message.provider === 'codex' && message.id.startsWith('codex-live:');
}

function isCodexAssistantText(message: NormalizedMessage): boolean {
  return message.provider === 'codex' && message.kind === 'text' && message.role === 'assistant';
}

type TimedReply = { id: string; time: number };

function matchRepeatedReplies(
  live: TimedReply[],
  saved: TimedReply[],
  matches: Map<string, string>,
): void {
  // Score ordered pairs by count first, then by total timestamp distance.
  // One additional pair outweighs every possible distance penalty.
  const pairWeight = (Math.min(live.length, saved.length) + 1) * CODEX_ASSISTANT_ECHO_WINDOW_MS;
  const best = Array.from({ length: live.length + 1 }, () => new Float64Array(saved.length + 1));

  for (let i = live.length - 1; i >= 0; i--) {
    for (let j = saved.length - 1; j >= 0; j--) {
      const distance = Math.abs(live[i].time - saved[j].time);
      const skip = Math.max(best[i + 1][j], best[i][j + 1]);
      best[i][j] = distance <= CODEX_ASSISTANT_ECHO_WINDOW_MS
        ? Math.max(skip, pairWeight - distance + best[i + 1][j + 1])
        : skip;
    }
  }

  let i = 0;
  let j = 0;
  while (i < live.length && j < saved.length) {
    const distance = Math.abs(live[i].time - saved[j].time);
    if (
      distance <= CODEX_ASSISTANT_ECHO_WINDOW_MS
      && best[i][j] === pairWeight - distance + best[i + 1][j + 1]
    ) {
      matches.set(live[i].id, saved[j].id);
      i++;
      j++;
    } else if (best[i][j] === best[i + 1][j]) {
      i++;
    } else {
      j++;
    }
  }
}

/**
 * The session store uses each live ID's matched saved ID to hide an echo and to
 * retire it if history later removes its saved response. Codex exec uses its
 * own IDs, so match one-to-one by text within a single turn and a short window.
 */
export function matchCodexAssistantEchoes(
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): Map<string, string> {
  const matches = new Map<string, string>();
  if (!realtimeMessages.some((message) => isCodexLiveRow(message) && isCodexAssistantText(message))) {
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
    if (time === null || !isCodexAssistantText(message) || (!saved && !isCodexLiveRow(message))) continue;

    const text = (message.content || '').trim();
    if (!text || (saved && savedIds.has(message.id))) continue;

    const key = JSON.stringify([turn, text]);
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
