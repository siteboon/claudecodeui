import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AudioLines, FileText, Film, Loader2 } from 'lucide-react';

import { api } from '@/shared/api';
import { usePaletteOps } from '@/modules/command-palette';
import { useImagePreviewProjectId } from '@/modules/chat/context/MarkdownWorkspaceContext';
import { findReferencedMedia } from '@/modules/chat/utils/referencedImages';

type MediaItem = ReturnType<typeof findReferencedMedia>[number];

const ICONS = { video: Film, audio: AudioLines, pdf: FileText };

const fileNameOf = (path: string): string => path.split(/[\\/]/).pop() || path;

/** Whether the file is there, null until known. Asks for it and hangs up after the headers. */
function useFileExists(projectId: string, path: string): boolean | null {
  const [exists, setExists] = useState<boolean | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    api.readFileBlob(projectId, path, { signal: controller.signal })
      .then((response: Response) => {
        setExists(response.ok);
        controller.abort();
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setExists(false);
        }
      });
    return () => controller.abort();
  }, [path, projectId]);
  return exists;
}

/**
 * One recording or document. It is not downloaded until it is tapped: a video
 * can be gigabytes, and the reader may only be scrolling past. Then the player
 * takes the card's place; a PDF opens in the file viewer.
 */
function MediaCard({ item, projectId }: { item: MediaItem; projectId: string }) {
  const { t } = useTranslation();
  const { openFileInEditor } = usePaletteOps();
  const exists = useFileExists(projectId, item.path);
  const [state, setState] = useState<'idle' | 'loading' | 'failed'>('idle');
  const [src, setSrc] = useState<string | null>(null);
  const downloadRef = useRef<AbortController | null>(null);

  useEffect(() => () => downloadRef.current?.abort(), []);
  useEffect(() => () => {
    if (src) {
      URL.revokeObjectURL(src);
    }
  }, [src]);

  const name = fileNameOf(item.path);

  const load = async () => {
    const controller = new AbortController();
    downloadRef.current = controller;
    setState('loading');
    try {
      // The route needs the auth header, which a media element cannot send. A
      // blob also lets it seek.
      const response: Response = await api.readFileBlob(projectId, item.path, { signal: controller.signal });
      if (!response.ok) {
        throw new Error(`Request failed with status ${response.status}`);
      }
      const blob = await response.blob();
      if (!controller.signal.aborted) {
        setSrc(URL.createObjectURL(blob));
        setState('idle');
      }
    } catch {
      if (!controller.signal.aborted) {
        setState('failed');
      }
    }
  };

  // As tall as the card, so the answer does not push the end of the chat away.
  if (exists === null) {
    return <div className="h-11 w-40 animate-pulse rounded-xl border border-border/50 bg-muted" />;
  }
  if (!exists) {
    return null;
  }

  const onMediaError = () => {
    setSrc(null);
    setState('failed');
  };
  if (src && item.kind === 'video') {
    return <video src={src} controls autoPlay playsInline title={item.path} onError={onMediaError} className="max-h-80 max-w-full rounded-xl border border-border/50 bg-black" />;
  }
  if (src) {
    return <audio src={src} controls autoPlay title={item.path} onError={onMediaError} className="w-full max-w-md" />;
  }

  const Icon = state === 'loading' ? Loader2 : ICONS[item.kind];
  return (
    <button
      type="button"
      disabled={state === 'loading'}
      onClick={() => (item.kind === 'pdf' ? openFileInEditor(item.path) : void load())}
      aria-label={t(item.kind === 'pdf' ? 'chat:misc.openDocument' : 'chat:misc.playMedia', { name })}
      title={item.path}
      className="flex min-h-11 max-w-full items-center gap-2 rounded-xl border border-border/50 bg-muted/50 px-3 py-2 text-sm text-foreground shadow-sm hover:bg-muted focus:outline-none focus:ring-2 focus:ring-primary/60"
    >
      <Icon className={`h-5 w-5 shrink-0 text-muted-foreground ${state === 'loading' ? 'animate-spin' : ''}`} aria-hidden="true" />
      <span className="truncate">{state === 'failed' ? t('chat:misc.mediaLoadFailed', { name }) : name}</span>
    </button>
  );
}

/** The cards side by side. Shared by the replies here and the steps in StepPreviews. */
export function MediaCards({ items, projectId }: { items: MediaItem[]; projectId: string }) {
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 empty:hidden" data-testid="referenced-media">
      {items.map((item) => <MediaCard key={item.path} item={item} projectId={projectId} />)}
    </div>
  );
}

/**
 * Cards for the videos, audio files and PDFs an assistant reply names, under
 * the reply. Rendered by chat's MessageComponent next to ReferencedImages and
 * governed by the same quick setting.
 */
export default function ReferencedMedia({ content }: { content: string }) {
  const projectId = useImagePreviewProjectId();
  const items = useMemo(() => (projectId ? findReferencedMedia(content) : []), [content, projectId]);

  if (!projectId || items.length === 0) {
    return null;
  }
  return <MediaCards items={items} projectId={projectId} />;
}
