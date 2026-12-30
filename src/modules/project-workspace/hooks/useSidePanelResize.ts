import { useCallback, useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';

type UseSidePanelResizeOptions = {
  /** The row that holds the main view and the panel. The panel is docked to its right edge. */
  container: HTMLElement | null;
  minWidth: number;
  /** The most the panel may take, which is what leaves the main view its own minimum. */
  maxWidth: number;
  /** Called once, when the drag ends, with the width the panel was left at. */
  onResizeEnd: (width: number) => void;
};

/**
 * The drag on the side panel's handle, used by WorkspaceMain. While the mouse
 * button, the finger or the pen is down the panel follows it between the two
 * limits; the width is handed over only when the drag ends, so nothing is
 * saved on the way.
 */
export function useSidePanelResize({ container, minWidth, maxWidth, onResizeEnd }: UseSidePanelResizeOptions) {
  // The width under the pointer while the handle is dragged, null the rest of the time. Kept
  // apart from the saved width so that a drag does not write to storage on every frame.
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  // Ends a drag that is still on when the workspace unmounts.
  const stopDragRef = useRef<(() => void) | null>(null);

  useEffect(() => () => stopDragRef.current?.(), []);

  const handleResizeStart = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (!container || event.button !== 0) {
      return;
    }
    event.preventDefault();

    // A fast pointer reports several positions per frame, and each new width lays out the chat
    // and the panel again: only the last position of a frame is drawn.
    let latestWidth: number | null = null;
    let frame: number | null = null;

    const drawLatestWidth = () => {
      frame = null;
      if (latestWidth !== null) {
        setDragWidth(latestWidth);
      }
    };

    const handlePointerMove = (moveEvent: PointerEvent) => {
      const widthUnderPointer = container.getBoundingClientRect().right - moveEvent.clientX;
      latestWidth = Math.min(Math.max(widthUnderPointer, minWidth), maxWidth);
      if (frame === null) {
        frame = requestAnimationFrame(drawLatestWidth);
      }
    };

    const stopDrag = () => {
      if (frame !== null) {
        cancelAnimationFrame(frame);
      }
      document.removeEventListener('pointermove', handlePointerMove);
      document.removeEventListener('pointerup', handlePointerUp);
      document.removeEventListener('pointercancel', handlePointerUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      stopDragRef.current = null;
    };

    // Also how a drag ends that the browser takes over, such as a touch that turns into a scroll.
    function handlePointerUp() {
      stopDrag();
      setDragWidth(null);
      // A click on the handle without a move leaves the width as it was.
      if (latestWidth !== null) {
        onResizeEnd(latestWidth);
      }
    }

    document.addEventListener('pointermove', handlePointerMove);
    document.addEventListener('pointerup', handlePointerUp);
    document.addEventListener('pointercancel', handlePointerUp);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    stopDragRef.current = stopDrag;
  }, [container, maxWidth, minWidth, onResizeEnd]);

  return { dragWidth, handleResizeStart };
}
