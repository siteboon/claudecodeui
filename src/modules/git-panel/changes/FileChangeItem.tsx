import { ChevronRight, RefreshCw, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { FileStatusCode } from '@/shared/types';
import { getStatusBadgeClass, getStatusLabelKey } from '@/modules/git-panel/utils/gitPanelUtils';
import GitDiffViewer from '@/modules/git-panel/GitDiffViewer';

type FileChangeItemProps = {
  filePath: string;
  status: FileStatusCode;
  isMobile: boolean;
  isExpanded: boolean;
  isSelected: boolean;
  /** Unified diff once loaded; undefined while loading or after a failed load. */
  diff?: string;
  /** Why the diff could not be loaded, shown while there is no diff. */
  loadError?: string;
  wrapText: boolean;
  onToggleSelected: (filePath: string) => void;
  onToggleExpanded: (filePath: string) => void;
  onOpenFile: (filePath: string) => void;
  onToggleWrapText: () => void;
  onRequestFileAction: (filePath: string, status: FileStatusCode) => void;
};

/** Rendered by FileChangeList for one changed file, with its status badge, row actions and expandable diff. */
export default function FileChangeItem({
  filePath,
  status,
  isMobile,
  isExpanded,
  isSelected,
  diff,
  loadError,
  wrapText,
  onToggleSelected,
  onToggleExpanded,
  onOpenFile,
  onToggleWrapText,
  onRequestFileAction,
}: FileChangeItemProps) {
  const { t } = useTranslation();
  const statusLabel = t(getStatusLabelKey(status));
  const badgeClass = getStatusBadgeClass(status);

  return (
    <div className="border-b border-border last:border-0">
      <div className={`flex items-center transition-colors hover:bg-accent/50 ${isMobile ? 'px-2 py-1.5' : 'px-3 py-2'}`}>
        <input
          type="checkbox"
          checked={isSelected}
          onChange={() => onToggleSelected(filePath)}
          onClick={(event) => event.stopPropagation()}
          className={`rounded border-border bg-background text-primary checked:bg-primary focus:ring-primary/40 ${isMobile ? 'mr-1.5' : 'mr-2'}`}
        />

        <div className="flex min-w-0 flex-1 items-center">
          <button
            onClick={(event) => {
              event.stopPropagation();
              onToggleExpanded(filePath);
            }}
            className={`cursor-pointer rounded p-0.5 hover:bg-accent ${isMobile ? 'mr-1' : 'mr-2'}`}
            title={isExpanded ? t('git:item.collapseDiff') : t('git:item.expandDiff')}
          >
            <ChevronRight className={`h-3 w-3 transition-transform duration-200 ease-in-out ${isExpanded ? 'rotate-90' : 'rotate-0'}`} />
          </button>

          <span
            className={`flex-1 truncate ${isMobile ? 'text-xs' : 'text-sm'} cursor-pointer hover:text-primary hover:underline`}
            onClick={(event) => {
              event.stopPropagation();
              onOpenFile(filePath);
            }}
            title={t('git:item.openFileTitle')}
          >
            {filePath}
          </span>

          <span className="flex items-center gap-1">
            {(status === 'M' || status === 'D' || status === 'U') && (
              <button
                onClick={(event) => {
                  event.stopPropagation();
                  onRequestFileAction(filePath, status);
                }}
                className={`${isMobile ? 'px-2 py-1 text-xs' : 'p-1'} flex items-center gap-1 rounded font-medium text-destructive hover:bg-destructive/10`}
                title={status === 'U' ? t('git:item.deleteUntrackedTitle') : t('git:item.discardChangesTitle')}
              >
                <Trash2 className="h-3 w-3" />
                {isMobile && <span>{status === 'U' ? t('git:item.deleteShort') : t('git:item.discardShort')}</span>}
              </button>
            )}

            <span
              className={`inline-flex h-5 w-5 items-center justify-center rounded border text-[10px] font-bold ${badgeClass}`}
              title={statusLabel}
            >
              {status}
            </span>
          </span>
        </div>
      </div>

      <div
        className={`duration-400 overflow-hidden bg-muted/50 transition-all ease-in-out ${isExpanded ? 'max-h-[600px] translate-y-0 opacity-100' : 'max-h-0 -translate-y-1 opacity-0'
          }`}
      >
        <div className="flex items-center justify-between border-b border-border p-2">
          <span className="flex items-center gap-2">
            <span className={`inline-flex h-5 w-5 items-center justify-center rounded border text-[10px] font-bold ${badgeClass}`}>
              {status}
            </span>
            <span className="text-sm font-medium text-foreground">{statusLabel}</span>
          </span>
          {isMobile && (
            <button
              onClick={(event) => {
                event.stopPropagation();
                onToggleWrapText();
              }}
              className="text-sm text-muted-foreground transition-colors hover:text-foreground"
              title={wrapText ? t('git:item.switchToScroll') : t('git:item.switchToWrap')}
            >
              {wrapText ? t('git:item.scroll') : t('git:item.wrap')}
            </button>
          )}
        </div>

        <div className="max-h-96 overflow-y-auto">
          {diff !== undefined ? (
            <GitDiffViewer diff={diff} isMobile={isMobile} wrapText={wrapText} />
          ) : loadError !== undefined ? (
            <p className="break-words p-3 text-xs text-muted-foreground">
              {t('git:compare.fileLoadError')} {loadError}
            </p>
          ) : (
            // Only animate while visible; a hidden spinner would keep the compositor busy.
            isExpanded && (
              <div className="flex h-16 items-center justify-center">
                <RefreshCw className="h-4 w-4 animate-spin text-muted-foreground" />
              </div>
            )
          )}
        </div>
      </div>
    </div>
  );
}
