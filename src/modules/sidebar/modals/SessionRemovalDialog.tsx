import { useId, useLayoutEffect, useRef } from 'react';
import type { TFunction } from 'i18next';

import type { PendingSessionRemoval } from '@/shared/types';
import { Button, Dialog, DialogContent } from '@/shared/ui';

type SessionRemovalDialogProps = {
  removal: PendingSessionRemoval;
  onClose: () => void;
  onConfirm: (includeDescendants: boolean) => void;
  onRetry: () => void;
  t: TFunction;
};

/** Gives the sidebar's Projects, Conversations and Archive rows the same removal choices. */
export function SessionRemovalDialog({ removal, onClose, onConfirm, onRetry, t }: SessionRemovalDialogProps) {
  // Capture before child autofocus; cancellation unmounts this always-open dialog.
  const opener = useRef(document.activeElement as HTMLElement | null);
  useLayoutEffect(() => () => {
    if (opener.current?.isConnected) opener.current.focus();
  }, []);
  const titleId = useId();
  const descriptionId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const { hardDelete, preview, sessionTitle, status } = removal;
  const branch = Boolean(preview && preview.sessionCount > 1);
  const submitting = status === 'submitting';

  const singleAction = (
    <Button
      type="button"
      variant={hardDelete ? 'destructive' : 'default'}
      disabled={submitting || Boolean(preview?.singleBlockers.length)}
      onClick={() => onConfirm(false)}
      autoFocus={!hardDelete && status === 'ready'}
    >
      {hardDelete
        ? t(branch ? 'deleteConfirmation.deleteThisSession' : 'deleteConfirmation.deleteSessionPermanently')
        : t('deleteConfirmation.archiveThisSession')}
    </Button>
  );
  const blockers = preview?.branchBlockers.length ? preview.branchBlockers : preview?.singleBlockers;
  const blockerTitles = blockers?.slice(0, 3).map((session) => session.title).join(', ');
  const additionalBlockers = (blockers?.length ?? 0) - 3;

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !submitting) onClose(); }}>
      <DialogContent
        initialFocusRef={hardDelete ? cancelRef : undefined}
        role="alertdialog"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        className="w-[calc(100%-2rem)] max-w-md max-h-[calc(100dvh-2rem)] overflow-y-auto"
      >
        <div className="space-y-3 p-5">
          <h2 id={titleId} className="text-base font-semibold">
            {hardDelete ? t('deleteConfirmation.deleteSession') : t('deleteConfirmation.archiveSessionTitle')}
          </h2>
          <div id={descriptionId} className="space-y-2 text-sm text-muted-foreground">
            <p className="break-words font-medium text-foreground">{sessionTitle || t('sessions.unnamed')}</p>
            {status === 'checking' && <p role="status">{t('deleteConfirmation.checkingBranch')}</p>}
            {status === 'failed' && <p role="alert">{t('deleteConfirmation.removalPreviewFailed')}</p>}
            {preview && (
              <>
                {branch && <p>{t('deleteConfirmation.branchDescendants', { count: preview.sessionCount - 1 })}</p>}
                {hardDelete && <p>{t('deleteConfirmation.deleteSessionNotice', 'The session and its history will be removed. This cannot be undone.')}</p>}
                {hardDelete && preview.archivedDescendantCount > 0 && (
                  <p>{t('deleteConfirmation.archivedDescendants', { count: preview.archivedDescendantCount })}</p>
                )}
                {blockerTitles && (
                  <p className="break-words text-foreground">
                    {t(preview.branchBlockers.length
                      ? 'deleteConfirmation.branchHistoryInUse'
                      : 'deleteConfirmation.singleHistoryInUse', { sessions: blockerTitles })}
                    {' '}
                    {additionalBlockers > 0 && t('deleteConfirmation.moreHistoryDependents', { count: additionalBlockers })}
                  </p>
                )}
              </>
            )}
          </div>
        </div>
        <div className="flex flex-wrap justify-end gap-2 border-t border-border bg-muted/25 p-4">
          {preview && singleAction}
          {status === 'failed' && (
            <Button type="button" onClick={onRetry}>{t('deleteConfirmation.retryRemovalPreview')}</Button>
          )}
          {branch && preview && (
            <Button
              type="button"
              variant="outline"
              className={hardDelete ? 'text-red-600 dark:text-red-400' : undefined}
              disabled={submitting || preview.branchBlockers.length > 0}
              onClick={() => onConfirm(true)}
            >
              {t(hardDelete ? 'deleteConfirmation.deleteBranch' : 'deleteConfirmation.archiveBranch', { count: preview.sessionCount })}
            </Button>
          )}
          <Button ref={cancelRef} type="button" variant="ghost" disabled={submitting} onClick={onClose}>
            {t('actions.cancel')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
