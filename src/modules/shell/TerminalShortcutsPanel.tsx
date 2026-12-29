import { type MutableRefObject, useCallback, useEffect, useState } from 'react';
import {
  Clipboard,
  CornerDownLeft,
  X,
  ArrowDownToLine,
  ArrowUp,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { Terminal } from '@xterm/xterm';

import { sendSocketMessage } from '@/modules/shell/utils/socket';

type Shortcut =
  | { type: 'key'; id: string; label: string; sequence: string }
  | { type: 'modifier'; id: string; label: string; modifier: 'ctrl' | 'alt' }
  | { type: 'arrow'; id: string; sequence: string; icon: 'up' | 'down' | 'left' | 'right' };

const MOBILE_KEYS: Shortcut[] = [
  { type: 'key', id: 'esc', label: 'Esc', sequence: '\x1b' },
  { type: 'key', id: 'tab', label: 'Tab', sequence: '\t' },
  { type: 'key', id: 'shift-tab', label: '\u21e7Tab', sequence: '\x1b[Z' },
  { type: 'modifier', id: 'ctrl', label: 'CTRL', modifier: 'ctrl' },
  { type: 'modifier', id: 'alt', label: 'ALT', modifier: 'alt' },
  { type: 'arrow', id: 'arrow-up', sequence: '\x1b[A', icon: 'up' },
  { type: 'arrow', id: 'arrow-down', sequence: '\x1b[B', icon: 'down' },
  { type: 'arrow', id: 'arrow-left', sequence: '\x1b[D', icon: 'left' },
  { type: 'arrow', id: 'arrow-right', sequence: '\x1b[C', icon: 'right' },
  { type: 'key', id: 'ctrl-c', label: 'Ctrl+C', sequence: '\x03' },
];

const ARROW_ICONS = {
  up: ArrowUp,
  down: ArrowDown,
  left: ArrowLeft,
  right: ArrowRight,
} as const;

type TerminalShortcutsPanelProps = {
  wsRef: MutableRefObject<WebSocket | null>;
  terminalRef: MutableRefObject<Terminal | null>;
  isConnected: boolean;
  bottomOffset?: string;
};

const preventFocusSteal = (e: React.PointerEvent) => e.preventDefault();

// Characters outside the BMP, such as most emoji, take two UTF-16 units but one DEL.
const countCodePoints = (text: string) => Array.from(text).length;

// Ends a running composition by moving focus away and back. xterm must not see that: on blur it
// empties the textarea, losing the composed word, and it reports the focus change to the CLI.
function endComposition(textarea: HTMLTextAreaElement) {
  const mute = (event: Event) => {
    if (event.target === textarea) event.stopPropagation();
  };
  const types = ['blur', 'focus', 'focusout', 'focusin'];
  types.forEach((type) => document.addEventListener(type, mute, true));
  textarea.blur();
  textarea.focus();
  types.forEach((type) => document.removeEventListener(type, mute, true));
}

const KEY_BTN =
  'shrink-0 rounded-md border border-border bg-muted px-2.5 py-1.5 text-xs font-medium text-foreground transition-colors select-none active:bg-blue-600 active:text-white active:border-blue-600 disabled:cursor-not-allowed disabled:opacity-40';
const KEY_BTN_ACTIVE =
  'shrink-0 rounded-md border border-blue-500 bg-blue-600 px-2.5 py-1.5 text-xs font-medium text-white transition-colors select-none disabled:cursor-not-allowed disabled:opacity-40';
const ICON_BTN =
  'shrink-0 rounded-md border border-border bg-muted p-1.5 text-foreground transition-colors select-none active:bg-blue-600 active:text-white active:border-blue-600 disabled:cursor-not-allowed disabled:opacity-40';

/** Rendered by Shell's full and minimal views to send keys a mobile keyboard cannot produce, such as Esc, Tab, Ctrl and the arrows. */
export default function TerminalShortcutsPanel({
  wsRef,
  terminalRef,
  isConnected,
  bottomOffset = 'bottom-0',
}: TerminalShortcutsPanelProps) {
  const { t } = useTranslation('settings');
  const [ctrlActive, setCtrlActive] = useState(false);
  const [altActive, setAltActive] = useState(false);
  // Whether the paste field is shown. A browser can refuse to hand the
  // clipboard to the page: there is no Clipboard API on plain HTTP, and a
  // phone asks first and the answer can be no. The field is then the place
  // where the system's own Paste can put the text.
  const [pasteFieldOpen, setPasteFieldOpen] = useState(false);
  // Text that reached the paste field without a paste event (a keyboard's
  // clipboard strip types it in), kept until Send passes it to the terminal.
  const [pasteFieldText, setPasteFieldText] = useState('');

  const sendInput = useCallback(
    (data: string) => {
      sendSocketMessage(wsRef.current, { type: 'input', data });
    },
    [wsRef],
  );

  const scrollToBottom = useCallback(() => {
    terminalRef.current?.scrollToBottom();
  }, [terminalRef]);

  const pasteFromClipboard = useCallback(async () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) {
      // The button used to do nothing here, with no word of why.
      setPasteFieldOpen(true);
      return;
    }

    try {
      const text = await navigator.clipboard.readText();
      if (text.length > 0) {
        // Through xterm, like the keyboard paste: sent as plain input, every
        // line of a multi-line paste would be entered on its own.
        terminalRef.current?.paste(text);
      }
    } catch {
      // The browser refused the read, or the prompt it showed was dismissed.
      setPasteFieldOpen(true);
    }
  }, [terminalRef]);

  const closePasteField = useCallback(() => {
    setPasteFieldOpen(false);
    setPasteFieldText('');
  }, []);

  const sendPastedText = useCallback(
    (text: string) => {
      if (text.length > 0) {
        terminalRef.current?.paste(text);
      }
      closePasteField();
      // Back to the terminal, so typing goes on where it was.
      terminalRef.current?.focus();
    },
    [closePasteField, terminalRef],
  );

  // The bar has no letter keys, so an armed modifier has to catch the next character from the
  // keyboard. The listeners sit on the document in the capture phase to run before xterm's.
  useEffect(() => {
    const textarea = terminalRef.current?.textarea;
    if ((!ctrlActive && !altActive) || !textarea) return;
    let done = false;
    let valueBeforeKey = textarea.value;

    const apply = (text: string) => {
      done = true;
      let first = text[0];
      // The C0 control codes a hardware Ctrl produces: Ctrl+A..Z, Ctrl+@ [ \ ] ^ _ and Ctrl+Space.
      if (ctrlActive && /^[ @-_a-z]$/.test(first)) {
        first = String.fromCharCode(first.charCodeAt(0) & 0x1f);
      }
      sendInput(`${altActive ? '\x1b' : ''}${first}${text.slice(1)}`);
      setCtrlActive(false);
      setAltActive(false);
    };

    const handle = (event: Event) => {
      if (event.target !== textarea) return;
      if (event.type === 'keydown') {
        const { key, keyCode, ctrlKey, metaKey } = event as KeyboardEvent;
        // Soft keyboards report no usable key here; their text arrives as `input`. xterm must not
        // see the keydown either: it would compare the textarea afterwards and send a DEL for the
        // text cleared below.
        if (keyCode === 229) {
          valueBeforeKey = textarea.value;
          event.stopPropagation();
          return;
        }
        if (done || key.length !== 1 || ctrlKey || metaKey) return;
        event.preventDefault();
        event.stopPropagation();
        apply(key);
        return;
      }
      // Composing keyboards hold a letter back until the word is finished. Keeping the
      // composition from xterm and ending it here delivers the character at once.
      event.stopPropagation();
      const { data, inputType } = event as InputEvent;
      if (event.type !== 'input' || done) return;
      // Deleting is not a character: pass it on, since xterm missed the keydown, and stay armed.
      if (inputType?.startsWith('delete')) {
        const removed = countCodePoints(valueBeforeKey) - countCodePoints(textarea.value);
        valueBeforeKey = textarea.value;
        sendInput('\x7f'.repeat(Math.max(1, removed)));
        return;
      }
      // Neither is Enter from a keyboard that only reports 229: send what the Enter key sends.
      if (inputType === 'insertLineBreak' || inputType === 'insertParagraph') {
        // As xterm does on Enter.
        textarea.value = '';
        valueBeforeKey = '';
        sendInput('\r');
        return;
      }
      if (!data) return;
      apply(data);
      textarea.value = '';
      endComposition(textarea);
    };

    const types = ['keydown', 'input', 'compositionstart', 'compositionupdate', 'compositionend'];
    types.forEach((type) => document.addEventListener(type, handle, true));
    return () => types.forEach((type) => document.removeEventListener(type, handle, true));
  }, [ctrlActive, altActive, sendInput, terminalRef]);

  const toggleModifier = useCallback(
    (modifier: 'ctrl' | 'alt') => {
      const textarea = terminalRef.current?.textarea;
      // Lets a word still being composed reach the terminal before the modifier is armed.
      if (textarea && document.activeElement === textarea) {
        endComposition(textarea);
      }
      (modifier === 'ctrl' ? setCtrlActive : setAltActive)((active) => !active);
    },
    [terminalRef],
  );

  const handleKeyPress = useCallback(
    (seq: string) => {
      let finalSeq = seq;
      if (ctrlActive && seq.length === 1) {
        const code = seq.toLowerCase().charCodeAt(0);
        if (code >= 97 && code <= 122) {
          finalSeq = String.fromCharCode(code - 96);
        }
        setCtrlActive(false);
      }
      if (altActive && seq.length === 1) {
        finalSeq = '\x1b' + finalSeq;
        setAltActive(false);
      }
      sendInput(finalSeq);
    },
    [ctrlActive, altActive, sendInput],
  );

  return (
    <div className={`pointer-events-none fixed inset-x-0 ${bottomOffset} z-20 px-2 md:hidden`}>
      {pasteFieldOpen && (
        <div className="pointer-events-auto mb-1 flex items-center gap-1 rounded-lg border border-border bg-card/95 px-1.5 py-1.5 shadow-lg backdrop-blur-sm">
          <textarea
            autoFocus
            rows={1}
            value={pasteFieldText}
            onChange={(event) => setPasteFieldText(event.target.value)}
            onPaste={(event) => {
              // Not connected: the terminal would drop the text. Left to the
              // field, it is still there for Send once the shell is back.
              if (!isConnected) {
                return;
              }
              const text = event.clipboardData.getData('text');
              if (text.length > 0) {
                // Straight to the terminal: no second tap after Paste.
                event.preventDefault();
                sendPastedText(text);
              }
            }}
            placeholder={t('terminalShortcuts.pasteField')}
            aria-label={t('terminalShortcuts.pasteField')}
            // 16px keeps iOS from zooming the page when the field takes focus.
            className="min-w-0 flex-1 resize-none rounded-md border border-border bg-background px-2 py-1.5 text-base text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-blue-500"
          />
          <button
            type="button"
            onClick={() => sendPastedText(pasteFieldText)}
            disabled={!isConnected || pasteFieldText.length === 0}
            className={ICON_BTN}
            title={t('terminalShortcuts.pasteSend')}
            aria-label={t('terminalShortcuts.pasteSend')}
          >
            <CornerDownLeft className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={closePasteField}
            className={ICON_BTN}
            title={t('terminalShortcuts.pasteClose')}
            aria-label={t('terminalShortcuts.pasteClose')}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}
      <div className="pointer-events-auto flex items-center gap-1 overflow-x-auto rounded-lg border border-border bg-card/95 px-1.5 py-1.5 shadow-lg backdrop-blur-sm [-webkit-overflow-scrolling:touch] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <button
          type="button"
          onPointerDown={preventFocusSteal}
          onClick={() => {
            void pasteFromClipboard();
          }}
          disabled={!isConnected}
          className={ICON_BTN}
          title={t('terminalShortcuts.paste', { defaultValue: 'Paste' })}
          aria-label={t('terminalShortcuts.paste', { defaultValue: 'Paste' })}
        >
          <Clipboard className="h-4 w-4" />
        </button>

        {MOBILE_KEYS.map((key) => {
          if (key.type === 'modifier') {
            const isActive = key.modifier === 'ctrl' ? ctrlActive : altActive;
            return (
              <button
                type="button"
                key={key.id}
                onPointerDown={preventFocusSteal}
                aria-pressed={isActive}
                onClick={() => toggleModifier(key.modifier)}
                disabled={!isConnected}
                className={isActive ? KEY_BTN_ACTIVE : KEY_BTN}
              >
                {key.label}
              </button>
            );
          }

          if (key.type === 'arrow') {
            const Icon = ARROW_ICONS[key.icon];
            return (
              <button
                type="button"
                key={key.id}
                onPointerDown={preventFocusSteal}
                onClick={() => sendInput(key.sequence)}
                disabled={!isConnected}
                className={ICON_BTN}
              >
                <Icon className="h-4 w-4" />
              </button>
            );
          }

          return (
            <button
              type="button"
              key={key.id}
              onPointerDown={preventFocusSteal}
              onClick={() => handleKeyPress(key.sequence)}
              disabled={!isConnected}
              className={KEY_BTN}
            >
              {key.label}
            </button>
          );
        })}

        <button
          type="button"
          onPointerDown={preventFocusSteal}
          onClick={scrollToBottom}
          disabled={!isConnected}
          className={ICON_BTN}
          title={t('terminalShortcuts.scrollDown')}
          aria-label={t('terminalShortcuts.scrollDown')}
        >
          <ArrowDownToLine className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}
