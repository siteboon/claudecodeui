import { FileText, Maximize2, Minimize2, X } from 'lucide-react';
import { useId } from 'react';
import type { KeyboardEvent, PointerEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import type { WorkspacePanelFront } from '@/shared/types';
import { cn } from '@/shared/utils';

type WorkspaceSidePanelProps = {
  /** Whether the panel has something to show: an open tool, or a file docked in it. */
  isOpen: boolean;
  /** Whether the panel takes the whole width, over the main view: a phone, a narrow window, or expanded. */
  isCovering: boolean;
  isExpanded: boolean;
  /** Whether there is room to show the panel beside the main view, so that expanding it is a choice. */
  canExpand: boolean;
  /** The width in pixels while the panel is beside the main view. */
  width: number;
  /** The least and the most the handle can set the width to, which it reports to assistive technology. */
  minWidth: number;
  maxWidth: number;
  /** The name of the open tool, for its tab; null while no tool is open. */
  toolLabel: string | null;
  /** The file docked in the panel, for its tab; null while none is. */
  file: { name: string; path: string } | null;
  /** Which of the two is on screen when both are open. */
  front: WorkspacePanelFront;
  /** A file is open but floats over the page, so its place here must stay out of its way. */
  isFileFloating: boolean;
  onFrontChange: (front: WorkspacePanelFront) => void;
  onToggleExpand: () => void;
  onClose: () => void;
  onResizeStart: (event: PointerEvent<HTMLElement>) => void;
  /** Makes the panel wider (positive) or narrower by that many pixels, for the handle's arrow keys. */
  onResizeBy: (pixels: number) => void;
  toolContent: ReactNode;
  fileContent: ReactNode;
};

/** How far one press of an arrow key on the handle moves it. */
const KEYBOARD_RESIZE_STEP = 24;

const PANEL_BUTTON_CLASS_NAME = 'flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/60';

/**
 * Rendered by WorkspaceMain to the right of the main view: the panel a tool
 * opens in, with a handle to drag its width, a tab for the tool and one for an
 * open file, and buttons to expand and close it.
 *
 * The panel's content is always rendered, in the same place, whether the panel
 * is open or not: a tool keeps what the user left in it, and the editor keeps
 * its unsaved text. While the panel is closed its boxes give up their own
 * layout (`contents`), so an editor that floats over the page is not hidden
 * along with them.
 */
export default function WorkspaceSidePanel({
  isOpen,
  isCovering,
  isExpanded,
  canExpand,
  width,
  minWidth,
  maxWidth,
  toolLabel,
  file,
  front,
  isFileFloating,
  onFrontChange,
  onToggleExpand,
  onClose,
  onResizeStart,
  onResizeBy,
  toolContent,
  fileContent,
}: WorkspaceSidePanelProps) {
  const { t } = useTranslation();
  const idPrefix = useId();
  const toolTabId = `${idPrefix}-tool-tab`;
  const fileTabId = `${idPrefix}-file-tab`;
  const panelLabel = t('workspaceViews.sidePanel', { defaultValue: 'Side panel' });
  const expandLabel = isExpanded
    ? t('workspaceViews.restorePanel', { defaultValue: 'Show beside the session' })
    : t('workspaceViews.expandPanel', { defaultValue: 'Expand to full width' });
  const closeLabel = t('workspaceViews.closePanel', { defaultValue: 'Close side panel' });
  const resizeLabel = t('workspaceViews.resizePanel', { defaultValue: 'Resize side panel' });

  const isDocked = isOpen && !isCovering;

  const handleResizeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // The handle is the panel's left edge: moving it left makes the panel wider.
    if (event.key === 'ArrowLeft') onResizeBy(KEYBOARD_RESIZE_STEP);
    else if (event.key === 'ArrowRight') onResizeBy(-KEYBOARD_RESIZE_STEP);
    else return;
    event.preventDefault();
  };

  // The tabs are one stop for the Tab key; the arrow keys, Home and End move between them and
  // bring the tab they land on to the front.
  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const tabList = event.currentTarget.closest('[role="tablist"]');
    if (!tabList) return;

    const tabButtons = Array.from(tabList.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const currentIndex = tabButtons.indexOf(event.currentTarget);
    let nextIndex: number;

    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % tabButtons.length;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + tabButtons.length) % tabButtons.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = tabButtons.length - 1;
    else return;

    event.preventDefault();
    tabButtons[nextIndex]?.focus();
    tabButtons[nextIndex]?.click();
  };

  const tabClassName = (isSelected: boolean) => cn(
    'flex h-7 min-w-0 items-center gap-1.5 rounded-md px-2 text-[13px] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary/60',
    isSelected ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
  );

  let fileFrameClassName = 'hidden';
  if (isFileFloating) fileFrameClassName = 'contents';
  else if (isOpen && file !== null && front === 'file') fileFrameClassName = 'h-full';

  return (
    <div
      role={isOpen ? 'complementary' : undefined}
      aria-label={isOpen ? panelLabel : undefined}
      data-workspace-side-panel={isOpen ? '' : undefined}
      className={isOpen ? cn('flex h-full min-w-0', isCovering ? 'flex-1' : 'shrink-0') : 'contents'}
      style={isDocked ? { width: `${width}px` } : undefined}
    >
      {isDocked && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={resizeLabel}
          aria-valuenow={Math.round(width)}
          aria-valuemin={minWidth}
          aria-valuemax={Math.round(Number.isFinite(maxWidth) ? maxWidth : Math.max(width, minWidth))}
          title={resizeLabel}
          tabIndex={0}
          onPointerDown={onResizeStart}
          onKeyDown={handleResizeKeyDown}
          // `touch-none` keeps a finger on the handle a drag of it, not a scroll of the page.
          className="group relative w-1 shrink-0 cursor-col-resize touch-none bg-border/60 outline-none transition-colors hover:bg-primary focus-visible:bg-primary"
        >
          {/* A wider strip to grab than the line that shows. */}
          <div className="absolute inset-y-0 -left-1 -right-1" />
        </div>
      )}

      <div className={isOpen ? 'flex h-full min-w-0 flex-1 flex-col bg-background' : 'contents'}>
        {isOpen && (
          <div className={cn('flex shrink-0 items-center gap-1 border-b border-border/60 px-1.5', canExpand ? 'h-9' : 'h-11')}>
            <div
              role="tablist"
              aria-label={t('workspaceViews.sidePanelTabs', { defaultValue: 'Open in the side panel' })}
              className="flex min-w-0 flex-1 items-center gap-0.5"
            >
              {toolLabel !== null && (
                <button
                  type="button"
                  role="tab"
                  id={toolTabId}
                  aria-selected={front === 'tool'}
                  tabIndex={front === 'tool' ? 0 : -1}
                  onClick={() => onFrontChange('tool')}
                  onKeyDown={handleTabKeyDown}
                  className={cn(tabClassName(front === 'tool'), 'shrink-0')}
                >
                  {toolLabel}
                </button>
              )}
              {file !== null && (
                <button
                  type="button"
                  role="tab"
                  id={fileTabId}
                  aria-selected={front === 'file'}
                  tabIndex={front === 'file' ? 0 : -1}
                  title={file.path}
                  onClick={() => onFrontChange('file')}
                  onKeyDown={handleTabKeyDown}
                  className={tabClassName(front === 'file')}
                >
                  <FileText aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{file.name}</span>
                </button>
              )}
            </div>

            {canExpand && (
              <button
                type="button"
                aria-label={expandLabel}
                title={expandLabel}
                aria-pressed={isExpanded}
                onClick={onToggleExpand}
                className={PANEL_BUTTON_CLASS_NAME}
              >
                {isExpanded
                  ? <Minimize2 aria-hidden="true" className="h-3.5 w-3.5" />
                  : <Maximize2 aria-hidden="true" className="h-3.5 w-3.5" />}
              </button>
            )}
            <button
              type="button"
              aria-label={closeLabel}
              title={closeLabel}
              onClick={onClose}
              // Without room beside the main view this button is the way back to it, by touch too.
              className={cn(PANEL_BUTTON_CLASS_NAME, !canExpand && 'h-11 w-11')}
            >
              <X aria-hidden="true" className="h-4 w-4" />
            </button>
          </div>
        )}

        <div className={isOpen ? 'min-h-0 flex-1 overflow-hidden' : 'contents'}>
          <div
            role={isOpen && toolLabel !== null ? 'tabpanel' : undefined}
            aria-labelledby={isOpen && toolLabel !== null ? toolTabId : undefined}
            className={isOpen && front === 'tool' ? 'h-full' : 'hidden'}
          >
            {toolContent}
          </div>
          <div
            role={isOpen && file !== null ? 'tabpanel' : undefined}
            aria-labelledby={isOpen && file !== null ? fileTabId : undefined}
            className={fileFrameClassName}
          >
            {fileContent}
          </div>
        </div>
      </div>
    </div>
  );
}
