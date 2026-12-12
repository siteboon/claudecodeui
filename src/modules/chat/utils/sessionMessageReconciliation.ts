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

/**
 * Gives assistant rows to the persisted response ID whenever possible. Codex
 * exec emits its own execution-scoped IDs, so pair those rows one-to-one with
 * saved copies near the same time in the same turn.
 */
export function removeCodexAssistantEchoes(
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): NormalizedMessage[] {
  const live = realtimeMessages.filter((message) => isCodexLiveRow(message) && isCodexAssistantText(message));
  if (live.length === 0) return realtimeMessages;

  const messages = [
    ...serverMessages.map((message) => ({ message, saved: true })),
    ...realtimeMessages.map((message) => ({ message, saved: false })),
  ];
  messages.sort((a, b) => (readMessageTime(a.message) ?? 0) - (readMessageTime(b.message) ?? 0));

  const savedByTurnAndText = new Map<string, NormalizedMessage[]>();
  const liveKeys = new Map<string, string>();
  let turn = 0;
  for (const { message, saved } of messages) {
    if (message.kind === 'text' && message.role === 'user') {
      turn++;
    } else if (isCodexAssistantText(message)) {
      const text = (message.content || '').trim();
      if (!text) continue;
      const key = JSON.stringify([turn, text]);
      if (saved) {
        const candidates = savedByTurnAndText.get(key);
        if (candidates) candidates.push(message);
        else savedByTurnAndText.set(key, [message]);
      } else {
        liveKeys.set(message.id, key);
      }
    }
  }

  const matchedLiveIds = new Set<string>();
  const claimedServerIds = new Set<string>();
  for (const message of live) {
    const timestamp = readMessageTime(message);
    const key = liveKeys.get(message.id);
    if (timestamp === null || key === undefined) continue;

    const candidates = savedByTurnAndText.get(key) ?? [];
    let closest: NormalizedMessage | undefined;
    let closestDistance = Number.POSITIVE_INFINITY;
    for (const candidate of candidates) {
      const candidateTime = readMessageTime(candidate);
      if (candidateTime === null || claimedServerIds.has(candidate.id)) continue;
      const distance = Math.abs(timestamp - candidateTime);
      if (distance <= CODEX_ASSISTANT_ECHO_WINDOW_MS && distance < closestDistance) {
        closest = candidate;
        closestDistance = distance;
      }
    }

    if (closest) {
      claimedServerIds.add(closest.id);
      matchedLiveIds.add(message.id);
    }
  }

  return realtimeMessages.filter((message) => !matchedLiveIds.has(message.id));
}
