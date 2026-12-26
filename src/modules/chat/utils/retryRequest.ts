import type { ChatAttachment, ChatImage, ChatMessage } from '@/shared/types';

/**
 * Used by ChatInterface's Retry: whether `message` is the newest request of
 * the conversation, which Retry replaces in place. A `/btw` question is drawn
 * as a user row too, but it is no turn of the conversation, so it is skipped.
 */
export function isLastUserRequest(messages: ChatMessage[], message: ChatMessage): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const candidate = messages[index];
    if (candidate.type !== 'user' || candidate.sideQuestion) continue;
    return candidate === message
      || Boolean(message.transcriptAnchorId && candidate.transcriptAnchorId === message.transcriptAnchorId);
  }
  return false;
}

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp',
};

/** The file behind an image the history holds as a data URL, or null when it is not one. */
function embeddedImageToFile(image: ChatImage, index: number): File | null {
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(image.data ?? '');
  if (!match) return null;
  try {
    const bytes = Uint8Array.from(atob(match[2]), (character) => character.charCodeAt(0));
    return new File([bytes], image.name ?? `image-${index + 1}.${EXTENSIONS[match[1]] ?? 'png'}`, { type: match[1] });
  } catch {
    return null;
  }
}

/**
 * Used by the composer's Retry: the message's attachments as the server takes
 * them, by stored path. Claude's history embeds images instead of naming the
 * stored file, so those are uploaded again first. Rejects when one cannot be
 * recovered: the request must not go out without it.
 */
export async function restoreMessageAttachments(
  message: ChatMessage,
  upload: (files: File[]) => Promise<unknown[]>,
): Promise<ChatAttachment[]> {
  const attachments: ChatImage[] = [...(message.images ?? []), ...(message.files ?? [])];
  const missing = attachments.filter((attachment) => !attachment.path);
  if (missing.length === 0) return attachments;
  const files = missing.map(embeddedImageToFile);
  if (files.some((file) => file === null)) {
    throw new Error('An attachment of this message could not be read from the history.');
  }
  const uploaded = await upload(files as File[]) as ChatAttachment[];
  return attachments.map((attachment) => (attachment.path ? attachment : uploaded[missing.indexOf(attachment)]));
}
