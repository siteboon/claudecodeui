import { useMemo } from 'react';

import type { ChatMessage } from '@/shared/types';
import { useStepPreviewProjectId } from '@/modules/chat/context/MarkdownWorkspaceContext';
import { ImageStrip } from '@/modules/chat/transcript/ReferencedImages';
import { MediaCards } from '@/modules/chat/transcript/ReferencedMedia';
import { findStepFiles } from '@/modules/chat/utils/referencedImages';

/**
 * Small thumbnails and media cards for what the agent looked at on its way to
 * the answer: files its thinking names, images it opened, screenshots it took.
 * Rendered under a thinking block or tool row by MessageComponent and under a
 * collapsed run of tools by ToolGroupContainer, outside the collapse, since a
 * picture behind two taps is no preview. The "in thinking and steps" quick
 * setting turns it on.
 */
export default function StepPreviews({ messages }: { messages: ChatMessage[] }) {
  const projectId = useStepPreviewProjectId();
  const { images, media } = useMemo(
    () => (projectId ? findStepFiles(messages) : { images: [], media: [] }),
    [messages, projectId],
  );

  if (!projectId) {
    return null;
  }
  return (
    <>
      {images.length > 0 && <ImageStrip paths={images} projectId={projectId} small />}
      {media.length > 0 && <MediaCards items={media} projectId={projectId} />}
    </>
  );
}
