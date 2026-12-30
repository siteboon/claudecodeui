import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { test, vi } from 'vitest';

import type { OpenEditorFile } from '@/shared/types';

/**
 * Regression guard for #870: the editor's host used to return a different root
 * element for the floating layout (mobile or popped out) than for the docked
 * one, so every switch unmounted `CodeEditor`, re-read the file from disk and
 * threw the unsaved buffer away without asking — reachable from the editor's
 * own pop-out button, from a window too narrow to dock it, and from the mobile
 * breakpoint. There is one editor element in one tree position now; only the
 * class of the box around it changes.
 *
 * `EditorPane` is told by its host whether it floats. When the host decides
 * that (no room beside the session, a file popped out) is covered where the
 * decision is made, in the workspace's layout tests.
 */

const readFile = vi.fn(async () => ({ ok: true, json: async () => ({ content: 'hello' }) }));
const saveFile = vi.fn(async () => ({ ok: true, json: async () => ({ success: true }) }));

vi.mock('@/shared/api', () => ({
  api: { readFile, saveFile },
  readApiJson: async (response: { json: () => Promise<unknown> }) => response.json(),
}));

vi.mock('@/shared/context/ThemeContext', () => ({
  useTheme: () => ({ isDarkMode: false, toggleDarkMode: () => undefined }),
}));

vi.mock('@uiw/react-codemirror', () => {
  function CodeMirrorStub({ value, onChange }: { value: string; onChange?: (value: string) => void }) {
    return (
      <textarea
        data-testid="editor"
        value={value}
        onChange={(event) => onChange?.(event.target.value)}
      />
    );
  }

  return { default: CodeMirrorStub };
});

type ToolbarPanelParams = {
  isSidebar: boolean;
  isExpanded: boolean;
  onPopOut: (() => void) | null;
  onToggleExpand: (() => void) | null;
};

// The pop-out button lives in a CodeMirror panel, which the stubbed editor does
// not build. Standing in for the panel keeps hold of the exact arguments the
// real `.cm-popout-btn` was rendered from and of the callback its click handler
// invokes, so the test can press it and can check when it is offered at all.
const toolbarPanels: ToolbarPanelParams[] = [];

vi.mock('@/modules/code-editor/utils/editorToolbarPanel', () => ({
  createEditorToolbarPanelExtension: (params: ToolbarPanelParams) => {
    toolbarPanels.push(params);
    return [];
  },
}));

const { default: EditorPane } = await import('@/modules/code-editor/EditorPane');

const openFile: OpenEditorFile = {
  key: 'p1\n/repo/a.txt',
  file: { name: 'a.txt', path: '/repo/a.txt', projectId: 'p1' },
  projectPath: '/repo',
  isDiff: false,
};

const onUnsavedChangesChange = vi.fn();
const onClose = vi.fn();
const onPopOut = vi.fn();
const onToggleExpand = vi.fn();

type PaneState = { isFloating: boolean; isInView?: boolean; isExpanded?: boolean };

const pane = ({ isFloating, isInView = true, isExpanded = false }: PaneState) => (
  <div data-testid="host">
    <EditorPane
      openFile={openFile}
      isFloating={isFloating}
      isInView={isInView}
      isExpanded={isExpanded}
      onClose={onClose}
      onPopOut={onPopOut}
      onToggleExpand={onToggleExpand}
      onUnsavedChangesChange={onUnsavedChangesChange}
    />
  </div>
);

const renderPane = async (state: PaneState = { isFloating: false }) => {
  toolbarPanels.length = 0;
  readFile.mockClear();
  onUnsavedChangesChange.mockClear();
  onClose.mockClear();
  onPopOut.mockClear();
  onToggleExpand.mockClear();
  const view = render(pane(state));
  const editor = await screen.findByTestId<HTMLTextAreaElement>('editor');
  await waitFor(() => assert.equal(editor.value, 'hello'));
  return { ...view, editor };
};

const typeInto = (editor: HTMLTextAreaElement, value: string) => {
  fireEvent.change(editor, { target: { value } });
};

/** The floating layout is the modal one: a full-viewport overlay. */
const isFloating = (container: HTMLElement) => container.querySelector('.fixed.inset-0') !== null;

/** The box the pane puts around the editor: a sized box when docked, no box of its own when floating. */
const paneBox = () => screen.getByTestId('host').firstElementChild as HTMLElement;

// Everything a layout switch must not destroy, in one assertion.
const assertBufferSurvived = (editor: HTMLTextAreaElement) => {
  // The same element, not one that looks like it: the editor was never taken out of the page.
  assert.equal(screen.getByTestId('editor'), editor);
  assert.equal(editor.value, 'hello edited');
  assert.ok(screen.getByLabelText('Unsaved changes'), 'the dirty dot is still shown');
  assert.equal(readFile.mock.calls.length, 1, 'the file was not re-read from disk');
  assert.deepEqual(onUnsavedChangesChange.mock.calls.at(-1), [openFile.key, true]);
};

test('a docked editor takes the size of the panel and offers to pop out and to expand', async () => {
  const { container } = await renderPane();

  assert.equal(isFloating(container), false);
  assert.ok(paneBox().classList.contains('h-full'));
  assert.equal(paneBox().classList.contains('contents'), false);
  // The panel has the handle and the width: the editor brings neither.
  assert.equal(screen.queryByTitle('Drag to resize'), null);
  assert.equal(container.querySelector<HTMLElement>('[style*="width"]'), null);
  assert.equal(toolbarPanels.at(-1)?.isSidebar, true);
  assert.equal(toolbarPanels.at(-1)?.isExpanded, false);

  const popOut = toolbarPanels.at(-1)?.onPopOut;
  const toggleExpand = toolbarPanels.at(-1)?.onToggleExpand;
  assert.ok(popOut, 'the docked toolbar offers a pop-out button');
  assert.ok(toggleExpand, 'the docked toolbar offers an expand button');

  // Exactly what clicking `.cm-popout-btn` and the expand button do.
  act(() => popOut());
  act(() => toggleExpand());

  // The host is told which file, as it has an editor for each open one.
  assert.deepEqual(onPopOut.mock.calls, [[openFile.key]]);
  assert.equal(onToggleExpand.mock.calls.length, 1);
});

test('floating out and docking again keeps the unsaved buffer and the dirty dot', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const { container, editor, rerender } = await renderPane();

  typeInto(editor, 'hello edited');

  // The host floats the editor: popped out, or the window narrowed past the room for a panel.
  rerender(pane({ isFloating: true }));

  await waitFor(() => assert.ok(isFloating(container)));
  assert.ok(paneBox().classList.contains('contents'), 'the box gives up its layout to the overlay');
  assertBufferSurvived(editor);
  // The modal drops the sidebar chrome, as it always did: no pop-out or expand
  // button inside it, and a fullscreen toggle instead.
  assert.equal(toolbarPanels.at(-1)?.isSidebar, false);
  assert.equal(toolbarPanels.at(-1)?.onPopOut, null);
  assert.equal(toolbarPanels.at(-1)?.onToggleExpand, null);
  assert.ok(screen.getByTitle('actions.fullscreen'));
  assert.ok(screen.getByTitle('actions.close'));

  // ...and docked again.
  rerender(pane({ isFloating: false }));

  await waitFor(() => assert.equal(isFloating(container), false));
  assertBufferSurvived(editor);
  assert.equal(toolbarPanels.at(-1)?.isSidebar, true);
  assert.ok(toolbarPanels.at(-1)?.onPopOut);

  // The buffer was kept, so nothing had to be confirmed away.
  assert.equal(confirm.mock.calls.length, 0);
});

test('an editor that floats from the start is the modal one', async () => {
  const { container } = await renderPane({ isFloating: true });

  assert.ok(isFloating(container));
  assert.equal(toolbarPanels.at(-1)?.isSidebar, false);
  assert.equal(toolbarPanels.at(-1)?.onPopOut, null);
});

test('going behind another tab and coming back keeps the unsaved buffer', async () => {
  const { editor, rerender } = await renderPane();
  typeInto(editor, 'hello edited');

  rerender(pane({ isFloating: false, isInView: false }));
  rerender(pane({ isFloating: false, isInView: true }));

  assertBufferSurvived(editor);
});

test('a docked editor behind another tab leaves Escape and the save key alone', async () => {
  const { editor, rerender } = await renderPane({ isFloating: false, isInView: false });
  typeInto(editor, 'hello edited');
  saveFile.mockClear();

  fireEvent.keyDown(document, { key: 's', ctrlKey: true });
  fireEvent.keyDown(document, { key: 'Escape' });

  assert.equal(saveFile.mock.calls.length, 0, 'a file nobody is looking at was saved');
  assert.equal(onClose.mock.calls.length, 0);

  // In front again, the keys are its own.
  rerender(pane({ isFloating: false, isInView: true }));
  fireEvent.keyDown(document, { key: 's', ctrlKey: true });

  await waitFor(() => assert.equal(saveFile.mock.calls.length, 1));
});

test('a floating editor takes the keys whatever the host says is in view behind it', async () => {
  await renderPane({ isFloating: true, isInView: false });
  saveFile.mockClear();

  fireEvent.keyDown(document, { key: 's', ctrlKey: true });

  await waitFor(() => assert.equal(saveFile.mock.calls.length, 1));
});

test('a file handed over again to be read again is read again, in the same editor', async () => {
  const { editor, rerender } = await renderPane();
  readFile.mockResolvedValueOnce({ ok: true, json: async () => ({ content: 'changed on disk' }) });

  rerender(
    <div data-testid="host">
      <EditorPane
        openFile={{ ...openFile, file: { ...openFile.file, reloadToken: 1 } }}
        isFloating={false}
        isInView
        isExpanded={false}
        onClose={onClose}
        onPopOut={onPopOut}
        onToggleExpand={onToggleExpand}
        onUnsavedChangesChange={onUnsavedChangesChange}
      />
    </div>,
  );

  await waitFor(() => assert.equal(screen.getByTestId<HTMLTextAreaElement>('editor').value, 'changed on disk'));
  assert.equal(readFile.mock.calls.length, 2);
  // Read again is not the same as unsaved.
  assert.equal(screen.queryByLabelText('Unsaved changes'), null);
  assert.ok(editor);
});

test('an expanded panel shows on the docked editor only', async () => {
  const { rerender } = await renderPane({ isFloating: false, isExpanded: true });
  assert.equal(toolbarPanels.at(-1)?.isExpanded, true);

  // Floating, the editor is not in the panel, so the panel's width says nothing about it.
  rerender(pane({ isFloating: true, isExpanded: true }));

  await waitFor(() => assert.equal(toolbarPanels.at(-1)?.isSidebar, false));
  assert.equal(toolbarPanels.at(-1)?.isExpanded, false);
});

test('closing the editor tells the host which file, once its unsaved text is given up', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const { editor } = await renderPane({ isFloating: true });
  typeInto(editor, 'hello edited');

  fireEvent.click(screen.getByTitle('actions.close'));

  assert.equal(confirm.mock.calls.length, 1);
  assert.equal(onClose.mock.calls.length, 0);

  confirm.mockReturnValue(true);
  fireEvent.click(screen.getByTitle('actions.close'));

  assert.deepEqual(onClose.mock.calls, [[openFile.key]]);
});
