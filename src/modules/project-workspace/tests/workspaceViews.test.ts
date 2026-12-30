import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import { useWorkspaceViews } from '@/modules/project-workspace/hooks/useWorkspaceViews';

/**
 * The layout of the workspace: Chat or Shell in the main area, at most one
 * tool in the side panel beside it, and the panel's size. The main view, the
 * open tool, the width and the expanded state are kept for the next visit.
 */

const layout = () => renderHook(() => useWorkspaceViews());

beforeEach(() => {
  localStorage.clear();
});

describe('the main view', () => {
  it('starts on the chat with no tool open', () => {
    const { result } = layout();

    expect(result.current.mainView).toBe('chat');
    expect(result.current.tool).toBeNull();
    expect(result.current.panelExpanded).toBe(false);
  });

  it('is either the chat or the shell, whatever tool is open beside it', () => {
    const { result } = layout();

    act(() => result.current.showView('files'));
    act(() => result.current.showView('shell'));

    expect(result.current.mainView).toBe('shell');
    expect(result.current.tool).toBe('files');
  });
});

describe('the tool in the side panel', () => {
  it('opens on a toggle, gives way to another tool, and closes on a toggle of the open one', () => {
    const { result } = layout();

    act(() => result.current.toggleTool('files'));
    expect(result.current.tool).toBe('files');

    act(() => result.current.toggleTool('git'));
    expect(result.current.tool).toBe('git');

    act(() => result.current.toggleTool('git'));
    expect(result.current.tool).toBeNull();
  });

  it('stays open when the same tool is shown again', () => {
    const { result } = layout();

    act(() => result.current.showView('tasks'));
    act(() => result.current.showView('tasks'));

    expect(result.current.tool).toBe('tasks');
  });

  it('comes to the front of the panel when it is opened while a file is in front', () => {
    const { result } = layout();
    act(() => result.current.showView('files'));
    act(() => result.current.setPanelFront('file'));

    act(() => result.current.showView('git'));

    expect(result.current.panelFront).toBe('tool');
  });
});

describe('bringing the main view into sight', () => {
  it('puts an expanded panel back beside the main view and keeps its tool', () => {
    const { result } = layout();
    act(() => result.current.showView('git'));
    act(() => result.current.setPanelExpanded(true));

    act(() => result.current.revealMain());

    expect(result.current.panelExpanded).toBe(false);
    expect(result.current.tool).toBe('git');
  });

  it('closes the tool where a tool is over the main view, as on a phone', () => {
    const { result } = layout();
    act(() => result.current.setToolCoversMain(true));
    act(() => result.current.showView('files'));

    act(() => result.current.revealMain());

    expect(result.current.tool).toBeNull();
    expect(result.current.mainView).toBe('chat');
  });

  it('is what showing the chat or the shell does too', () => {
    const { result } = layout();
    act(() => result.current.setToolCoversMain(true));
    act(() => result.current.showView('files'));

    act(() => result.current.showView('shell'));

    expect(result.current.mainView).toBe('shell');
    expect(result.current.tool).toBeNull();
  });
});

describe('the next visit', () => {
  it('finds the main view, the open tool, the width and the expanded state as they were left', () => {
    const first = layout();
    act(() => first.result.current.showView('shell'));
    act(() => first.result.current.showView('plugin:notes'));
    act(() => first.result.current.setPanelWidth(512));
    act(() => first.result.current.setPanelExpanded(true));
    first.unmount();

    const { result } = layout();

    expect(result.current.mainView).toBe('shell');
    expect(result.current.tool).toBe('plugin:notes');
    expect(result.current.panelWidth).toBe(512);
    expect(result.current.panelExpanded).toBe(true);
  });

  it('finds no tool open after the tool was closed', () => {
    const first = layout();
    act(() => first.result.current.showView('files'));
    act(() => first.result.current.closeTool());
    first.unmount();

    expect(layout().result.current.tool).toBeNull();
  });

  it('does not start expanded with an empty panel', () => {
    localStorage.setItem('workspace-side-panel-expanded', 'true');

    expect(layout().result.current.panelExpanded).toBe(false);
  });

  it('starts from the default layout when what was saved makes no sense', () => {
    localStorage.setItem('workspace-main-view', 'files');
    localStorage.setItem('workspace-side-tool', 'chat');
    localStorage.setItem('workspace-side-panel-width', 'wide');

    const { result } = layout();

    expect(result.current.mainView).toBe('chat');
    expect(result.current.tool).toBeNull();
    expect(result.current.panelWidth).toBeNull();
  });
});
