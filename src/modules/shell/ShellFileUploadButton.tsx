import { type ChangeEvent, type MutableRefObject, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Loader2, Paperclip } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { Terminal } from '@xterm/xterm';

import { api } from '@/shared/api';
import {
  MAX_CHAT_ATTACHMENT_COUNT,
  MAX_CHAT_ATTACHMENT_SIZE_BYTES,
  MAX_CHAT_ATTACHMENT_SIZE_MB,
} from '@/shared/constants';

const ERROR_VISIBLE_MS = 6000;
const DONE_VISIBLE_MS = 2000;
const TOAST_CLASS = 'fixed inset-x-4 top-16 z-50 mx-auto max-w-md rounded-md border px-3 py-2 text-xs shadow-lg';

type UploadToast =
  | { status: 'uploading' | 'done'; summary: string; progress: number }
  | { status: 'error'; message: string };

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
  isConnected: boolean;
  className: string;
  iconClassName: string;
};

/** Rendered by ShellHeader (desktop) and TerminalShortcutsPanel (mobile) to upload files and put their paths on the CLI's prompt line. */
export default function ShellFileUploadButton({
  wsRef,
  terminalRef,
  isConnected,
  className,
  iconClassName,
}: ShellFileUploadButtonProps) {
  const { t } = useTranslation('settings');
  const inputRef = useRef<HTMLInputElement>(null);
  // Progress, completion or failure of the last upload. It is shown outside the terminal, since
  // writing into it would corrupt a full-screen CLI.
  const [toast, setToast] = useState<UploadToast | null>(null);
  const isUploading = toast?.status === 'uploading';

  useEffect(() => {
    if (!toast || toast.status === 'uploading') return;
    const delay = toast.status === 'done' ? DONE_VISIBLE_MS : ERROR_VISIBLE_MS;
    const timeoutId = window.setTimeout(() => setToast(null), delay);
    return () => window.clearTimeout(timeoutId);
  }, [toast]);

  const handleChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    // Reset so that picking the same file again fires another change event.
    event.target.value = '';
    const terminal = terminalRef.current;
    // Remembered to tell afterwards whether this is still the same connection.
    const socket = wsRef.current;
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

      // A disconnect or session switch during the upload swaps or closes the socket while the
      // terminal can stay: pasting then would lose the path or type it into another session.
      if (
        terminalRef.current !== terminal ||
        wsRef.current !== socket ||
        socket?.readyState !== WebSocket.OPEN
      ) {
        setToast({ status: 'error', message: t('terminalShortcuts.uploadFileNotInserted') });
        return;
      }

      // One paste per file, so a CLI that recognises pasted paths sees each on its own.
      // No Enter: the user adds their text and submits.
      for (const attachment of body.attachments) {
        terminal.paste(escapePath(attachment.path));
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
            <div role="alert" className={`${TOAST_CLASS} border-red-700 bg-red-600 text-white`}>
              {toast.message}
            </div>
          ) : (
            <div role="status" className={`${TOAST_CLASS} border-border bg-card text-foreground`}>
              <div className="flex items-center justify-between gap-3">
                <span className="truncate font-medium">{toast.summary}</span>
                <span className="shrink-0 tabular-nums text-muted-foreground">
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
