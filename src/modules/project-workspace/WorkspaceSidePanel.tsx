import { Maximize2, Minimize2, X } from 'lucide-react';
import { useEffect, useId, useRef } from 'react';
import type { KeyboardEvent, PointerEvent, ReactNode, WheelEvent } from 'react';
import { useTranslation } from 'react-i18next';

import type { WorkspacePanelFront } from '@/shared/types';
import { cn } from '@/shared/utils';
import SidePanelFileTab from '@/modules/project-workspace/SidePanelFileTab';

/** One open file as the panel draws its tab. */
type SidePanelFile = {
  key: string;
  label: string;
  path: string;
  isDiff: boolean;
  isUnsaved: boolean;
};

/**
 * One mounted editor and where it is: in front of the panel, floating over the page by itself,
 * or out of sight (behind another tab, stowed, or of another project).
 */
type SidePanelEditor = {
  key: string;
  placement: 'front' | 'floating' | 'hidden';
  content: ReactNode;
};

type WorkspaceSidePanelProps = {
  /** Whether the panel has something to show: an open tool, or files docked in it. */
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
  /** The files that are tabs of the panel, in tab order; empty while none is docked in it. */
  files: SidePanelFile[];
  /** Whether the tool or a file is on screen. */
  front: WorkspacePanelFront;
  /** The file whose tab is in front of the other files. On screen when `front` is the files. */
  frontFileKey: string | null;
  /** Every mounted editor, also those that are no tab here. Their order must not change: see below. */
  editors: SidePanelEditor[];
  onSelectTool: () => void;
  onSelectFile: (fileKey: string) => void;
  onCloseFile: (fileKey: string) => void;
  onToggleExpand: () => void;
  onClose: () => void;
  onResizeStart: (event: PointerEvent<HTMLElement>) => void;
  /** True while the handle is dragged: the pointer can run ahead of the handle, which must stay lit. */
  isResizing: boolean;
  /** Makes the panel wider (positive) or narrower by that many pixels, for the handle's arrow keys. */
  onResizeBy: (pixels: number) => void;
  toolContent: ReactNode;
};

/** How far one press of an arrow key on the handle moves it. */
const KEYBOARD_RESIZE_STEP = 24;

const PANEL_BUTTON_CLASS_NAME = 'flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/60';

/**
 * Rendered by WorkspaceMain to the right of the main view: the panel a tool
 * opens in, with a handle to drag its width, a tab for the tool and one for
 * each open file, and buttons to expand and close it.
 *
 * The panel's content is always rendered, in the same place, whether the panel
 * is open or not: a tool keeps what the user left in it, and each editor keeps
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
  files,
  front,
  frontFileKey,
  editors,
  onSelectTool,
  onSelectFile,
  onCloseFile,
  onToggleExpand,
  onClose,
  onResizeStart,
  isResizing,
  onResizeBy,
  toolContent,
}: WorkspaceSidePanelProps) {
  const { t } = useTranslation();
  const idPrefix = useId();
  const tabListRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const toolTabId = `${idPrefix}-tool-tab`;
  const fileTabId = (fileKey: string) => `${idPrefix}-file-tab-${files.findIndex((file) => file.key === fileKey)}`;
  const panelLabel = t('workspaceViews.sidePanel', { defaultValue: 'Side panel' });
  const expandLabel = isExpanded
    ? t('workspaceViews.restorePanel', { defaultValue: 'Show beside the session' })
    : t('workspaceViews.expandPanel', { defaultValue: 'Expand to full width' });
  const closeLabel = t('workspaceViews.closePanel', { defaultValue: 'Close side panel' });
  const resizeLabel = t('workspaceViews.resizePanel', { defaultValue: 'Resize side panel' });

  const isDocked = isOpen && !isCovering;
  const isToolInFront = front === 'tool';
  const selectedFileKey = isToolInFront ? null : frontFileKey;

  // The tabs scroll sideways once they no longer fit. The one in front is kept in sight, also
  // when it was brought there by something other than a click on it, such as a link in the chat,
  // and when the panel gets narrower around it.
  useEffect(() => {
    const selectedTab = tabListRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    selectedTab?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [front, frontFileKey, files.length, isOpen, isCovering, width]);

  // Whether the keyboard was last put on something in the panel. A file that closes takes its
  // tab, its close button and its editor out of the page, and no event says that the keyboard
  // was on one of them: it is simply left on nothing.
  const wasKeyboardInPanelRef = useRef(false);

  useEffect(() => {
    const noteWhereTheKeyboardWent = (event: FocusEvent) => {
      wasKeyboardInPanelRef.current = event.target instanceof Node && (panelRef.current?.contains(event.target) ?? false);
    };
    document.addEventListener('focusin', noteWhereTheKeyboardWent);
    return () => document.removeEventListener('focusin', noteWhereTheKeyboardWent);
  }, []);

  // When the tabs change and the keyboard is left on nothing, it moves to the tab now in
  // front. Never away from something it is on.
  const tabKeys = files.map((file) => file.key).join('\n');
  useEffect(() => {
    const focused = document.activeElement;
    if (wasKeyboardInPanelRef.current && (focused === null || focused === document.body)) {
      tabListRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    }
  }, [tabKeys]);

  const handleResizeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // The handle is the panel's left edge: moving it left makes the panel wider.
    if (event.key === 'ArrowLeft') onResizeBy(KEYBOARD_RESIZE_STEP);
    else if (event.key === 'ArrowRight') onResizeBy(-KEYBOARD_RESIZE_STEP);
    else return;
    event.preventDefault();
  };

  // The tabs are one stop for the Tab key; the arrow keys, Home and End move between them and
  // bring the tab they land on to the front. Delete closes the file of the tab it is pressed on.
  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const fileKey = event.currentTarget.dataset.fileKey;
    if (event.key === 'Delete' && fileKey !== undefined) {
      event.preventDefault();
      onCloseFile(fileKey);
      return;
    }

    const tabButtons = Array.from(tabListRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? []);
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

  // A mouse wheel has no sideways axis, so its up and down moves the tabs when they overflow.
  const handleTabListWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      event.currentTarget.scrollLeft += event.deltaY;
    }
  };

  return (
    <div
      ref={panelRef}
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
          data-resizing={isResizing ? '' : undefined}
          onPointerDown={onResizeStart}
          onKeyDown={handleResizeKeyDown}
          // At rest the handle is a hairline, the same as the other edges of the workspace. It is
          // raised over its neighbours so that the strip to grab reaches into both of them.
          // `touch-none` keeps a finger on the handle a drag of it, not a scroll of the page.
          className="group relative z-20 w-px shrink-0 cursor-col-resize touch-none bg-border/60 outline-none"
        >
          {/* A wider strip to grab than the line that shows. */}
          <div className="absolute inset-y-0 -left-1 -right-1" />
          {/* The accent line shows only while the handle is pointed at, focused or dragged. */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 -left-px w-[3px] bg-primary opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 group-data-[resizing]:opacity-100"
          />
        </div>
      )}

      <div className={isOpen ? 'flex h-full min-w-0 flex-1 flex-col bg-background' : 'contents'}>
        {isOpen && (
          <div className={cn('flex shrink-0 items-center gap-1 border-b border-border/60 px-1.5', canExpand ? 'h-9' : 'h-11')}>
            <div
              ref={tabListRef}
              role="tablist"
              aria-label={t('workspaceViews.sidePanelTabs', { defaultValue: 'Open in the side panel' })}
              onWheel={handleTabListWheel}
              className="scrollbar-hide flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto overscroll-x-contain"
            >
              {toolLabel !== null && (
                <button
                  type="button"
                  role="tab"
                  id={toolTabId}
                  aria-selected={isToolInFront}
                  tabIndex={isToolInFront ? 0 : -1}
                  onClick={onSelectTool}
                  onKeyDown={handleTabKeyDown}
                  className={cn(
                    'flex h-7 shrink-0 items-center rounded-md px-2 text-[13px] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary/60',
                    isToolInFront ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
                  )}
                >
                  {toolLabel}
                </button>
              )}
              {files.map((file) => (
                <SidePanelFileTab
                  key={file.key}
                  id={fileTabId(file.key)}
                  fileKey={file.key}
                  label={file.label}
                  path={file.path}
                  isDiff={file.isDiff}
                  isUnsaved={file.isUnsaved}
                  isSelected={file.key === selectedFileKey}
                  onSelect={onSelectFile}
                  onClose={onCloseFile}
                  onKeyDown={handleTabKeyDown}
                />
              ))}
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
            className={isOpen && isToolInFront ? 'h-full' : 'hidden'}
          >
            {toolContent}
          </div>
          {/* One box per editor, keyed by its file and never reordered: an editor that moved in
              the tree would be mounted again and lose its unsaved text. */}
          {editors.map((editor) => {
            const isFront = isOpen && editor.placement === 'front';
            let className = 'hidden';
            if (editor.placement === 'floating') className = 'contents';
            else if (isFront) className = 'h-full';
            return (
              <div
                key={editor.key}
                role={isFront ? 'tabpanel' : undefined}
                aria-labelledby={isFront ? fileTabId(editor.key) : undefined}
                className={className}
              >
                {editor.content}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
