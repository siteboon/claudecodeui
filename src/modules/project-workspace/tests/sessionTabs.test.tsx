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
    { id: 'a', projectId: 'p1', title: 'First', projectName: 'Alpha', status: 'running' },
    { id: 'b', projectId: 'p1', title: 'Second', projectName: 'Alpha', status: 'attention' },
  ];
  const onSelect = vi.fn();
  const onClose = vi.fn();
  render(<WorkspaceSessionTabs tabs={tabs} activeSessionId="a" onSelect={onSelect} onClose={onClose} onMove={vi.fn()} onNewSession={vi.fn()} />);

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
