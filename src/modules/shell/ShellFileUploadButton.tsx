import { type ChangeEvent, type MutableRefObject, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Loader2, Paperclip, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { Terminal } from '@xterm/xterm';

import { api } from '@/shared/api';
import {
  MAX_CHAT_ATTACHMENT_COUNT,
  MAX_CHAT_ATTACHMENT_SIZE_BYTES,
  MAX_CHAT_ATTACHMENT_SIZE_MB,
  TERMINAL_INIT_DELAY_MS,
} from '@/shared/constants';

const ERROR_VISIBLE_MS = 6000;
const DONE_VISIBLE_MS = 2000;
const RECONNECT_TIMEOUT_MS = 5000;
// Longer than the delay after which a new socket sends `init`; the server drops input before that.
const RECONNECT_POLL_MS = TERMINAL_INIT_DELAY_MS * 2;
const TOAST_CLASS = 'fixed inset-x-4 top-16 z-50 mx-auto max-w-md rounded-md border px-3 py-2 text-xs shadow-lg';

type UploadToast =
  | { status: 'uploading' | 'done'; summary: string; progress: number }
  // `paths` is set when the files are stored but could not be inserted.
  | { status: 'error'; message: string; paths?: string[] };

// The path lands on a shell or CLI prompt line, so spaces and metacharacters must stay literal.
// Stored paths are posix-normalized; a drive letter or a UNC `//` marks Windows, where backslash is no escape and
// the shell is PowerShell: only its single-quoted strings leave `$` and backticks alone. A quote
// inside them is doubled, and PowerShell counts the typographic single quotes as quotes too.
function escapePath(path: string): string {
  if (/^(?:[A-Za-z]:|\/)\//.test(path)) {
    return /[^\w/.:-]/.test(path) ? `'${path.replace(/['\u2018-\u201b]/g, '$&$&')}'` : path;
  }
  return path.replace(/[\x20-\x2c\x3b-\x40\x5b-\x5e\x60\x7b-\x7e]/g, '\\$&');
}

type ShellFileUploadButtonProps = {
  wsRef: MutableRefObject<WebSocket | null>;
  terminalRef: MutableRefObject<Terminal | null>;
  sessionId: string | null;
  isConnected: boolean;
  className: string;
  iconClassName: string;
};

/** Rendered by ShellHeader (desktop) and TerminalShortcutsPanel (mobile) to upload files and put their paths on the CLI's prompt line. */
export default function ShellFileUploadButton({
  wsRef,
  terminalRef,
  sessionId,
  isConnected,
  className,
  iconClassName,
}: ShellFileUploadButtonProps) {
  const { t } = useTranslation('settings');
  const inputRef = useRef<HTMLInputElement>(null);
  // Lets a running upload see a session switch, which keeps the terminal and replaces the socket.
  const sessionIdRef = useRef(sessionId);
  // Progress, completion or failure of the last upload. It is shown outside the terminal, since
  // writing into it would corrupt a full-screen CLI.
  const [toast, setToast] = useState<UploadToast | null>(null);
  const isUploading = toast?.status === 'uploading';

  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);

  useEffect(() => {
    if (!toast || toast.status === 'uploading') return;
    // Nothing else shows where the files went, so this stays until it is closed.
    if (toast.status === 'error' && toast.paths) return;
    const delay = toast.status === 'done' ? DONE_VISIBLE_MS : ERROR_VISIBLE_MS;
    const timeoutId = window.setTimeout(() => setToast(null), delay);
    return () => window.clearTimeout(timeoutId);
  }, [toast]);

  const handleChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    // Reset so that picking the same file again fires another change event.
    event.target.value = '';
    const terminal = terminalRef.current;
    if (files.length === 0 || !terminal) return;

    // Same route and limits as the chat composer. Checked here because the server refuses a file
    // only after it has been transferred.
    const refused =
      files.find((file) => file.size > MAX_CHAT_ATTACHMENT_SIZE_BYTES) ?? files[MAX_CHAT_ATTACHMENT_COUNT];
    if (refused) {
      const reason =
        refused.size > MAX_CHAT_ATTACHMENT_SIZE_BYTES
          ? t('chat:input.attachmentRejected.tooLarge', { maxSize: MAX_CHAT_ATTACHMENT_SIZE_MB })
          : t('chat:input.attachmentRejected.tooMany', { maxCount: MAX_CHAT_ATTACHMENT_COUNT });
      setToast({ status: 'error', message: `${t('terminalShortcuts.uploadFileFailed')}: ${refused.name} ${reason}` });
      return;
    }

    const summary =
      files.length === 1 ? files[0].name : t('terminalShortcuts.uploadFileCount', { total: files.length });
    const isSameShell = () => terminalRef.current === terminal && sessionIdRef.current === sessionId;
    let readySocket = wsRef.current?.readyState === WebSocket.OPEN ? wsRef.current : null;
    // Phones drop the socket while their file picker is open. The shell then reconnects to the same
    // pty, so a new socket is fine once it has been open long enough to have sent its `init`.
    const waitForShell = async () => {
      const deadline = Date.now() + RECONNECT_TIMEOUT_MS;
      while (isSameShell()) {
        const socket = wsRef.current;
        const isOpen = socket?.readyState === WebSocket.OPEN;
        if (isOpen && socket === readySocket) return true;
        if (Date.now() >= deadline) return false;
        if (isOpen) readySocket = socket;
        await new Promise((resolve) => window.setTimeout(resolve, RECONNECT_POLL_MS));
      }
      return false;
    };
    setToast({ status: 'uploading', summary, progress: 0 });
    try {
      const formData = new FormData();
      for (const file of files) formData.append('files', file);

      const response = await api.assets.uploadFilesWithProgress(formData, (progress) =>
        setToast({ status: 'uploading', summary, progress }),
      );
      const body = (await response.json().catch(() => null)) as
        | { attachments?: { path: string }[]; error?: string }
        | null;
      if (!response.ok || !body?.attachments) {
        throw new Error(body?.error || `HTTP ${response.status}`);
      }

      const paths = body.attachments.map((attachment) => escapePath(attachment.path));
      // Pasting without a connection would lose the path, and after a session switch it would land
      // in the other session. A line break in the path would act as Enter, and no escape prevents that.
      if (paths.some((path) => /\p{Cc}/u.test(path)) || !(await waitForShell())) {
        setToast({ status: 'error', message: t('terminalShortcuts.uploadFileNotInserted'), paths });
        return;
      }

      // One paste per file, so a CLI that recognises pasted paths sees each on its own.
      // No Enter: the user adds their text and submits.
      for (const path of paths) {
        terminal.paste(path);
        terminal.paste(' ');
      }
      terminal.focus();
      setToast({ status: 'done', summary, progress: 100 });
    } catch (uploadError) {
      const reason = uploadError instanceof Error ? uploadError.message : String(uploadError);
      setToast({ status: 'error', message: `${t('terminalShortcuts.uploadFileFailed')}: ${reason}` });
    }
  };

  const label = t('terminalShortcuts.uploadFile');

  return (
    <>
      <button
        type="button"
        // Keeps the terminal focused, so a mobile keyboard does not close on tap.
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => inputRef.current?.click()}
        disabled={!isConnected || isUploading}
        className={className}
        title={label}
        aria-label={label}
      >
        {isUploading ? (
          <Loader2 className={`${iconClassName} animate-spin`} aria-hidden="true" />
        ) : (
          <Paperclip className={iconClassName} aria-hidden="true" />
        )}
      </button>
      <input
        ref={inputRef}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          void handleChange(event);
        }}
      />
      {toast &&
        createPortal(
          toast.status === 'error' ? (
            <div
              role="alert"
              className={`${TOAST_CLASS} flex items-start gap-2 border-red-700 bg-red-600 text-white ${toast.paths ? '' : 'pointer-events-none'}`}
            >
              <div className="min-w-0 flex-1 break-words">
                {toast.message}
                {toast.paths && (
                  <div className="mt-1 max-h-[40vh] select-text overflow-y-auto whitespace-pre-wrap break-all font-mono">
                    {toast.paths.join('\n')}
                  </div>
                )}
              </div>
              {toast.paths && (
                <button
                  type="button"
                  onClick={() => setToast(null)}
                  className="-m-1 shrink-0 rounded-md p-2 hover:bg-white/20"
                  aria-label={t('common:buttons.close')}
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
          ) : (
            // Lets taps through, since on a phone it covers the tabs and the shell header.
            <div role="status" className={`${TOAST_CLASS} pointer-events-none border-border bg-card text-foreground`}>
              <div className="flex items-center justify-between gap-3">
                <span className="truncate font-medium">{toast.summary}</span>
                {/* Hidden while it counts: as part of the live region every step would be announced. */}
                <span className="shrink-0 tabular-nums text-muted-foreground" aria-hidden={toast.status === 'uploading'}>
                  {toast.status === 'done' ? t('terminalShortcuts.uploadFileDone') : `${toast.progress}%`}
                </span>
              </div>
              <div
                role="progressbar"
                aria-label={toast.summary}
                aria-valuenow={toast.progress}
                aria-valuemin={0}
                aria-valuemax={100}
                className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted"
              >
                <div
                  className={`h-full rounded-full transition-[width] duration-200 ${
                    toast.status === 'done' ? 'bg-emerald-500' : 'bg-primary'
                  }`}
                  style={{ width: `${toast.progress}%` }}
                />
              </div>
            </div>
          ),
          document.body,
        )}
    </>
  );
}
