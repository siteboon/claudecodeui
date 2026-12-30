import { X } from 'lucide-react';
import { useId, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';

import type { SessionTabView } from '@/shared/types';
import { cn } from '@/shared/utils';
import SessionTabIcon from '@/modules/project-workspace/SessionTabIcon';
import { useSessionTitleRename } from '@/modules/project-workspace/hooks/useSessionTitleRename';

type SessionTabProps = {
  tab: SessionTabView;
  onSelect: (tabId: string) => void;
  onClose: (tabId: string) => void;
  /** Persists a new title for a session; resolves false when the backend refuses it. */
  onRenameSession: (sessionId: string, summary: string) => Promise<boolean>;
};

/**
 * Rendered by WorkspaceSessionNav for one open session in the header's tab strip.
 * The tab in view can be renamed in place by double-clicking its title, which is
 * where the header's rename lives now that the title is a tab.
 */
export default function SessionTab({ tab, onSelect, onClose, onRenameSession }: SessionTabProps) {
  const { t } = useTranslation();
  const canRename = tab.isActive && !tab.isDraft;

  const {
    isEditing: isRenaming,
    draft: renameDraft,
    isSaving: isSavingRename,
    inputRef: renameInputRef,
    startEditing: startRenaming,
    updateDraft: updateRenameDraft,
    cancelEditing: cancelRenaming,
    handleInputKeyDown: handleRenameKeyDown,
  } = useSessionTitleRename({
    sessionId: canRename ? tab.id : null,
    currentTitle: tab.title,
    onRenameSession,
  });

  // Names the close button's tab for screen readers. The button itself is called "Close tab":
  // repeating the title in its name would make it answer to the title of every action that
  // shares words with it, such as "New Session".
  const titleId = useId();
  const closeLabel = t('sessionTabs.close', { defaultValue: 'Close tab' });
  const hoverTitle = canRename
    ? t('mainContent.renameSessionHint', { title: tab.title })
    : tab.projectName ? `${tab.title} · ${tab.projectName}` : tab.title;

  // A middle click closes a tab, as it does in a browser.
  const closeOnMiddleClick = (event: MouseEvent<HTMLDivElement>) => {
    if (event.button === 1 && tab.canClose) {
      event.preventDefault();
      onClose(tab.id);
    }
  };

  return (
    <div
      onAuxClick={closeOnMiddleClick}
      className={cn(
        // A set width, as browser tabs have, so the plus stays beside the last tab; when the strip
        // runs out of room the tabs narrow together.
        'group flex h-[30px] w-48 min-w-0 shrink items-center rounded-md transition-colors',
        tab.isActive
          ? 'bg-accent text-foreground'
          : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
      )}
    >
      {isRenaming ? (
        <input
          ref={renameInputRef}
          type="text"
          value={renameDraft}
          onChange={(event) => updateRenameDraft(event.target.value)}
          onKeyDown={handleRenameKeyDown}
          // Clicking anywhere else cancels, as the sidebar's rename does.
          onBlur={cancelRenaming}
          readOnly={isSavingRename}
          aria-busy={isSavingRename}
          aria-label={t('mainContent.renameSessionLabel')}
          enterKeyHint="done"
          className="mx-1 h-6 min-w-0 flex-1 rounded border border-border bg-background px-1.5 text-[13px] font-medium text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
        />
      ) : (
        <button
          type="button"
          role="tab"
          // Read by the strip's key handler to know which tab Delete closes.
          data-tab-id={tab.id}
          aria-selected={tab.isActive}
          // Only the tab in view is a tab stop; the arrow keys reach the others.
          tabIndex={tab.isActive ? 0 : -1}
          title={hoverTitle}
          onClick={() => onSelect(tab.id)}
          onDoubleClick={canRename ? startRenaming : undefined}
          className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-md pl-2 pr-1 text-left text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
        >
          <SessionTabIcon tab={tab} />
          {/* The title keeps room for a few letters: in a narrow tab the project chip gives way first. */}
          <span id={titleId} className={cn('min-w-[3ch] flex-1 truncate', tab.isActive ? 'font-semibold' : 'font-medium')}>
            {tab.title}
          </span>
          {tab.isOtherProject && tab.projectName && (
            <span className="min-w-0 max-w-20 shrink truncate rounded border border-border/70 px-1 text-[10px] leading-4 text-muted-foreground">
              {tab.projectName}
            </span>
          )}
          {tab.needsAttention && (
            <span
              role="img"
              aria-label={t('sessionTabs.needsAttention', { defaultValue: 'New activity' })}
              className="h-2 w-2 shrink-0 rounded-full bg-amber-500"
            />
          )}
        </button>
      )}

      {!isRenaming && tab.canClose && (
        <button
          type="button"
          aria-label={closeLabel}
          aria-describedby={titleId}
          title={closeLabel}
          // Reachable by Tab on the tab in view only, so the strip stays one stop per tab.
          tabIndex={tab.isActive ? 0 : -1}
          onClick={() => onClose(tab.id)}
          className={cn(
            'mr-1 h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground outline-none hover:bg-foreground/10 hover:text-foreground focus-visible:flex focus-visible:ring-2 focus-visible:ring-primary/60',
            tab.isActive ? 'flex' : 'hidden group-hover:flex',
          )}
        >
          <X aria-hidden="true" className="h-3 w-3" />
        </button>
      )}
    </div>
  );
}
