import { messagesRepresentSamePersistedRow } from '@/modules/chat/utils/sessionMessagePagination';
import type { NormalizedMessage } from '@/shared/types';

const LOCAL_USER_DEDUPE_WINDOW_MS = 5 * 60 * 1000;
const LOCAL_USER_DEDUPE_CLOCK_SKEW_MS = 10_000;
const LOCAL_ATTACHMENT_ONLY_DEDUPE_WINDOW_MS = 30_000;

type UserTurnFingerprint = {
  text: string;
  /** What was typed, where the provider stored the prompt as the arguments of a command (Antigravity's `/plan`). */
  commandArgs?: string;
  imagePaths: string[];
  filePaths: string[];
};

/** The attachments' stored paths; an image the transcript embeds has none and reads as ''. */
function attachmentPaths(attachments: unknown): string[] {
  return Array.isArray(attachments)
    ? attachments.map((attachment: { path?: unknown } | null) => (
      typeof attachment?.path === 'string' ? attachment.path.replace(/\\/g, '/') : ''
    ))
    : [];
}

function userTurnFingerprint(message: NormalizedMessage): UserTurnFingerprint | null {
  if (message.kind !== 'text' || message.role !== 'user') return null;

  const text = (message.content || '').trim();
  const imagePaths = attachmentPaths(message.images);
  const filePaths = attachmentPaths(message.files);
  if (!text && imagePaths.length === 0 && filePaths.length === 0) return null;

  // Only Antigravity rewrites an ordinary prompt as the arguments of /plan.
  const commandArgs = message.provider === 'antigravity' && message.commandName === '/plan' && !message.isLocalCommand
    ? message.commandArgs?.trim()
    : undefined;
  return { text, commandArgs, imagePaths, filePaths };
}

/**
 * Same text and as many images and files. An image too large to travel inside
 * the message is sent by path and comes back from the transcript as a file, so
 * a saved file with the path of one of the sent images counts as that image.
 * Files are compared by path where both sides know it: with that rule a photo
 * could otherwise stand in for a different file sent with the same words.
 */
function userTurnFingerprintsMatch(
  local: UserTurnFingerprint,
  server: UserTurnFingerprint,
): boolean {
  const sentImages = local.imagePaths.filter(Boolean);
  let imagesSavedAsFiles = 0;
  const savedFiles: string[] = [];
  for (const filePath of server.filePaths) {
    const index = local.filePaths.includes(filePath) ? -1 : sentImages.indexOf(filePath);
    if (index < 0) {
      savedFiles.push(filePath);
      continue;
    }
    sentImages.splice(index, 1);
    imagesSavedAsFiles += 1;
  }
  return (
    (local.text === server.text || local.text === server.commandArgs)
    && local.imagePaths.length === server.imagePaths.length + imagesSavedAsFiles
    && local.filePaths.length === savedFiles.length
    && (savedFiles.includes('') || local.filePaths.every((filePath) => !filePath || savedFiles.includes(filePath)))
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
