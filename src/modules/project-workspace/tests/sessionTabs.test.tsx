import assert from 'node:assert/strict';

import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import { useOpenSessionTabs } from '@/modules/project-workspace/hooks/useOpenSessionTabs';
import WorkspaceSessionTabs from '@/modules/project-workspace/WorkspaceSessionTabs';
import type { OpenSessionTab, Project, ProjectSession, ResolvedSessionTab } from '@/shared/types';

const project = { projectId: 'p1', displayName: 'Alpha', fullPath: '/alpha' } as Project;
const other = { projectId: 'p2', displayName: 'Beta', fullPath: '/beta' } as Project;
const session = (id: string, summary: string) => ({ id, summary, __provider: 'claude' }) as ProjectSession;

type HookProps = {
  selectedProject: Project | null;
  selected: ProjectSession | null;
  newlyCreatedSessionId?: string | null;
};

const renderTabs = (initial: HookProps) =>
  renderHook(
    ({ selectedProject, selected, newlyCreatedSessionId = null }: HookProps) =>
      useOpenSessionTabs({ selectedProject, selectedSession: selected, newlyCreatedSessionId }),
    { initialProps: initial },
  );

/** Looks at the session and keeps its tab, as a double-click on the preview tab does. */
const openPermanent = (
  hook: ReturnType<typeof renderTabs>,
  selectedProject: Project,
  id: string,
  summary: string,
) => {
  hook.rerender({ selectedProject, selected: session(id, summary) });
  act(() => hook.result.current.pinTab(id));
};

const ids = (tabs: OpenSessionTab[]) => tabs.map((tab) => tab.id);

const resolved = (id: string, overrides: Partial<ResolvedSessionTab> = {}): ResolvedSessionTab => ({
  id,
  projectId: 'p1',
  title: id,
  projectName: 'Alpha',
  status: 'idle',
  ...overrides,
});

const renderStrip = (tabs: ResolvedSessionTab[], activeSessionId: string, handlers: Record<string, ReturnType<typeof vi.fn>> = {}) =>
  render(
    <WorkspaceSessionTabs
      tabs={tabs}
      activeSessionId={activeSessionId}
      onSelect={handlers.onSelect ?? vi.fn()}
      onClose={handlers.onClose ?? vi.fn()}
      onCloseMany={handlers.onCloseMany ?? vi.fn()}
      onRename={handlers.onRename ?? vi.fn()}
      onPin={handlers.onPin ?? vi.fn()}
      onMove={handlers.onMove ?? vi.fn()}
      onNewSession={handlers.onNewSession ?? vi.fn()}
    />,
  );

beforeEach(() => {
  localStorage.clear();
});

test('a session looked at opens a preview tab that the next one replaces, until it is kept open', () => {
  const hook = renderTabs({ selectedProject: project, selected: session('a', 'First') });
  assert.deepEqual(hook.result.current.tabs.map((tab) => [tab.id, tab.isPreview]), [['a', true]]);

  hook.rerender({ selectedProject: project, selected: session('b', 'Second') });
  assert.deepEqual(ids(hook.result.current.tabs), ['b']);

  act(() => hook.result.current.pinTab('b'));
  hook.rerender({ selectedProject: project, selected: session('c', 'Third') });
  assert.deepEqual(hook.result.current.tabs.map((tab) => [tab.id, tab.isPreview]), [['b', undefined], ['c', true]]);
});

test('each project has its own preview tab and a title change refreshes the stored title', () => {
  const hook = renderTabs({ selectedProject: project, selected: session('a', 'First') });
  hook.rerender({ selectedProject: other, selected: session('b', 'Second') });
  assert.deepEqual(ids(hook.result.current.tabs), ['a', 'b']);

  hook.rerender({ selectedProject: other, selected: session('b', 'Second renamed') });
  assert.equal(hook.result.current.tabs[1].title, 'Second renamed');
});

test('tabs survive a reload through localStorage, previews included', () => {
  const first = renderTabs({ selectedProject: project, selected: session('a', 'First') });
  first.unmount();
  const second = renderTabs({ selectedProject: project, selected: null });

  assert.deepEqual(second.result.current.tabs.map((tab) => [tab.id, tab.isPreview]), [['a', true]]);
});

test('a session created by a new tab gets a permanent tab, not a preview', () => {
  const hook = renderTabs({ selectedProject: project, selected: null });
  hook.rerender({ selectedProject: project, selected: session('s1', 'Untitled Session'), newlyCreatedSessionId: 's1' });

  assert.deepEqual(hook.result.current.tabs.map((tab) => [tab.id, tab.isPreview]), [['s1', undefined]]);
  assert.ok(hook.result.current.permanentSessionIds.has('s1'));
});

test('toggleSessionTab opens a session as a permanent tab and lets go of it again', () => {
  const hook = renderTabs({ selectedProject: project, selected: session('a', 'Open one') });

  // A session nobody is looking at gets a tab, and clicking again removes it.
  act(() => hook.result.current.toggleSessionTab('b', 'p1', 'Other'));
  assert.deepEqual(hook.result.current.tabs.map((tab) => [tab.id, tab.isPreview]), [['a', true], ['b', undefined]]);
  act(() => hook.result.current.toggleSessionTab('b', 'p1', 'Other'));
  assert.deepEqual(ids(hook.result.current.tabs), ['a']);

  // The preview tab on screen is kept open, and letting go of it later leaves a preview rather than closing it.
  act(() => hook.result.current.toggleSessionTab('a', 'p1', 'Open one'));
  assert.ok(hook.result.current.permanentSessionIds.has('a'));
  act(() => hook.result.current.toggleSessionTab('a', 'p1', 'Open one'));
  assert.deepEqual(hook.result.current.tabs.map((tab) => [tab.id, tab.isPreview]), [['a', true]]);
});

test('closing the active tab hands back its right neighbour, else the left one, else null', () => {
  const hook = renderTabs({ selectedProject: project, selected: session('a', 'A') });
  openPermanent(hook, project, 'a', 'A');
  openPermanent(hook, project, 'b', 'B');
  openPermanent(hook, project, 'c', 'C');

  let next: string | null = 'unset';
  act(() => { next = hook.result.current.closeTab('b', 'b'); });
  assert.equal(next, 'c');
  act(() => { next = hook.result.current.closeTab('c', 'c'); });
  assert.equal(next, 'a');
  act(() => { next = hook.result.current.closeTab('a', 'a'); });
  assert.equal(next, null);
  assert.equal(hook.result.current.tabs.length, 0);
});

test('closing a background tab keeps the active one', () => {
  const hook = renderTabs({ selectedProject: project, selected: session('a', 'A') });
  openPermanent(hook, project, 'a', 'A');
  openPermanent(hook, project, 'b', 'B');

  let next: string | null = 'unset';
  act(() => { next = hook.result.current.closeTab('a', 'b'); });
  assert.equal(next, null);
  assert.deepEqual(ids(hook.result.current.tabs), ['b']);
});

test('closeTabs picks the nearest surviving tab when the active one is closed', () => {
  const hook = renderTabs({ selectedProject: project, selected: session('a', 'A') });
  for (const id of ['a', 'b', 'c', 'd']) openPermanent(hook, project, id, id.toUpperCase());

  let next: string | null = 'unset';
  act(() => { next = hook.result.current.closeTabs(['a', 'b', 'c'], 'b'); });
  assert.equal(next, 'd');
  assert.deepEqual(ids(hook.result.current.tabs), ['d']);

  act(() => { next = hook.result.current.closeTabs(['x'], 'd'); });
  assert.equal(next, null);
  assert.deepEqual(ids(hook.result.current.tabs), ['d']);
});

test('closing the active tab never hands back a tab of another project', () => {
  const hook = renderTabs({ selectedProject: project, selected: session('a', 'A') });
  openPermanent(hook, project, 'a', 'A');
  openPermanent(hook, other, 'b', 'B');
  openPermanent(hook, project, 'c', 'C');

  let next: string | null = 'unset';
  act(() => { next = hook.result.current.closeTab('c', 'c'); });
  assert.equal(next, 'a');
  act(() => { next = hook.result.current.closeTab('a', 'a'); });
  assert.equal(next, null);
  assert.deepEqual(ids(hook.result.current.tabs), ['b']);
});

test('moveTab gives the dragged tab the place of the target in both directions and ignores unknown ids', () => {
  const hook = renderTabs({ selectedProject: project, selected: session('a', 'A') });
  for (const id of ['a', 'b', 'c']) openPermanent(hook, project, id, id.toUpperCase());

  act(() => hook.result.current.moveTab('c', 'a'));
  assert.deepEqual(ids(hook.result.current.tabs), ['c', 'a', 'b']);
  act(() => hook.result.current.moveTab('x', 'a'));
  assert.deepEqual(ids(hook.result.current.tabs), ['c', 'a', 'b']);
  act(() => hook.result.current.moveTab('c', 'b'));
  assert.deepEqual(ids(hook.result.current.tabs), ['a', 'b', 'c']);
  // Dragged onto the last tab, a tab becomes the last one.
  act(() => hook.result.current.moveTab('a', 'c'));
  assert.deepEqual(ids(hook.result.current.tabs), ['b', 'c', 'a']);
});

test('a session rename is followed by its tab, which keeps its place', () => {
  const hook = renderTabs({ selectedProject: project, selected: session('a', 'First') });
  hook.rerender({ selectedProject: project, selected: session('a', 'First renamed') });

  assert.equal(hook.result.current.tabs[0].title, 'First renamed');
  assert.equal(hook.result.current.tabs.length, 1);
});

test('the strip marks the active tab, selects on click and closes without selecting', () => {
  const onSelect = vi.fn();
  const onClose = vi.fn();
  renderStrip(
    [resolved('a', { title: 'First', status: 'running' }), resolved('b', { title: 'Second', status: 'attention' })],
    'a',
    { onSelect, onClose },
  );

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

test('double-click renames a permanent tab in place, Enter saves it and an unchanged name does nothing', () => {
  const onRename = vi.fn();
  renderStrip([resolved('a', { title: 'First' })], 'a', { onRename });

  fireEvent.doubleClick(screen.getByRole('tab'));
  const input = screen.getByRole('textbox', { name: 'Tab name' });
  fireEvent.change(input, { target: { value: 'Checkout work' } });
  fireEvent.keyDown(input, { key: 'Enter' });

  assert.deepEqual(onRename.mock.calls, [['a', 'Checkout work']]);
  assert.equal(screen.queryByRole('textbox'), null);

  fireEvent.doubleClick(screen.getByRole('tab'));
  fireEvent.keyDown(screen.getByRole('textbox', { name: 'Tab name' }), { key: 'Enter' });
  assert.equal(onRename.mock.calls.length, 1);
});

test('a preview tab is italic and a double-click keeps it open instead of renaming it', () => {
  const onPin = vi.fn();
  renderStrip([resolved('a', { title: 'Peek', isPreview: true })], 'a', { onPin });

  assert.ok(screen.getByText('Peek').className.includes('italic'));
  fireEvent.doubleClick(screen.getByRole('tab'));
  assert.deepEqual(onPin.mock.calls, [['a']]);
  assert.equal(screen.queryByRole('textbox'), null);
});

test('the context menu closes tabs to the left, right and all but this one', () => {
  const onCloseMany = vi.fn();
  renderStrip(['a', 'b', 'c'].map((id) => resolved(id)), 'b', { onCloseMany });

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

test('arrow keys move focus between tabs without selecting', () => {
  const onSelect = vi.fn();
  renderStrip(['a', 'b'].map((id) => resolved(id)), 'a', { onSelect });

  const [first, second] = screen.getAllByRole('tab');
  first.focus();
  fireEvent.keyDown(first, { key: 'ArrowRight' });
  assert.equal(document.activeElement, second);
  assert.equal(onSelect.mock.calls.length, 0);
});

test('the + button asks for a new session', () => {
  const onNewSession = vi.fn();
  renderStrip([resolved('a')], 'a', { onNewSession });

  fireEvent.click(screen.getByRole('button', { name: 'New session' }));
  assert.equal(onNewSession.mock.calls.length, 1);
});

test('the context menu shows how each action is reached without it', () => {
  renderStrip([resolved('a'), resolved('b', { isPreview: true })], 'a');

  fireEvent.contextMenu(screen.getAllByRole('tab')[0]);
  assert.ok(screen.getByRole('menuitem', { name: /Rename\s*Double-click/ }));
  assert.ok(screen.getByRole('menuitem', { name: /Close\s*Middle-click/ }));
  fireEvent.keyDown(document, { key: 'Escape' });

  // On a preview tab a double-click keeps it open, so rename is advertised with F2.
  fireEvent.contextMenu(screen.getAllByRole('tab')[1]);
  assert.ok(screen.getByRole('menuitem', { name: /Rename\s*F2/ }));
  assert.ok(screen.getByRole('menuitem', { name: /Keep Open\s*Double-click/ }));
});

test('a session of another project is not filed under the project still selected', () => {
  const hook = renderTabs({ selectedProject: project, selected: session('a1', 'A1') });
  const foreign = { ...session('b1', 'B1'), __projectId: 'p2' };

  // The sidebar shows the session first and selects its project a render later.
  hook.rerender({ selectedProject: project, selected: foreign });
  assert.deepEqual(ids(hook.result.current.tabs), ['a1']);
  hook.rerender({ selectedProject: other, selected: foreign });
  assert.deepEqual(hook.result.current.tabs.map((tab) => [tab.id, tab.projectId]), [['a1', 'p1'], ['b1', 'p2']]);
});

test('releasing the tab on screen leaves it as the only preview of its project', () => {
  const hook = renderTabs({ selectedProject: project, selected: session('a', 'A') });
  openPermanent(hook, project, 'a', 'A');
  hook.rerender({ selectedProject: project, selected: session('b', 'B') });
  hook.rerender({ selectedProject: project, selected: session('a', 'A') });

  act(() => hook.result.current.toggleSessionTab('a', 'p1', 'A'));
  assert.deepEqual(hook.result.current.tabs.map((tab) => [tab.id, tab.isPreview]), [['a', true]]);
});

test('setTabTitle updates the stored title of a tab that is not on screen', () => {
  const hook = renderTabs({ selectedProject: project, selected: null });
  act(() => hook.result.current.toggleSessionTab('a', 'p1', 'Old'));
  act(() => hook.result.current.setTabTitle('a', 'New'));
  assert.equal(hook.result.current.tabs[0].title, 'New');
});

test('a rename finished from the keyboard puts the focus back on the tab', () => {
  renderStrip([resolved('a', { title: 'First' })], 'a');

  for (const key of ['Enter', 'Escape']) {
    fireEvent.doubleClick(screen.getByRole('tab'));
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Tab name' }), { key });
    assert.equal(document.activeElement, screen.getByRole('tab'));
  }
});

test('a removal committing with a new selection does not drop the tab being added', () => {
  const hook = renderTabs({ selectedProject: project, selected: null });
  act(() => hook.result.current.toggleSessionTab('gone', 'p1', 'Gone'));

  act(() => {
    hook.result.current.toggleSessionTab('added', 'p1', 'Added');
    hook.result.current.closeTabs(['gone'], null);
  });

  assert.deepEqual(ids(hook.result.current.tabs), ['added']);
});
