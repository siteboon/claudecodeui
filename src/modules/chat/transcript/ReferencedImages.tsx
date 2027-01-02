import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useImagePreviewProjectId } from '@/modules/chat/context/MarkdownWorkspaceContext';
import { ImageLightbox } from '@/modules/chat/transcript/ChatMessageImages';
import { useMarkdownImageSrc } from '@/modules/chat/transcript/MarkdownImage';
import { findReferencedImages } from '@/modules/chat/utils/referencedImages';

/** Thumbnails shown before the rest are folded behind a "+N" tile. */
const VISIBLE_THUMBNAILS = 8;

const fileNameOf = (path: string): string => path.split(/[\\/]/).pop() || path;

type ThumbnailSize = 'single' | 'tile' | 'small';

const TILE_CLASSES: Record<Exclude<ThumbnailSize, 'single'>, string> = { tile: 'h-32 w-32', small: 'h-20 w-20' };

type ThumbnailProps = {
  path: string;
  projectId: string;
  /** `single` is the only image of a reply: drawn whole and larger instead of as a square tile. */
  size: ThumbnailSize;
  onLoaded: (path: string, src: string | null) => void;
  onOpen: (path: string) => void;
};

function Thumbnail({ path, projectId, size, onLoaded, onOpen }: ThumbnailProps) {
  const { t } = useTranslation();
  const { src, failed } = useMarkdownImageSrc(path, projectId);
  const [undecodable, setUndecodable] = useState(false);
  const usable = undecodable ? null : src;

  useEffect(() => {
    onLoaded(path, usable);
  }, [onLoaded, path, usable]);

  // A reply may name a file that is gone or was never written. The text still
  // says so; a broken tile under it would add nothing.
  if (failed || undecodable) {
    return null;
  }
  // As tall as the image that replaces it, so a loading image never moves the
  // text above it or leaves the chat short of its end.
  if (!usable) {
    return <div className={`animate-pulse rounded-xl border border-border/50 bg-muted ${size === 'single' ? 'h-64 w-64' : TILE_CLASSES[size]}`} />;
  }

  const name = fileNameOf(path);
  return (
    <button
      type="button"
      onClick={() => onOpen(path)}
      aria-label={t('chat:misc.expandImage', { name })}
      title={path}
      className={`block max-w-full overflow-hidden rounded-xl border border-border/50 bg-muted/30 shadow-sm focus:outline-none focus:ring-2 focus:ring-primary/60 ${size === 'single' ? 'h-64' : TILE_CLASSES[size]}`}
    >
      <img
        src={usable}
        alt={name}
        onError={() => setUndecodable(true)}
        className={`block cursor-zoom-in ${size === 'single' ? 'h-full min-w-16 max-w-full object-scale-down' : 'h-full w-full object-cover'}`}
      />
    </button>
  );
}

/** The thumbnails and their viewer. StepPreviews draws them `small`, so the work never outweighs the answer. */
export function ImageStrip({ paths, projectId, small = false }: { paths: string[]; projectId: string; small?: boolean }) {
  const { t } = useTranslation();
  const [loaded, setLoaded] = useState<Record<string, string | null>>({});
  const [openPath, setOpenPath] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  const handleLoaded = useCallback((path: string, src: string | null) => {
    setLoaded((previous) => ((previous[path] ?? null) === src ? previous : { ...previous, [path]: src }));
  }, []);
  const close = useCallback(() => setOpenPath(null), []);

  const tileSize = small ? 'small' : 'tile';
  const visible = showAll ? paths : paths.slice(0, VISIBLE_THUMBNAILS);
  const hiddenCount = paths.length - visible.length;
  const viewable = visible.filter((path) => loaded[path]);
  const index = openPath ? viewable.indexOf(openPath) : -1;
  const openSrc = index >= 0 ? loaded[viewable[index]] : null;

  return (
    <div className="mt-2 flex flex-wrap gap-2 empty:hidden" data-testid="referenced-images">
      {visible.map((path) => (
        <Thumbnail
          key={path}
          path={path}
          projectId={projectId}
          size={paths.length === 1 && !small ? 'single' : tileSize}
          onLoaded={handleLoaded}
          onOpen={setOpenPath}
        />
      ))}
      {hiddenCount > 0 && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          aria-label={t('chat:misc.showMoreImages', { count: hiddenCount })}
          className={`flex items-center justify-center rounded-xl border border-border/50 bg-muted text-lg text-muted-foreground hover:text-foreground ${TILE_CLASSES[tileSize]}`}
        >
          +{hiddenCount}
        </button>
      )}
      {openSrc && openPath && (
        <ImageLightbox
          src={openSrc}
          alt={fileNameOf(openPath)}
          caption={viewable.length > 1 ? `${fileNameOf(openPath)} · ${index + 1} / ${viewable.length}` : fileNameOf(openPath)}
          onClose={close}
          onPrevious={index > 0 ? () => setOpenPath(viewable[index - 1]) : undefined}
          onNext={index < viewable.length - 1 ? () => setOpenPath(viewable[index + 1]) : undefined}
        />
      )}
    </div>
  );
}

/**
 * Thumbnails of the image files an assistant reply names (a render it made, a
 * screenshot it took), under the reply. Rendered by chat's MessageComponent;
 * the "Show images under replies" quick setting turns it off.
 */
export default function ReferencedImages({ content }: { content: string }) {
  const projectId = useImagePreviewProjectId();
  const paths = useMemo(() => (projectId ? findReferencedImages(content) : []), [content, projectId]);

  if (!projectId || paths.length === 0) {
    return null;
  }
  return <ImageStrip paths={paths} projectId={projectId} />;
}
