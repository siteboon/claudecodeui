import { useCallback, useRef, useState } from 'react';

import type { UploadProgressHandler } from '@/shared/api';
import type { AttachmentUploadProgress } from '@/shared/types';

const NO_UPLOADS: ReadonlyMap<string | null, AttachmentUploadProgress> = new Map();

/**
 * Used by useChatComposerState for the composer's upload bar: the bytes sent
 * so far while a send from the open chat uploads its attachments, or null when
 * nothing shows. `scope` is the draft scope of that chat. An upload keeps the
 * scope it started in, as the composer stays mounted when another chat is
 * opened. Within a chat the bar belongs to the newest upload: an older one
 * reporting bytes or finishing leaves it alone.
 */
export function useAttachmentUploadProgress(scope: string | null, minBytes: number) {
  const [uploads, setUploads] = useState(NO_UPLOADS);
  const ownersRef = useRef(new Map<string | null, symbol>());
  const track = useCallback(<T,>(
    totalBytes: number,
    start: (onProgress?: UploadProgressHandler) => Promise<T>,
  ): Promise<T> => {
    // A small upload is over before a bar could be read; it would only flash.
    if (totalBytes < minBytes) return start();
    const owners = ownersRef.current;
    const owner = Symbol('attachment-upload');
    const show = (progress: AttachmentUploadProgress) => setUploads((previous) => new Map(previous).set(scope, progress));
    owners.set(scope, owner);
    show({ sent: 0, total: totalBytes });
    return start((sent, total) => {
      if (owners.get(scope) === owner) show({ sent, total });
    }).finally(() => {
      if (owners.get(scope) !== owner) return;
      owners.delete(scope);
      setUploads((previous) => {
        const next = new Map(previous);
        next.delete(scope);
        return next;
      });
    });
  }, [minBytes, scope]);
  return { progress: uploads.get(scope) ?? null, track };
}
