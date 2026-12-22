import assert from 'node:assert/strict';

import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import { useOpenSessionTabs } from '@/modules/project-workspace/hooks/useOpenSessionTabs';
import WorkspaceSessionTabs from '@/modules/project-workspace/WorkspaceSessionTabs';
import type { Project, ProjectSession, ResolvedSessionTab } from '@/shared/types';

const project = { projectId: 'p1', displayName: 'Alpha', fullPath: '/alpha' } as Project;
const session = (id: string, summary: string) => ({ id, summary, __provider: 'claude' }) as ProjectSession;

beforeEach(() => {
  localStorage.clear();
});

test('opening sessions adds one tab each and renaming refreshes the stored title', () => {
  const { result, rerender } = renderHook(
    ({ selected }) => useOpenSessionTabs({ selectedProject: project, selectedSession: selected }),
    { initialProps: { selected: session('a', 'First') } },
  );
  rerender({ selected: session('b', 'Second') });
  rerender({ selected: session('a', 'First renamed') });

  assert.deepEqual(result.current.tabs.map((tab) => [tab.id, tab.title]), [['a', 'First renamed'], ['b', 'Second']]);
});

test('tabs survive a reload through localStorage', () => {
  const first = renderHook(() => useOpenSessionTabs({ selectedProject: project, selectedSession: session('a', 'First') }));
  first.unmount();
  const second = renderHook(() => useOpenSessionTabs({ selectedProject: project, selectedSession: null }));

  assert.deepEqual(second.result.current.tabs.map((tab) => tab.id), ['a']);
});

test('closing the active tab hands back its right neighbour, else the left one, else null', () => {
  const { result, rerender } = renderHook(
    ({ selected }) => useOpenSessionTabs({ selectedProject: project, selectedSession: selected }),
    { initialProps: { selected: session('a', 'A') } },
  );
  rerender({ selected: session('b', 'B') });
  rerender({ selected: session('c', 'C') });

  let next: string | null = 'unset';
  act(() => { next = result.current.closeTab('b', 'b'); });
  assert.equal(next, 'c');
  act(() => { next = result.current.closeTab('c', 'c'); });
  assert.equal(next, 'a');
  act(() => { next = result.current.closeTab('a', 'a'); });
  assert.equal(next, null);
  assert.equal(result.current.tabs.length, 0);
});

test('closing a background tab keeps the active one', () => {
  const { result, rerender } = renderHook(
    ({ selected }) => useOpenSessionTabs({ selectedProject: project, selectedSession: selected }),
    { initialProps: { selected: session('a', 'A') } },
  );
  rerender({ selected: session('b', 'B') });

  let next: string | null = 'unset';
  act(() => { next = result.current.closeTab('a', 'b'); });
  assert.equal(next, null);
  assert.deepEqual(result.current.tabs.map((tab) => tab.id), ['b']);
});

test('moveTab reorders and ignores unknown ids', () => {
  const { result, rerender } = renderHook(
    ({ selected }) => useOpenSessionTabs({ selectedProject: project, selectedSession: selected }),
    { initialProps: { selected: session('a', 'A') } },
  );
  rerender({ selected: session('b', 'B') });
  rerender({ selected: session('c', 'C') });

  act(() => result.current.moveTab('c', 'a'));
  assert.deepEqual(result.current.tabs.map((tab) => tab.id), ['c', 'a', 'b']);
  act(() => result.current.moveTab('x', 'a'));
  assert.deepEqual(result.current.tabs.map((tab) => tab.id), ['c', 'a', 'b']);
});

test('the strip marks the active tab, selects on click and closes without selecting', () => {
  const tabs: ResolvedSessionTab[] = [
    { id: 'a', projectId: 'p1', title: 'First', sessionTitle: 'First', projectName: 'Alpha', status: 'running' },
    { id: 'b', projectId: 'p1', title: 'Second', sessionTitle: 'Second', projectName: 'Alpha', status: 'attention' },
  ];
  const onSelect = vi.fn();
  const onClose = vi.fn();
  render(<WorkspaceSessionTabs tabs={tabs} activeSessionId="a" onSelect={onSelect} onClose={onClose} onCloseMany={vi.fn()} onRename={vi.fn()} onMove={vi.fn()} onNewSession={vi.fn()} />);

  const [first, second] = screen.getAllByRole('tab');
  assert.equal(first.getAttribute('aria-selected'), 'true');
  assert.equal(second.getAttribute('aria-selected'), 'false');
  assert.ok(screen.getByRole('img', { name: 'Running' }));
  assert.ok(screen.getByRole('img', { name: 'Waiting for your reply' }));

  fireEvent.click(second);
  assert.deepEqual(onSelect.mock.calls, [['b']]);

  fireEvent.click(screen.getAllByRole('button', { name: 'Close tab' })[1]);
  assert.deepEqual(onClose.mock.calls, [['b']]);
  assert.equal(onSelect.mock.calls.length, 1);
});

test('renameTab stores a custom name that survives title refreshes, and an empty name clears it', () => {
  const { result, rerender } = renderHook(
    ({ selected }) => useOpenSessionTabs({ selectedProject: project, selectedSession: selected }),
    { initialProps: { selected: session('a', 'First') } },
  );

  act(() => result.current.renameTab('a', '  My tab  '));
  assert.equal(result.current.tabs[0].customTitle, 'My tab');

  rerender({ selected: session('a', 'First renamed') });
  assert.equal(result.current.tabs[0].customTitle, 'My tab');
  assert.equal(result.current.tabs[0].title, 'First renamed');

  act(() => result.current.renameTab('a', '   '));
  assert.equal(result.current.tabs[0].customTitle, undefined);
});

test('closeTabs picks the nearest surviving tab when the active one is closed', () => {
  const { result, rerender } = renderHook(
    ({ selected }) => useOpenSessionTabs({ selectedProject: project, selectedSession: selected }),
    { initialProps: { selected: session('a', 'A') } },
  );
  rerender({ selected: session('b', 'B') });
  rerender({ selected: session('c', 'C') });
  rerender({ selected: session('d', 'D') });

  let next: string | null = 'unset';
  act(() => { next = result.current.closeTabs(['a', 'b', 'c'], 'b'); });
  assert.equal(next, 'd');
  assert.deepEqual(result.current.tabs.map((tab) => tab.id), ['d']);

  act(() => { next = result.current.closeTabs(['x'], 'd'); });
  assert.equal(next, null);
  assert.deepEqual(result.current.tabs.map((tab) => tab.id), ['d']);
});

test('double-click renames a tab in place and Enter saves it', () => {
  const tabs: ResolvedSessionTab[] = [
    { id: 'a', projectId: 'p1', title: 'First', sessionTitle: 'First', projectName: 'Alpha', status: 'idle' },
  ];
  const onRename = vi.fn();
  render(<WorkspaceSessionTabs tabs={tabs} activeSessionId="a" onSelect={vi.fn()} onClose={vi.fn()} onCloseMany={vi.fn()} onRename={onRename} onMove={vi.fn()} onNewSession={vi.fn()} />);

  fireEvent.doubleClick(screen.getByRole('tab'));
  const input = screen.getByRole('textbox', { name: 'Tab name' });
  fireEvent.change(input, { target: { value: 'Checkout work' } });
  fireEvent.keyDown(input, { key: 'Enter' });

  assert.deepEqual(onRename.mock.calls, [['a', 'Checkout work']]);
  assert.equal(screen.queryByRole('textbox'), null);
});

test('the context menu closes tabs to the left, right and all but this one', () => {
  const tabs: ResolvedSessionTab[] = ['a', 'b', 'c'].map((id) => ({
    id, projectId: 'p1', title: id, sessionTitle: id, projectName: 'Alpha', status: 'idle' as const,
  }));
  const onCloseMany = vi.fn();
  render(<WorkspaceSessionTabs tabs={tabs} activeSessionId="b" onSelect={vi.fn()} onClose={vi.fn()} onCloseMany={onCloseMany} onRename={vi.fn()} onMove={vi.fn()} onNewSession={vi.fn()} />);

  const open = (label: string) => {
    fireEvent.contextMenu(screen.getAllByRole('tab')[1]);
    fireEvent.click(screen.getByRole('menuitem', { name: label }));
  };
  open('Close Others');
  open('Close Tabs to Left');
  open('Close Tabs to Right');
  open('Close All');

  assert.deepEqual(onCloseMany.mock.calls, [[['a', 'c']], [['a']], [['c']], [['a', 'b', 'c']]]);
});

test('moveTab drops a forward-dragged tab just before the target, matching the indicator', () => {
  const { result, rerender } = renderHook(
    ({ selected }) => useOpenSessionTabs({ selectedProject: project, selectedSession: selected }),
    { initialProps: { selected: session('a', 'A') } },
  );
  rerender({ selected: session('b', 'B') });
  rerender({ selected: session('c', 'C') });

  act(() => result.current.moveTab('a', 'c'));
  assert.deepEqual(result.current.tabs.map((tab) => tab.id), ['b', 'a', 'c']);
});

test('arrow keys move focus between tabs without selecting', () => {
  const tabs: ResolvedSessionTab[] = ['a', 'b'].map((id) => ({
    id, projectId: 'p1', title: id, sessionTitle: id, projectName: 'Alpha', status: 'idle' as const,
  }));
  const onSelect = vi.fn();
  render(<WorkspaceSessionTabs tabs={tabs} activeSessionId="a" onSelect={onSelect} onClose={vi.fn()} onCloseMany={vi.fn()} onRename={vi.fn()} onMove={vi.fn()} onNewSession={vi.fn()} />);

  const [first, second] = screen.getAllByRole('tab');
  first.focus();
  fireEvent.keyDown(first, { key: 'ArrowRight' });
  assert.equal(document.activeElement, second);
  assert.equal(onSelect.mock.calls.length, 0);
});
