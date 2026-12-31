import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { test, vi } from 'vitest';

import SidebarProjectList from '@/modules/sidebar/SidebarProjectList';
import { mergeProjectOrder, moveProjectId, sortProjects } from '@/modules/sidebar/utils/sidebarProjectFormatting';
import type { Project, SidebarProjectListProps } from '@/shared/types';

vi.mock('@/shared/api', () => ({ api: {} }));
vi.mock('@/shared/hooks/useProviderCapabilities', () => ({ useSessionForkingProviders: () => new Set(['claude']) }));
vi.mock('@/modules/sidebar/hooks/useCompactSidebar', () => ({ useCompactSidebar: () => false }));

const project = (projectId: string, displayName: string, isStarred = false) =>
  ({ projectId, displayName, fullPath: `/${projectId}`, isStarred, sessions: [] }) as unknown as Project;

const projects = [project('b', 'Beta'), project('a', 'Alpha'), project('c', 'Gamma'), project('s', 'Zed', true)];
const ids = (list: Project[]) => list.map((entry) => entry.projectId);

test('manual order follows the stored list, keeps starred projects first and puts unlisted ones last by name', () => {
  assert.deepEqual(ids(sortProjects(projects, 'manual', ['c', 'b', 'a'])), ['s', 'c', 'b', 'a']);
  // A project the stored order has never seen (here Gamma and Alpha) follows the listed ones, in name order.
  assert.deepEqual(ids(sortProjects(projects, 'manual', ['b'])), ['s', 'b', 'a', 'c']);
  // Other modes ignore the stored order.
  assert.deepEqual(ids(sortProjects(projects, 'name', ['c', 'b', 'a'])), ['s', 'a', 'b', 'c']);
});

test('moveProjectId drops the dragged project just before the target in both directions', () => {
  const order = ['a', 'b', 'c', 'd'];
  assert.deepEqual(moveProjectId(order, 'd', 'b'), ['a', 'd', 'b', 'c']);
  assert.deepEqual(moveProjectId(order, 'a', 'c'), ['b', 'a', 'c', 'd']);
  assert.equal(moveProjectId(order, 'a', 'a'), null);
  assert.equal(moveProjectId(order, 'x', 'a'), null);
});

const t = ((key: string, fallback?: string | { defaultValue?: string; name?: string }) =>
  typeof fallback === 'string' ? fallback : (fallback?.defaultValue ?? key).replace(/{{(\w+)}}/g, (_, field) => String((fallback as Record<string, unknown>)?.[field] ?? ''))) as unknown as TFunction;
const noop = () => {};
const baseProps = (onMoveProject?: SidebarProjectListProps['onMoveProject']): SidebarProjectListProps => ({
  activeRename: null, activeSessions: new Set(), backgroundSessionIds: new Set(), attentionSessionIds: new Set(),
  onRenameDraftChange: noop, onStartEditingSession: noop, onCancelEditingSession: noop,
  onSaveEditingSession: noop, onArchiveSession: noop, onDeleteSession: noop,
  projects: projects.slice(0, 2), filteredProjects: projects.slice(0, 2), selectedProject: null, selectedSession: null,
  isLoading: false, loadingProgress: null, isProjectExpanded: () => false,
  initialSessionsLoaded: new Set(), currentTime: new Date(), deletingProjects: new Set(),
  tasksEnabled: false, mcpServerStatus: {}, getProjectSessions: () => [],
  onLoadMoreSessions: noop, loadingMoreProjects: new Set(), isProjectStarred: () => false,
  onToggleProject: noop, onProjectSelect: noop, onToggleStarProject: noop,
  onStartEditingProject: noop, onCancelEditingProject: noop, onSaveProjectName: noop, onDeleteProject: noop,
  onSessionSelect: noop, onNewSession: noop, sessionSelection: null, onSetSessionSelection: noop,
  onToggleSessionSelected: noop, onCancelSessionSelection: noop, onDeleteSelectedSessions: noop,
  onMoveProject, t,
});
const dataTransfer = { effectAllowed: '', setData: noop, setDragImage: noop };

test('dragging a project row onto another project asks to move it there', () => {
  const onMoveProject = vi.fn();
  render(<SidebarProjectList {...baseProps(onMoveProject)} />);

  const rows = [screen.getByText('Beta'), screen.getByText('Alpha')].map((label) => label.closest('[draggable]') as HTMLElement);
  assert.deepEqual(rows.map((row) => row.getAttribute('draggable')), ['true', 'true']);
  const targetRow = rows[0];

  // Beta is the first row, Alpha the second: Alpha is dragged by its row onto Beta.
  fireEvent.dragStart(rows[1], { dataTransfer });
  fireEvent.dragOver(targetRow, { dataTransfer });
  fireEvent.drop(targetRow, { dataTransfer });

  assert.deepEqual(onMoveProject.mock.calls, [['a', 'b', 'before']]);

  // Dragged downwards it lands after the target, which is how the last place is reached.
  fireEvent.dragStart(rows[0], { dataTransfer });
  fireEvent.dragOver(rows[1], { dataTransfer });
  fireEvent.drop(rows[1], { dataTransfer });
  assert.deepEqual(onMoveProject.mock.calls[1], ['b', 'a', 'after']);
});

test('without a move handler the rows cannot be dragged', () => {
  render(<SidebarProjectList {...baseProps(undefined)} />);

  assert.equal(screen.getByText('Beta').closest('[draggable=true]'), null);
});

test('dropping a project onto the row right below it changes nothing', () => {
  assert.equal(moveProjectId(['a', 'b', 'c'], 'a', 'b'), null);
});

test('a project cannot be dropped into the other starred group', () => {
  const onMoveProject = vi.fn();
  const mixed = [projects[3], projects[0]];
  render(<SidebarProjectList {...baseProps(onMoveProject)} projects={mixed} filteredProjects={mixed} />);
  const rows = [screen.getByText('Zed'), screen.getByText('Beta')].map((label) => label.closest('[draggable]') as HTMLElement);

  fireEvent.dragStart(rows[0], { dataTransfer });
  fireEvent.dragOver(rows[1], { dataTransfer });
  fireEvent.drop(rows[1], { dataTransfer });

  assert.equal(onMoveProject.mock.calls.length, 0);
});

test('Alt and an arrow on a project header move it one place and announce it', () => {
  const onMoveProject = vi.fn();
  render(<SidebarProjectList {...baseProps(onMoveProject)} />);
  const header = (name: string) => screen.getByText(name).closest('button.sticky') as HTMLElement;

  fireEvent.keyDown(header('Alpha'), { key: 'ArrowUp', altKey: true });
  assert.ok(screen.getByText('Moved Alpha to position 1 of 2'));
  fireEvent.keyDown(header('Beta'), { key: 'ArrowDown', altKey: true });
  // Without Alt, and past the end of the list, nothing happens.
  fireEvent.keyDown(header('Alpha'), { key: 'ArrowUp' });
  fireEvent.keyDown(header('Alpha'), { key: 'ArrowDown', altKey: true });

  assert.deepEqual(onMoveProject.mock.calls, [['a', 'b', 'before'], ['b', 'a', 'after']]);
});

test('moving after a neighbour leaves the hidden projects between them where they were', () => {
  // "h" is hidden by a search: only the focused "a" crosses it.
  assert.deepEqual(moveProjectId(['a', 'h', 'b'], 'a', 'b', 'after'), ['h', 'b', 'a']);
  assert.equal(moveProjectId(['a', 'b'], 'b', 'a', 'after'), null);
});

test('a stored project that is not listed keeps its place in the saved order', () => {
  assert.deepEqual(mergeProjectOrder(['a', 'archived', 'b', 'c'], ['c', 'a', 'b', 'new']), ['c', 'archived', 'a', 'b', 'new']);
  assert.deepEqual(mergeProjectOrder([], ['b', 'a']), ['b', 'a']);
});
