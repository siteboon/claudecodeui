import { useTranslation } from 'react-i18next';

import type { AttachmentUploadProgress as UploadProgress } from '@/shared/types';

type AttachmentUploadProgressProps = {
  progress: UploadProgress;
};

const MEGABYTE = 1024 * 1024;

/**
 * Used by the chat composer while a send uploads its attachments: a bar with
 * the bytes sent, then "processing" once the bytes are out and the server is
 * storing them.
 */
export default function AttachmentUploadProgress({ progress }: AttachmentUploadProgressProps) {
  const { t, i18n } = useTranslation('chat');
  const { sent, total } = progress;
  const done = total > 0 && sent >= total;
  const ratio = total > 0 ? Math.min(1, sent / total) : 0;
  const size = new Intl.NumberFormat(i18n.resolvedLanguage, { maximumFractionDigits: 1, minimumFractionDigits: 1 });
  const label = done
    ? t('input.upload.processing')
    : t('input.upload.progress', {
      sent: size.format(sent / MEGABYTE),
      total: size.format(total / MEGABYTE),
      percent: Math.round(ratio * 100),
    });

  return (
    <div className="rounded-xl bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
      <div>{label}</div>
      <div
        role="progressbar"
        aria-label={t('input.upload.label')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(ratio * 100)}
        className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-muted"
      >
        <div className="h-full rounded-full bg-primary transition-[width] duration-200" style={{ width: `${ratio * 100}%` }} />
      </div>
    </div>
  );
}
