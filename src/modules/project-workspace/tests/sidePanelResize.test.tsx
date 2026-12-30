import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { useSidePanelResize } from '@/modules/project-workspace/hooks/useSidePanelResize';

/**
 * The drag on the side panel's handle. The panel is docked to the right edge
 * of its row, so its width is the distance from the pointer to that edge, kept
 * between the least the panel can be and the most that leaves the main view
 * its own minimum. The drag is read from pointer events, so a finger or a pen
 * on a tablet wide enough for the panel moves the handle as a mouse does.
 */

/** A row whose right edge is at 1000px, with a handle and the width the panel is drawn at. */
function Row({ onResizeEnd }: { onResizeEnd: (width: number) => void }) {
  const container = document.body;
  const { dragWidth, handleResizeStart } = useSidePanelResize({ container, minWidth: 320, maxWidth: 600, onResizeEnd });
  return (
    <>
      <div role="separator" onPointerDown={handleResizeStart} />
      <output>{dragWidth === null ? 'at rest' : String(dragWidth)}</output>
    </>
  );
}

/**
 * jsdom has no PointerEvent, so a pointer event is sent as a mouse event under the pointer
 * event's name: it carries the button and the position, which is all the drag reads.
 */
const pointer = (type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel', target: Element | Document, clientX = 0) => {
  fireEvent(target, new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX }));
};

const renderRow = () => {
  vi.spyOn(document.body, 'getBoundingClientRect').mockReturnValue({ right: 1000 } as DOMRect);
  const onResizeEnd = vi.fn();
  render(<Row onResizeEnd={onResizeEnd} />);
  return { onResizeEnd, handle: screen.getByRole('separator'), width: () => screen.getByRole('status').textContent };
};

describe('dragging the side panel\'s handle', () => {
  it('follows the pointer, and hands the width over once the pointer is released', async () => {
    const { onResizeEnd, handle, width } = renderRow();

    pointer('pointerdown', handle);
    pointer('pointermove', document, 550);

    await waitFor(() => expect(width()).toBe('450'));
    expect(onResizeEnd).not.toHaveBeenCalled();

    pointer('pointerup', document);

    expect(onResizeEnd).toHaveBeenCalledWith(450);
    expect(width()).toBe('at rest');
  });

  it('stops at the least and at the most the panel may take', async () => {
    const { onResizeEnd, handle, width } = renderRow();

    pointer('pointerdown', handle);
    pointer('pointermove', document, 900);
    await waitFor(() => expect(width()).toBe('320'));

    pointer('pointermove', document, 100);
    await waitFor(() => expect(width()).toBe('600'));

    pointer('pointerup', document);
    expect(onResizeEnd).toHaveBeenCalledWith(600);
  });

  it('leaves the width alone on a click that does not move', () => {
    const { onResizeEnd, handle } = renderRow();

    pointer('pointerdown', handle);
    pointer('pointerup', document);

    expect(onResizeEnd).not.toHaveBeenCalled();
  });

  it('no longer follows the pointer after it is released', async () => {
    const { onResizeEnd, handle, width } = renderRow();
    pointer('pointerdown', handle);
    pointer('pointermove', document, 550);
    pointer('pointerup', document);

    act(() => { pointer('pointermove', document, 500); });

    expect(width()).toBe('at rest');
    expect(onResizeEnd).toHaveBeenCalledTimes(1);
  });

  it('keeps the width the handle was dragged to when the browser takes the touch over', async () => {
    const { onResizeEnd, handle, width } = renderRow();

    pointer('pointerdown', handle);
    pointer('pointermove', document, 600);
    await waitFor(() => expect(width()).toBe('400'));

    pointer('pointercancel', document);

    expect(onResizeEnd).toHaveBeenCalledWith(400);
    expect(width()).toBe('at rest');
  });
});
