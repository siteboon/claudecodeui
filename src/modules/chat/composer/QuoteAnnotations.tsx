import { useEffect, useRef, useState } from 'react';
import { MessageSquareQuote, Pencil, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { ChatAnnotation } from '@/shared/types';

type QuoteAnnotationsProps = {
  annotations: ChatAnnotation[];
  onChangeComment: (id: string, comment: string) => void;
  onRemove: (id: string) => void;
};

/** Used by ChatComposer to review and edit excerpts attached to its draft. */
export default function QuoteAnnotations({ annotations, onChangeComment, onRemove }: QuoteAnnotationsProps) {
  const { t } = useTranslation('chat');
  // The list opens on demand and when a newly selected excerpt is added.
  const [open, setOpen] = useState(false);
  // Only one comment editor needs focus at a time.
  const [editingId, setEditingId] = useState<string | null>(null);
  const previousIds = useRef(new Set<string>());
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const added = annotations.find((annotation) => !previousIds.current.has(annotation.id));
    previousIds.current = new Set(annotations.map((annotation) => annotation.id));
    if (added) {
      setOpen(true);
      setEditingId(added.id);
    } else if (!annotations.length) {
      setOpen(false);
      setEditingId(null);
    }
  }, [annotations]);

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, [open]);

  if (!annotations.length) return null;

  return (
    <div ref={rootRef} className="relative inline-block max-w-full">
      {open && (
        <div
          className="absolute bottom-full left-0 z-30 mb-2 max-h-[45vh] w-[min(24rem,calc(100vw-2rem))] overflow-y-auto rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-lg"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation();
              setOpen(false);
            }
          }}
        >
          {annotations.map((annotation, index) => (
            <div key={annotation.id} className="rounded-lg bg-muted/60 p-3 text-sm">
              <div className="flex items-start gap-2">
                <span className="shrink-0 text-muted-foreground">{index + 1}.</span>
                <div className="min-w-0 flex-1">
                  <p className="text-xs text-muted-foreground">{t('input.selectedText', 'Selected text')}</p>
                  <p className="mt-1 max-h-28 overflow-y-auto whitespace-pre-wrap break-words">{annotation.text}</p>
                  {editingId === annotation.id ? (
                    <textarea
                      autoFocus
                      aria-label={t('input.annotationComment', 'Comment on quote')}
                      className="mt-2 min-h-16 w-full resize-y rounded-md border border-input bg-background px-2 py-1 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      placeholder={t('input.annotationCommentPlaceholder', 'Add a comment (optional)')}
                      value={annotation.comment}
                      onChange={(event) => onChangeComment(annotation.id, event.target.value)}
                    />
                  ) : annotation.comment && (
                    <p className="mt-2 whitespace-pre-wrap break-words text-muted-foreground">{annotation.comment}</p>
                  )}
                </div>
                <button
                  type="button"
                  aria-label={t('input.editAnnotation', 'Edit comment')}
                  title={t('input.editAnnotation', 'Edit comment')}
                  className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  onClick={() => setEditingId(annotation.id)}
                >
                  <Pencil className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  aria-label={t('input.removeAnnotation', 'Remove quote')}
                  title={t('input.removeAnnotation', 'Remove quote')}
                  className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  onClick={() => onRemove(annotation.id)}
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
      <button
        type="button"
        aria-expanded={open}
        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/70 bg-background px-2.5 text-xs text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        onClick={() => setOpen((value) => !value)}
      >
        <MessageSquareQuote className="h-3.5 w-3.5 text-muted-foreground" />
        {t('input.annotations', 'Quotes')} {annotations.length}
      </button>
    </div>
  );
}
