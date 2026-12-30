import { FileDiff, FileText, X } from 'lucide-react';
import { useId } from 'react';
import type { KeyboardEvent, MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/shared/utils';

type SidePanelFileTabProps = {
  /** The DOM id of the tab, which its panel names itself by. */
  id: string;
  /** The file's key among the open files. */
  fileKey: string;
  /** What the tab reads: the file's name, with its folder when two open files share the name. */
  label: string;
  /** The whole path, for the tooltip. */
  path: string;
  isDiff: boolean;
  isUnsaved: boolean;
  isSelected: boolean;
  onSelect: (fileKey: string) => void;
  onClose: (fileKey: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
};

/**
 * Rendered by WorkspaceSidePanel for one open file in the panel's tab strip:
 * the file's name, a mark when it is a diff or holds unsaved text, and a
 * button to close it.
 */
export default function SidePanelFileTab({
  id,
  fileKey,
  label,
  path,
  isDiff,
  isUnsaved,
  isSelected,
  onSelect,
  onClose,
  onKeyDown,
}: SidePanelFileTabProps) {
  const { t } = useTranslation();
  // Names the close button's file for screen readers. The button itself is called "Close file",
  // so that it does not answer to the file's name as the tab does.
  const labelId = useId();
  const closeLabel = t('workspaceViews.closeFile', { defaultValue: 'Close file' });
  const unsavedLabel = t('workspaceViews.unsavedFile', { defaultValue: 'Unsaved changes' });
  const Icon = isDiff ? FileDiff : FileText;

  // A middle click closes a tab, as it does in a browser and on the session tabs.
  const closeOnMiddleClick = (event: MouseEvent<HTMLDivElement>) => {
    if (event.button === 1) {
      event.preventDefault();
      onClose(fileKey);
    }
  };

  return (
    <div
      onAuxClick={closeOnMiddleClick}
      className={cn(
        'group flex h-7 min-w-0 max-w-48 shrink-0 items-center rounded-md transition-colors',
        isSelected ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
      )}
    >
      <button
        type="button"
        role="tab"
        id={id}
        // Read by the strip's key handler to know which file Delete closes.
        data-file-key={fileKey}
        aria-selected={isSelected}
        tabIndex={isSelected ? 0 : -1}
        title={path}
        onClick={() => onSelect(fileKey)}
        onKeyDown={onKeyDown}
        className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-md pl-2 pr-1 text-left text-[13px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
      >
        <Icon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
        <span id={labelId} className="truncate">{label}</span>
        {isDiff && (
          <span className="shrink-0 rounded border border-border/70 px-1 text-[10px] leading-4 text-muted-foreground">
            {t('workspaceViews.diffTab', { defaultValue: 'diff' })}
          </span>
        )}
        {isUnsaved && (
          <>
            <span aria-hidden="true" title={unsavedLabel} className="h-2 w-2 shrink-0 rounded-full bg-amber-500" />
            {/* Read as part of the tab's name. The editor has the one image that says the same
                for the file on screen; a second one here would be the same thing twice. */}
            <span className="sr-only">{unsavedLabel}</span>
          </>
        )}
      </button>

      <button
        type="button"
        aria-label={closeLabel}
        aria-describedby={labelId}
        title={closeLabel}
        // Reachable by Tab on the tab in front only, so the strip stays one stop per tab.
        tabIndex={isSelected ? 0 : -1}
        onClick={() => onClose(fileKey)}
        className={cn(
          'mr-1 h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground outline-none hover:bg-foreground/10 hover:text-foreground focus-visible:flex focus-visible:ring-2 focus-visible:ring-primary/60',
          isSelected ? 'flex' : 'hidden group-hover:flex',
        )}
      >
        <X aria-hidden="true" className="h-3 w-3" />
      </button>
    </div>
  );
}
