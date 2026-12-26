import { useCallback, useRef, useState } from 'react';

import type { UploadProgressHandler } from '@/shared/api';
import type { AttachmentUploadProgress } from '@/shared/types';

/**
 * Used by useChatComposerState for the composer's upload bar: the bytes sent
 * so far while a send uploads its attachments, or null when nothing shows.
 * Two sends can upload at once (one per chat), and the bar belongs to the
 * newest: an older upload reporting bytes or finishing leaves it alone.
 */
export function useAttachmentUploadProgress(minBytes: number) {
  const [progress, setProgress] = useState<AttachmentUploadProgress | null>(null);
  const ownerRef = useRef<symbol | null>(null);
  const track = useCallback(<T,>(
    totalBytes: number,
    start: (onProgress?: UploadProgressHandler) => Promise<T>,
  ): Promise<T> => {
    // A small upload is over before a bar could be read; it would only flash.
    if (totalBytes < minBytes) return start();
    const owner = Symbol('attachment-upload');
    ownerRef.current = owner;
    setProgress({ sent: 0, total: totalBytes });
    return start((sent, total) => {
      if (ownerRef.current === owner) setProgress({ sent, total });
    }).finally(() => {
      if (ownerRef.current !== owner) return;
      ownerRef.current = null;
      setProgress(null);
    });
  }, [minBytes]);
  return { progress, track };
}
