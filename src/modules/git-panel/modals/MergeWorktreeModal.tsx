import { ArrowRight, GitMerge, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { MergeWorktreeOptions, WorktreeInfo } from '@/shared/types';

type MergeWorktreeModalProps = {
  /** Worktree being merged; null keeps the modal closed. */
  worktree: WorktreeInfo | null;
  /** Merge target — the branch checked out in the main worktree. */
  baseBranch: string | null;
  isMerging: boolean;
  onClose: () => void;
  onMerge: (worktreePath: string, options: MergeWorktreeOptions) => Promise<boolean>;
};

/** Rendered by WorktreesView to confirm merging a worktree branch into the base branch. */
export default function MergeWorktreeModal({
  worktree,
  baseBranch,
  isMerging,
  onClose,
  onMerge,
}: MergeWorktreeModalProps) {
  const { t } = useTranslation();
  const [squash, setSquash] = useState(true);
  // Null means the commit message follows the current branch, mode and locale.
  const [messageOverride, setMessageOverride] = useState<string | null>(null);
  const [removeAfterMerge, setRemoveAfterMerge] = useState(true);
  // Changing the worktree must discard all destructive action choices.
  const [previousWorktree, setPreviousWorktree] = useState(worktree);
  if (worktree && previousWorktree !== worktree) {
    setPreviousWorktree(worktree);
    setSquash(true);
    setRemoveAfterMerge(true);
    setMessageOverride(null);
  }
  const message = messageOverride ?? (worktree?.branch
    ? t(squash ? 'git:merge.defaultSquash' : 'git:merge.defaultMerge', { branch: worktree.branch })
    : '');
  const handleSquashChange = (nextSquash: boolean) => setSquash(nextSquash);

  const handleMerge = async () => {
    if (!worktree) {
      return;
    }

    const success = await onMerge(worktree.path, {
      squash,
      message: message.trim(),
      removeAfterMerge,
    });
    if (success) {
      onClose();
    }
  };

  if (!worktree) {
    return null;
  }

  const commitLabel = t('git:merge.commitsCount', { count: worktree.ahead });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="fixed inset-0 bg-black/60 backdrop-blur-sm" onClick={onClose} />
      <div
        className="relative w-full max-w-md overflow-hidden rounded-xl border border-border bg-card shadow-2xl"
        role="dialog"
        aria-modal="true"
        aria-labelledby="merge-worktree-title"
      >
        <div className="p-6">
          <h3 id="merge-worktree-title" className="mb-1 text-lg font-semibold text-foreground">
            {t('git:merge.title')}
          </h3>

          {/* branch → base branch summary */}
          <div className="mb-4 flex items-center gap-2 text-sm">
            <span className="max-w-[45%] truncate rounded-md bg-primary/10 px-2 py-1 font-mono text-primary">
              {worktree.branch}
            </span>
            <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span className="max-w-[45%] truncate rounded-md bg-muted px-2 py-1 font-mono text-foreground/80">
              {baseBranch}
            </span>
            <span className="ml-auto shrink-0 text-xs text-muted-foreground">{commitLabel}</span>
          </div>

          <label className="mb-3 flex cursor-pointer items-start gap-2 text-sm text-foreground/80">
            <input
              type="checkbox"
              checked={squash}
              onChange={(event) => handleSquashChange(event.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-border accent-primary"
            />
            <span>
              {t('git:merge.squashLabel')}
              <span className="block text-xs text-muted-foreground">
                {t('git:merge.squashDesc', { count: worktree.ahead, branch: baseBranch })}
              </span>
            </span>
          </label>

          <div className="mb-3">
            <label htmlFor="merge-worktree-message" className="mb-2 block text-sm font-medium text-foreground/80">
              {t('git:merge.messageLabel')}
            </label>
            <textarea
              id="merge-worktree-message"
              value={message}
              onChange={(event) => {
                setMessageOverride(event.target.value);
              }}
              rows={2}
              className="w-full resize-none rounded-xl border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary/30 focus:outline-none focus:ring-2 focus:ring-primary/20"
            />
          </div>

          <label className="mb-4 flex cursor-pointer items-start gap-2 text-sm text-foreground/80">
            <input
              type="checkbox"
              checked={removeAfterMerge}
              onChange={(event) => setRemoveAfterMerge(event.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-border accent-primary"
            />
            <span>
              {t('git:merge.cleanupLabel')}
              <span className="block text-xs text-muted-foreground">
                {t('git:merge.cleanupDesc')}
              </span>
            </span>
          </label>

          <div className="flex justify-end space-x-3">
            <button
              onClick={onClose}
              className="rounded-lg px-4 py-2 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              {t('git:confirm.cancel')}
            </button>
            <button
              onClick={() => void handleMerge()}
              disabled={isMerging || !message.trim()}
              className="flex items-center space-x-2 rounded-lg bg-primary px-4 py-2 text-sm text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isMerging ? (
                <>
                  <RefreshCw className="h-3 w-3 animate-spin" />
                  <span>{t('git:merge.merging')}</span>
                </>
              ) : (
                <>
                  <GitMerge className="h-3 w-3" />
                  <span>{squash ? t('git:merge.squashAndMerge') : t('git:merge.merge')}</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
