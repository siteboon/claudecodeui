import { useCallback, useMemo, useSyncExternalStore } from 'react';

import { readDraftText, subscribeToChatDrafts, writeDraftText } from '@/shared/chatDrafts';
import type { ChatAnnotation } from '@/shared/types';

function annotationScope(scope: string | null): string | null {
  return scope ? `annotations:${scope}` : null;
}

function parseAnnotations(raw: string): ChatAnnotation[] {
  try {
    const stored: unknown = JSON.parse(raw || '[]');
    if (!Array.isArray(stored)) return [];
    return stored.filter((entry): entry is ChatAnnotation => (
      entry !== null && typeof entry === 'object'
      && typeof entry.id === 'string'
      && typeof entry.text === 'string'
      && typeof entry.comment === 'string'
    ));
  } catch {
    return [];
  }
}

function readAnnotations(scope: string | null): ChatAnnotation[] {
  const key = annotationScope(scope);
  return key ? parseAnnotations(readDraftText(key)) : [];
}

function writeAnnotations(scope: string | null, annotations: ChatAnnotation[]): void {
  const key = annotationScope(scope);
  if (key) writeDraftText(key, annotations.length ? JSON.stringify(annotations) : '');
}

/** Used by the composer to persist selected excerpts alongside each session's draft. */
export function useQuoteAnnotations(scope: string | null) {
  const key = annotationScope(scope);
  const raw = useSyncExternalStore(
    subscribeToChatDrafts,
    () => key ? readDraftText(key) : '',
    () => '',
  );
  const annotations = useMemo(() => parseAnnotations(raw), [raw]);

  const add = useCallback((text: string) => {
    if (!scope || !text.trim()) return;
    const id = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    writeAnnotations(scope, [...readAnnotations(scope), { id, text, comment: '' }]);
  }, [scope]);

  const setComment = useCallback((id: string, comment: string) => {
    writeAnnotations(scope, readAnnotations(scope).map((annotation) => (
      annotation.id === id ? { ...annotation, comment } : annotation
    )));
  }, [scope]);

  const remove = useCallback((id: string) => {
    writeAnnotations(scope, readAnnotations(scope).filter((annotation) => annotation.id !== id));
  }, [scope]);

  const clear = useCallback(() => writeAnnotations(scope, []), [scope]);

  const prepare = useCallback((text: string, targetScope: string | null = scope) => {
    const selected = readAnnotations(targetScope);
    if (!selected.length) return { scope: targetScope, annotations: selected, content: text };
    const excerpts = selected.map((annotation, index) => {
      const quote = annotation.text.split(/\r\n?|\n/).map((line) => line ? `> ${line}` : '>').join('\n');
      return [`Quote ${index + 1}:`, quote, annotation.comment.trim() ? `Comment: ${annotation.comment}` : '']
        .filter(Boolean).join('\n');
    });
    return {
      scope: targetScope,
      annotations: selected,
      // Keep CLI commands at the start; providers recognize them only there.
      content: (text.startsWith('/') ? [text, ...excerpts] : [...excerpts, text])
        .filter((part) => part.trim()).join('\n\n'),
    };
  }, [scope]);

  const clearSubmitted = useCallback((targetScope: string | null, submitted: ChatAnnotation[]) => {
    if (!submitted.length) return;
    const remaining = readAnnotations(targetScope).filter((current) => !submitted.some((sent) => (
      sent.id === current.id && sent.text === current.text && sent.comment === current.comment
    )));
    writeAnnotations(targetScope, remaining);
  }, []);

  return { annotations, add, setComment, remove, clear, prepare, clearSubmitted };
}
