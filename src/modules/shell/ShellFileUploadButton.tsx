import { type ChangeEvent, type MutableRefObject, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Loader2, Paperclip } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { Terminal } from '@xterm/xterm';

import { api } from '@/shared/api';

const ERROR_VISIBLE_MS = 6000;

// The path lands on a shell or CLI prompt line, so spaces and metacharacters must stay literal.
// Stored paths are posix-normalized; a drive letter marks Windows, where backslash is no escape.
function escapePath(path: string): string {
  if (/^[A-Za-z]:\//.test(path)) {
    return /[^\w/.:-]/.test(path) ? `"${path}"` : path;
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
  // Blocks a second selection while one is in flight and drives the spinner.
  const [isUploading, setIsUploading] = useState(false);
  // The failure shown to the user; nothing is written into the terminal, which would corrupt a full-screen CLI.
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!error) return;
    const timeoutId = window.setTimeout(() => setError(null), ERROR_VISIBLE_MS);
    return () => window.clearTimeout(timeoutId);
  }, [error]);

  const handleChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    // Reset so that picking the same file again fires another change event.
    event.target.value = '';
    const terminal = terminalRef.current;
    // Remembered to tell afterwards whether this is still the same connection.
    const socket = wsRef.current;
    if (files.length === 0 || !terminal) return;

    setIsUploading(true);
    setError(null);
    try {
      const formData = new FormData();
      for (const file of files) formData.append('files', file);

      const response = await api.assets.uploadFiles(formData);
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
        setError(t('terminalShortcuts.uploadFileNotInserted'));
        return;
      }

      // One paste per file, so a CLI that recognises pasted paths sees each on its own.
      // No Enter: the user adds their text and submits.
      for (const attachment of body.attachments) {
        terminal.paste(escapePath(attachment.path));
        terminal.paste(' ');
      }
      terminal.focus();
    } catch (uploadError) {
      const reason = uploadError instanceof Error ? uploadError.message : String(uploadError);
      setError(`${t('terminalShortcuts.uploadFileFailed')}: ${reason}`);
    } finally {
      setIsUploading(false);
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
      {error &&
        createPortal(
          <div
            role="alert"
            className="fixed inset-x-4 top-16 z-50 mx-auto max-w-md rounded-md bg-red-600 px-3 py-2 text-xs text-white shadow-lg"
          >
            {error}
          </div>,
          document.body,
        )}
    </>
  );
}
