import type { ChatMessage } from '@/shared/types';

const toMessageKeyPart = (value: unknown): string | null => {
  if (typeof value !== 'string' && typeof value !== 'number') {
    return null;
  }

  const normalized = String(value).trim();
  return normalized.length > 0 ? normalized : null;
};

export const getIntrinsicMessageKey = (message: ChatMessage): string | null => {
  const candidates = [
    message.id,
    message.messageId,
    message.toolId,
    message.toolCallId,
    message.blobId,
    message.rowid,
    message.sequence,
  ];

  for (const candidate of candidates) {
    const keyPart = toMessageKeyPart(candidate);
    if (keyPart) {
      return `message-${message.type}-${keyPart}`;
    }
  }

  const timestamp = new Date(message.timestamp).getTime();
  if (!Number.isFinite(timestamp)) {
    return null;
  }

  const contentPreview = typeof message.content === 'string' ? message.content.slice(0, 48) : '';
  const toolName = typeof message.toolName === 'string' ? message.toolName : '';
  return `message-${message.type}-${timestamp}-${toolName}-${contentPreview}`;
};

/** Uses the complete projected order to disambiguate repeated intrinsic keys across visible windows. */
export function getMessageKeys(messages: ChatMessage[]): WeakMap<ChatMessage, string> {
  const keys = new WeakMap<ChatMessage, string>();
  const occurrences = new Map<string | null, number>();
  for (const message of messages) {
    const intrinsicKey = getIntrinsicMessageKey(message);
    const occurrence = occurrences.get(intrinsicKey) ?? 0;
    occurrences.set(intrinsicKey, occurrence + 1);
    keys.set(message, JSON.stringify([intrinsicKey, occurrence]));
  }
  return keys;
}
