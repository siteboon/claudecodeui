import { useEffect, useState } from 'react';
import type { RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Quote } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/shared/ui';

type QuoteSelectionButtonProps = {
  transcriptRef: RefObject<HTMLDivElement>;
  onAddQuote: (text: string) => void;
};

function findQuoteSource(node: Node | null): Element | null {
  const element = node instanceof Element ? node : node?.parentElement;
  return element?.closest('[data-chat-quote-source]') ?? null;
}

/** Used by ChatMessagesPane to attach a selected assistant reply excerpt. */
export default function QuoteSelectionButton({ transcriptRef, onAddQuote }: QuoteSelectionButtonProps) {
  const { t } = useTranslation('chat');
  // Keep the text and its screen position until the selection action is chosen.
  const [selection, setSelection] = useState<{ text: string; top: number; left: number } | null>(null);

  useEffect(() => {
    const handleSelectionChange = () => {
      const current = document.getSelection();
      const source = findQuoteSource(current?.anchorNode ?? null);
      const text = current?.toString() ?? '';
      if (!current || current.isCollapsed || !text.trim() || !source
        || !transcriptRef.current?.contains(source) || source !== findQuoteSource(current.focusNode)) {
        setSelection(null);
        return;
      }

      const rect = current.getRangeAt(0).getBoundingClientRect();
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - 180));
      const top = rect.top >= 48 ? rect.top - 40 : rect.bottom + 8;
      setSelection({ text, top: Math.max(8, top), left });
    };
    const dismiss = () => setSelection(null);
    document.addEventListener('selectionchange', handleSelectionChange);
    window.addEventListener('resize', dismiss);
    window.addEventListener('scroll', dismiss, true);
    return () => {
      document.removeEventListener('selectionchange', handleSelectionChange);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('scroll', dismiss, true);
    };
  }, [transcriptRef]);

  if (!selection) return null;

  return createPortal(
    <div className="fixed z-50" style={{ top: selection.top, left: selection.left }}>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="h-8 gap-1.5 rounded-lg bg-popover shadow-md"
        onMouseDown={(event) => {
          // Keep the highlight while the mouse activates the action.
          if (event.button === 0) event.preventDefault();
        }}
        onClick={() => {
          onAddQuote(selection.text);
          document.getSelection()?.removeAllRanges();
          setSelection(null);
        }}
      >
        <Quote aria-hidden="true" />
        {t('input.addQuote', 'Add quote')}
      </Button>
    </div>,
    document.body,
  );
}
