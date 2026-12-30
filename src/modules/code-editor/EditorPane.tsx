import { memo, useCallback } from 'react';

import type { OpenEditorFile } from '@/shared/types';
import CodeEditor from '@/modules/code-editor/CodeEditor';

type EditorPaneProps = {
  openFile: OpenEditorFile;
  /**
   * Whether the editor floats over the page as a window of its own, which is
   * the host's call: there is no room to dock it, or the user popped it out.
   */
  isFloating: boolean;
  /**
   * False while the host keeps the docked editor mounted behind another tab.
   * It then leaves Escape and Ctrl/Cmd+S alone. A floating editor is always in view.
   */
  isInView: boolean;
  /** Whether the panel the editor is docked in takes the whole width, which its expand button shows. */
  isExpanded: boolean;
  onClose: (key: string) => void;
  onPopOut: (key: string) => void;
  onToggleExpand: () => void;
  /** Told whether the text differs from the file on disk, so that the host can mark the tab and ask before closing it. */
  onUnsavedChangesChange: (key: string, hasUnsavedChanges: boolean) => void;
};

/**
 * Used by the project-workspace module to show one open file: docked in its
 * side panel, which gives the editor its size, or floating over the page.
 *
 * There is one CodeEditor element in one tree position for both layouts; only
 * the class of the box around it changes. Switching layouts therefore never
 * remounts the editor, which would read the file again and drop unsaved text
 * (#870). The host must keep this component in one place for the same reason.
 */
function EditorPane({
  openFile,
  isFloating,
  isInView,
  isExpanded,
  onClose,
  onPopOut,
  onToggleExpand,
  onUnsavedChangesChange,
}: EditorPaneProps) {
  const { key } = openFile;

  // Stable identities keep the editor's keyboard shortcuts and its toolbar from being rebuilt
  // on every render of the workspace.
  const handleClose = useCallback(() => onClose(key), [key, onClose]);
  const handlePopOut = useCallback(() => onPopOut(key), [key, onPopOut]);
  const handleUnsavedChangesChange = useCallback(
    (hasUnsavedChanges: boolean) => onUnsavedChangesChange(key, hasUnsavedChanges),
    [key, onUnsavedChangesChange],
  );

  // `contents` makes the box give up its own layout while the floating editor covers the
  // viewport by itself.
  return (
    <div className={isFloating ? 'contents' : 'h-full min-w-0 overflow-hidden'}>
      <CodeEditor
        file={openFile.file}
        onClose={handleClose}
        onUnsavedChangesChange={handleUnsavedChangesChange}
        projectPath={openFile.projectPath}
        isSidebar={!isFloating}
        isExpanded={!isFloating && isExpanded}
        onToggleExpand={isFloating ? null : onToggleExpand}
        onPopOut={isFloating ? null : handlePopOut}
        shortcutsEnabled={isFloating || isInView}
      />
    </div>
  );
}

// Every open file has one of these mounted; a render of the workspace, such as each frame of a
// drag on the panel's handle, should not run through all of them.
export default memo(EditorPane);
