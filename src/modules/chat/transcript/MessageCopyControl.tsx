import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { copyTextToClipboard } from '@/shared/utils';

const COPY_SUCCESS_TIMEOUT_MS = 2000;

type CopyFormat = 'text' | 'markdown';

type CopyFormatOption = {
  format: CopyFormat;
  label: string;
};

/**
 * Drops the `*` and `_` that mark emphasis in one block and keeps the rest.
 *
 * Emphasis goes around words, never inside one: snake_case_names and 2*3*4
 * stay as written. The runs of delimiters are read once and paired through a
 * stack, so nested marks (`_**x**_`) come off together and a long text full of
 * unpaired ones costs no more than any other.
 */
const stripEmphasis = (block: string): string => {
  // Delimiters sit at the odd indexes; what is left of each is what stays.
  const source = block.split(/(\*+|_+)/);
  const pieces = [...source];
  const openers: Record<string, number[]> = { '*': [], _: [] };
  for (let index = 1; index < source.length; index += 2) {
    const mark = source[index][0];
    const letter = mark === '_' ? /[\p{L}\p{N}]/u : /[A-Za-z0-9]/;
    const before = (source[index - 1] || source[index - 2] || '').slice(-1);
    const after = (source[index + 1] || source[index + 2] || '').slice(0, 1);
    const own = openers[mark];
    const other = openers[mark === '*' ? '_' : '*'];
    if (/\S/.test(before) && !letter.test(after)) {
      while (pieces[index] && own.length > 0) {
        const opener = own[own.length - 1];
        const width = Math.min(pieces[opener].length, pieces[index].length);
        pieces[opener] = pieces[opener].slice(width);
        pieces[index] = pieces[index].slice(width);
        if (!pieces[opener]) own.pop();
        // A mark of the other kind opened inside this pair is plain text.
        while (other.length > 0 && other[other.length - 1] > opener) other.pop();
      }
    }
    if (pieces[index] && /\S/.test(after) && !letter.test(before)) own.push(index);
  }
  return pieces.join('');
};

/**
 * Replaces each inline code span of one block with what `setAside` returns for
 * its content. A span opens and closes with backtick runs of the same length;
 * a run with no partner is text. The runs are found once and looked up by
 * length, so many unpaired ones are not searched for again and again.
 */
const replaceInlineCode = (block: string, setAside: (code: string) => string): string => {
  const pieces = block.split(/(`+)/);
  // Runs sit at the odd indexes; the last one of each length still ahead is on top.
  const ahead = new Map<number, number[]>();
  for (let index = pieces.length - 2; index > 0; index -= 2) {
    const { length } = pieces[index];
    const indexes = ahead.get(length);
    if (indexes) indexes.push(index);
    else ahead.set(length, [index]);
  }
  let result = pieces[0];
  for (let index = 1; index < pieces.length; index += 2) {
    const sameLength = ahead.get(pieces[index].length) ?? [];
    while (sameLength.length > 0 && sameLength[sameLength.length - 1] <= index) sameLength.pop();
    const close = sameLength[sameLength.length - 1];
    if (close === undefined) {
      result += pieces[index] + pieces[index + 1];
      continue;
    }
    result += setAside(pieces.slice(index + 1, close).join('')) + pieces[close + 1];
    index = close;
  }
  return result;
};

/**
 * Where one block of text ends and another begins: a blank line, or a line that
 * starts a list item or a heading. Inline marks never pair across one.
 */
const BLOCK_BREAK = /(\n[ \t]*\n\s*|\n(?=[ \t]*(?:[-*+]|\d+[.)]|#{1,6})[ \t]))/;

// Converts markdown into readable plain text for "Copy as text".
const convertMarkdownToPlainText = (markdown: string): string => {
  // Code is set aside, so nothing below rewrites what is inside it. The stand-in
  // is lengthened until the message itself has no such text.
  let marker = '@@CODEBLOCK';
  while (markdown.includes(marker)) marker += '@';
  const codeBlocks: string[] = [];
  const setCodeAside = (code: string) => `${marker}${codeBlocks.push(code) - 1}@@`;
  const standIn = new RegExp(`(${marker}\\d+@@)`);

  const convertBlock = (block: string): string => {
    let text = replaceInlineCode(block, setCodeAside);
    text = text.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '$1');
    text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1');
    text = text.replace(/^>[ \t]?/gm, '');
    text = text.replace(/^#{1,6}[ \t]+/gm, '');
    // A list keeps its markers: dropping "1." lost the numbering a reader
    // refers to, and bullets become "•" so items stay apart.
    text = text.replace(/^([ \t]*)[-*+][ \t]+/gm, '$1• ');
    text = stripEmphasis(text);
    text = text.replace(/~~(.*?)~~/g, '$1');
    // Tags only: a lone "<", as in "5 < 6", used to take the rest of the text with it.
    return text.replace(/<\/?[a-z][^<>]*>/gi, '');
  };

  return markdown
    .replace(/\r\n/g, '\n')
    .replace(/```[\w-]*\n([\s\S]*?)```/g, (_match, code: string) => setCodeAside(code.replace(/\n$/, '')))
    // The fenced blocks and the breaks land at the odd indexes and stay as they are.
    .split(standIn)
    .map((part, index) => (index % 2 === 1 ? part : part.split(BLOCK_BREAK).map((piece, at) => (at % 2 === 1 ? piece : convertBlock(piece))).join('')))
    .join('')
    .replace(/\n{3,}/g, '\n\n')
    .split(standIn)
    .map((part, index) => (index % 2 === 1 ? codeBlocks[Number(part.slice(marker.length, -2))] : part))
    .join('')
    .trim();
};

/**
 * Rendered by chat's MessageComponent to copy a turn to the clipboard, with a
 * markdown/plain-text format picker on assistant turns.
 */
const MessageCopyControl = ({
  content,
  messageType,
}: {
  content: string;
  messageType: 'user' | 'assistant';
}) => {
  const { t } = useTranslation('chat');
  const canSelectCopyFormat = messageType === 'assistant';
  const defaultFormat: CopyFormat = canSelectCopyFormat ? 'markdown' : 'text';
  const [selectedFormat, setSelectedFormat] = useState<CopyFormat>(defaultFormat);
  const [copied, setCopied] = useState(false);
  const [isDropdownOpen, setIsDropdownOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({});
  const dropdownRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const copyFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // The dropdown is rendered in a portal so it escapes the chat message's
  // `contain: paint` box (which would otherwise clip it). Anchor it to the
  // trigger, flipping above when there isn't room below.
  const openDropdown = () => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect) {
      const ESTIMATED_MENU_HEIGHT = 84;
      const openUp = rect.bottom + ESTIMATED_MENU_HEIGHT + 8 > window.innerHeight;
      setMenuStyle({
        position: 'fixed',
        right: Math.max(8, window.innerWidth - rect.right),
        zIndex: 1000,
        ...(openUp
          ? { bottom: window.innerHeight - rect.top + 4 }
          : { top: rect.bottom + 4 }),
      });
    }
    setIsDropdownOpen(true);
  };

  const copyFormatOptions: CopyFormatOption[] = useMemo(
    () => [
      {
        format: 'markdown',
        label: t('copyMessage.copyAsMarkdown', { defaultValue: 'Copy as markdown' }),
      },
      {
        format: 'text',
        label: t('copyMessage.copyAsText', { defaultValue: 'Copy as text' }),
      },
    ],
    [t]
  );

  const selectedFormatTag = selectedFormat === 'markdown'
    ? t('copyMessage.markdownShort', { defaultValue: 'MD' })
    : t('copyMessage.textShort', { defaultValue: 'TXT' });

  const copyPayload = useMemo(() => {
    // The reader's own message is copied exactly as it was typed.
    if (selectedFormat === 'markdown' || messageType === 'user') {
      return content;
    }
    return convertMarkdownToPlainText(content);
  }, [content, messageType, selectedFormat]);

  useEffect(() => {
    setSelectedFormat(defaultFormat);
    setIsDropdownOpen(false);
  }, [defaultFormat]);

  useEffect(() => {
    if (!isDropdownOpen) return;

    // Close when clicking outside both the control and the portaled menu.
    const closeOnOutsideClick = (event: MouseEvent) => {
      const target = event.target as Node;
      if (dropdownRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      setIsDropdownOpen(false);
    };

    // The menu is fixed-positioned; close it if the page scrolls so it can't
    // detach from the trigger.
    const closeOnScroll = () => setIsDropdownOpen(false);

    window.addEventListener('mousedown', closeOnOutsideClick);
    window.addEventListener('scroll', closeOnScroll, true);
    window.addEventListener('resize', closeOnScroll);
    return () => {
      window.removeEventListener('mousedown', closeOnOutsideClick);
      window.removeEventListener('scroll', closeOnScroll, true);
      window.removeEventListener('resize', closeOnScroll);
    };
  }, [isDropdownOpen]);

  useEffect(() => {
    return () => {
      if (copyFeedbackTimerRef.current) {
        clearTimeout(copyFeedbackTimerRef.current);
      }
    };
  }, []);

  const handleCopyClick = async () => {
    if (!copyPayload.trim()) return;
    const didCopy = await copyTextToClipboard(copyPayload);
    if (!didCopy) return;

    setCopied(true);
    if (copyFeedbackTimerRef.current) {
      clearTimeout(copyFeedbackTimerRef.current);
    }
    copyFeedbackTimerRef.current = setTimeout(() => {
      setCopied(false);
    }, COPY_SUCCESS_TIMEOUT_MS);
  };

  const handleFormatChange = (format: CopyFormat) => {
    setSelectedFormat(format);
    setIsDropdownOpen(false);
  };

  const toneClass = messageType === 'user'
    ? 'text-muted-foreground hover:text-foreground'
    : 'text-gray-400 hover:text-gray-600 dark:text-gray-500 dark:hover:text-gray-300';
  const copyTitle = copied ? t('copyMessage.copied') : t('copyMessage.copy');
  const rootClassName = canSelectCopyFormat
    ? 'relative flex min-w-0 flex-1 items-center gap-0.5 sm:min-w-max sm:flex-none sm:w-auto'
    : 'relative flex items-center gap-0.5';

  return (
    <div ref={dropdownRef} className={rootClassName}>
      <button
        type="button"
        onClick={handleCopyClick}
        title={copyTitle}
        aria-label={copyTitle}
        className={`inline-flex items-center gap-1 rounded px-1 py-0.5 transition-colors ${toneClass}`}
      >
        {copied ? (
          <svg className="h-3.5 w-3.5" viewBox="0 0 20 20" fill="currentColor">
            <path
              fillRule="evenodd"
              d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z"
              clipRule="evenodd"
            />
          </svg>
        ) : (
          <svg
            className="h-3.5 w-3.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
            <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" />
          </svg>
        )}
        <span className="text-[10px] font-semibold uppercase tracking-wide">{selectedFormatTag}</span>
      </button>

      {canSelectCopyFormat && (
        <>
          <button
            ref={triggerRef}
            type="button"
            onClick={() => (isDropdownOpen ? setIsDropdownOpen(false) : openDropdown())}
            className={`rounded px-1 py-0.5 transition-colors ${toneClass}`}
            aria-label={t('copyMessage.selectFormat', { defaultValue: 'Select copy format' })}
            title={t('copyMessage.selectFormat', { defaultValue: 'Select copy format' })}
          >
            <svg
              className={`h-3 w-3 transition-transform ${isDropdownOpen ? 'rotate-180' : ''}`}
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
            </svg>
          </button>

          {isDropdownOpen && createPortal(
            <div
              ref={menuRef}
              style={menuStyle}
              className="min-w-36 rounded-md border border-border bg-popover p-1 shadow-lg"
            >
              {copyFormatOptions.map((option) => {
                const isSelected = option.format === selectedFormat;
                return (
                  <button
                    key={option.format}
                    type="button"
                    onClick={() => handleFormatChange(option.format)}
                    className={`block w-full rounded px-2 py-1.5 text-left transition-colors ${isSelected
                      ? 'bg-accent text-foreground'
                      : 'text-foreground hover:bg-accent'
                      }`}
                  >
                    <span className="block text-xs font-medium">{option.label}</span>
                  </button>
                );
              })}
            </div>,
            document.body,
          )}
        </>
      )}
    </div>
  );
};

export default MessageCopyControl;
