import { useCallback, useState, useEffect, useRef } from 'react';
import type { MouseEvent, MutableRefObject } from 'react';

import type { CodeEditorFile } from '@/shared/types';
import CodeEditor from '@/modules/code-editor/CodeEditor';

type EditorSidebarProps = {
  editingFile: CodeEditorFile | null;
  isMobile: boolean;
  editorExpanded: boolean;
  editorWidth: number;
  hasManualWidth: boolean;
  resizeHandleRef: MutableRefObject<HTMLDivElement | null>;
  onResizeStart: (event: MouseEvent<HTMLDivElement>) => void;
  onCloseEditor: () => void;
  onToggleEditorExpand: () => void;
  // Forwarded to CodeEditor so useEditorSidebar can refuse to swap a dirty
  // buffer for another file without asking.
  onUnsavedChangesChange?: (hasUnsavedChanges: boolean) => void;
  projectPath?: string;
  fillSpace?: boolean;
  /**
   * The editor sits inside a panel that has its own width, drag handle and
   * expand button: it fills that panel, shows no handle, and never pops itself
   * out for lack of room, which is the panel's call.
   */
  embedded?: boolean;
  /** Told whenever the editor leaves its place for the floating window, or comes back, so the host can give the place to something else. */
  onPoppedOutChange?: (poppedOut: boolean) => void;
  /**
   * False while the host keeps the docked editor mounted behind something else,
   * such as another tab of its panel. The editor then leaves Escape and
   * Ctrl/Cmd+S alone. A floating editor is always in view.
   */
  isInView?: boolean;
};

// Minimum width for the left content (file tree, chat, etc.)
const MIN_LEFT_CONTENT_WIDTH = 200;
// Minimum width for the editor sidebar
const MIN_EDITOR_WIDTH = 280;

/** Used by the project-workspace module to show the code editor in its side panel (`embedded`), or docked by itself with drag-to-resize, and floating over the page on a phone or when popped out. */
export default function EditorSidebar({
  editingFile,
  isMobile,
  editorExpanded,
  editorWidth,
  hasManualWidth,
  resizeHandleRef,
  onResizeStart,
  onCloseEditor,
  onToggleEditorExpand,
  onUnsavedChangesChange,
  projectPath,
  fillSpace,
  embedded = false,
  onPoppedOutChange,
  isInView = true,
}: EditorSidebarProps) {
  const [poppedOut, setPoppedOut] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  // Only the ceiling is state; the applied width is derived below. Holding a
  // second copy of the width meant every drag frame rendered twice, and keeping
  // `editorWidth` in this effect's dependencies rebuilt the ResizeObserver on
  // every one of those frames.
  const [maxEditorWidth, setMaxEditorWidth] = useState<number | null>(null);

  // Track how much room the container can spare so the left content keeps at
  // least MIN_LEFT_CONTENT_WIDTH as the window resizes.
  useEffect(() => {
    if (!editingFile || isMobile || poppedOut || embedded) return;

    const updateAvailableWidth = () => {
      if (!containerRef.current) return;
      const parentElement = containerRef.current.parentElement;
      if (!parentElement) return;

      const availableWidth = parentElement.clientWidth - MIN_LEFT_CONTENT_WIDTH;

      if (availableWidth < MIN_EDITOR_WIDTH) {
        // Not enough space - pop out the editor so user can still see everything
        setPoppedOut(true);
        return;
      }

      setMaxEditorWidth(availableWidth);
    };

    updateAvailableWidth();
    window.addEventListener('resize', updateAvailableWidth);

    // Also use ResizeObserver for more accurate detection
    const resizeObserver = new ResizeObserver(updateAvailableWidth);
    const parentEl = containerRef.current?.parentElement;
    if (parentEl) {
      resizeObserver.observe(parentEl);
    }

    return () => {
      window.removeEventListener('resize', updateAvailableWidth);
      resizeObserver.disconnect();
    };
  }, [editingFile, isMobile, poppedOut, embedded]);

  useEffect(() => {
    onPoppedOutChange?.(poppedOut);
  }, [poppedOut, onPoppedOutChange]);

  const effectiveWidth = maxEditorWidth === null
    ? editorWidth
    : Math.min(editorWidth, maxEditorWidth);

  // Closing always leaves the floating layout behind so the next file opens
  // docked again; stable identities keep the editor's keyboard shortcuts and
  // toolbar extension from being rebuilt on every render.
  const handleClose = useCallback(() => {
    setPoppedOut(false);
    onCloseEditor();
  }, [onCloseEditor]);

  const handlePopOut = useCallback(() => setPoppedOut(true), []);

  if (!editingFile) {
    return null;
  }

  // One CodeEditor element in one position for every layout; only the wrappers
  // change, so switching layouts never remounts it and drops the buffer.
  const isFloating = isMobile || poppedOut;

  // In files tab, fill the remaining width unless user has dragged manually.
  // Inside a panel the editor always takes what the panel gives it.
  const useFlexLayout = embedded || editorExpanded || (fillSpace && !hasManualWidth);

  // The resize handle sits in a fixed child slot, so dropping it never shifts
  // the editor's position and remounts it. `contents` makes the wrappers give
  // up their own boxes while the floating editor covers the viewport by itself.
  return (
    <div
      ref={containerRef}
      className={isFloating ? 'contents' : `flex h-full min-w-0 ${editorExpanded || embedded ? 'flex-1' : ''}`}
    >
      {!isFloating && !editorExpanded && !embedded && (
        <div
          ref={resizeHandleRef}
          onMouseDown={onResizeStart}
          className="group relative w-1 flex-shrink-0 cursor-col-resize bg-gray-200 transition-colors hover:bg-blue-500 dark:bg-gray-700 dark:hover:bg-blue-600"
          title="Drag to resize"
        >
          <div className="absolute inset-y-0 left-1/2 w-1 -translate-x-1/2 bg-blue-500 opacity-0 transition-opacity group-hover:opacity-100 dark:bg-blue-600" />
        </div>
      )}

      <div
        className={isFloating
          ? 'contents'
          : `h-full overflow-hidden ${embedded ? '' : 'border-l border-gray-200 dark:border-gray-700'} ${useFlexLayout ? 'min-w-0 flex-1' : ''}`}
        style={isFloating || useFlexLayout ? undefined : { width: `${effectiveWidth}px`, minWidth: `${MIN_EDITOR_WIDTH}px` }}
      >
        <CodeEditor
          file={editingFile}
          onClose={handleClose}
          onUnsavedChangesChange={onUnsavedChangesChange}
          projectPath={projectPath}
          isSidebar={!isFloating}
          isExpanded={!isFloating && editorExpanded}
          onToggleExpand={isFloating ? null : onToggleEditorExpand}
          onPopOut={isFloating ? null : handlePopOut}
          shortcutsEnabled={isFloating || isInView}
        />
      </div>
    </div>
  );
}
