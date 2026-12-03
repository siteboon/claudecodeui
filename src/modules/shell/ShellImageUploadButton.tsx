import { type ChangeEvent, type MutableRefObject, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ImagePlus, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { Terminal } from '@xterm/xterm';

import { api } from '@/shared/api';

// SVG is left out: the assets route stores it, but the CLIs cannot view it as an image.
const ACCEPTED_IMAGE_TYPES = 'image/png,image/jpeg,image/gif,image/webp';
const ERROR_VISIBLE_MS = 6000;

type ShellImageUploadButtonProps = {
  terminalRef: MutableRefObject<Terminal | null>;
  isConnected: boolean;
  className: string;
  iconClassName: string;
};

/** Rendered by ShellHeader (desktop) and TerminalShortcutsPanel (mobile) to upload images and put their paths on the CLI's prompt line. */
export default function ShellImageUploadButton({
  terminalRef,
  isConnected,
  className,
  iconClassName,
}: ShellImageUploadButtonProps) {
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
    if (files.length === 0 || !terminal) return;

    setIsUploading(true);
    setError(null);
    try {
      const formData = new FormData();
      for (const file of files) formData.append('images', file);

      const response = await api.assets.uploadImages(formData);
      const body = (await response.json().catch(() => null)) as
        | { images?: { path: string }[]; error?: string }
        | null;
      if (!response.ok || !body?.images) {
        throw new Error(body?.error || `HTTP ${response.status}`);
      }

      // The shell may have been replaced while uploading; never type into another session.
      if (terminalRef.current !== terminal) return;

      // One paste per image, so a CLI that recognises pasted image paths sees each on its own.
      // No Enter: the user adds their text and submits.
      for (const image of body.images) {
        terminal.paste(/\s/.test(image.path) ? `"${image.path}"` : image.path);
        terminal.paste(' ');
      }
      terminal.focus();
    } catch (uploadError) {
      const reason = uploadError instanceof Error ? uploadError.message : String(uploadError);
      setError(`${t('terminalShortcuts.uploadImageFailed')}: ${reason}`);
    } finally {
      setIsUploading(false);
    }
  };

  const label = t('terminalShortcuts.uploadImage');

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
          <ImagePlus className={iconClassName} aria-hidden="true" />
        )}
      </button>
      <input
        ref={inputRef}
        type="file"
        accept={ACCEPTED_IMAGE_TYPES}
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
