import { useEffect } from 'react';

import { ESCAPE_LAYER_SELECTOR } from '@/shared/constants';

type UseEditorKeyboardShortcutsParams = {
  onSave: () => void;
  onClose: () => void;
  dependency: string;
  /**
   * False while the editor is mounted out of sight, behind another tab of its
   * panel. The keys are listened for on the whole page, so a hidden editor
   * would otherwise close or save on a key pressed somewhere else.
   */
  enabled?: boolean;
};

export const useEditorKeyboardShortcuts = ({
  onSave,
  onClose,
  dependency,
  enabled = true,
}: UseEditorKeyboardShortcutsParams) => {
  useEffect(() => {
    if (!enabled) {
      return undefined;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // Leave Escapes another handler consumed or a layer above the editor
        // owns: open menus and modal dialogs close on Escape themselves.
        if (event.defaultPrevented || document.querySelector(ESCAPE_LAYER_SELECTOR)) {
          return;
        }

        event.preventDefault();
        onClose();
        return;
      }

      if (!(event.ctrlKey || event.metaKey)) {
        return;
      }

      if (event.key.toLowerCase() === 's') {
        event.preventDefault();
        onSave();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [dependency, enabled, onClose, onSave]);
};
