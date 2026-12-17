import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/shared/ui';

type ImportedProfile = { role?: string; memory?: string };

const CREDENTIAL = /(?:password|api[ _-]?key|secret|token|authorization)["']?\s*[:=]\s*\S|\bbearer\s+\S+|(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[\w-]{10,}|-----BEGIN [\w ]*PRIVATE KEY-----/i;

/** BotList previews user-selected files locally before replacing fields in its unsaved draft. */
export function BotProfileImport({ onApply }: { onApply: (profile: ImportedProfile) => void }) {
  const { t } = useTranslation('sidebar', { keyPrefix: 'bots.importProfile' });
  // Keep the entire selection separate from the draft until both files pass review.
  const [preview, setPreview] = useState<ImportedProfile | 'reading' | 'invalid' | 'secret' | null>(null);

  async function inspect(files: File[]) {
    if (!files.length) return;
    setPreview('reading');
    const fields: ImportedProfile = {};
    try {
      if (files.length > 2) return setPreview('invalid');
      for (const file of files) {
        const key = file.name === 'SOUL.md' ? 'role' : file.name === 'MEMORY.md' ? 'memory' : null;
        const limit = key === 'role' ? 8000 : 32000;
        if (!key || fields[key] !== undefined || file.size > limit * 4) return setPreview('invalid');
        const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
        if (!text.trim() || text.length > limit || text.includes('\0')) return setPreview('invalid');
        if (CREDENTIAL.test(text)) return setPreview('secret');
        fields[key] = text;
      }
      setPreview(fields);
    } catch {
      setPreview('invalid');
    }
  }

  return (
    <details className="min-w-0 space-y-2 text-sm">
      <summary className="cursor-pointer font-medium">{t('label')}</summary>
      <p className="text-xs text-muted-foreground">{t('hint')}</p>
      <input type="file" multiple accept=".md" aria-label={t('label')} className="w-full text-xs"
        disabled={preview === 'reading'} onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          void inspect(files);
        }} />
      {(preview === 'invalid' || preview === 'secret') && (
        <p role="alert" className="text-xs text-destructive">{t(preview)}</p>
      )}
      {preview && typeof preview === 'object' && (
        <>
          {Object.entries(preview).map(([key, text]) => (
            <div key={key} className="rounded-md bg-muted p-2 text-xs">
              <strong>{key === 'role' ? 'SOUL.md' : 'MEMORY.md'}</strong>
              <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words font-sans">{text}</pre>
            </div>
          ))}
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => setPreview(null)}>{t('cancel')}</Button>
            <Button type="button" size="sm" onClick={() => {
              onApply(preview);
              setPreview(null);
            }}>{t('apply')}</Button>
          </div>
        </>
      )}
    </details>
  );
}
