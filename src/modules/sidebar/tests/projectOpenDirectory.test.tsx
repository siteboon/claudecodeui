import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { test, vi } from 'vitest';

import type { Project, SessionWithProvider } from '@/shared/types';

vi.mock('@/modules/sidebar/SidebarProjectSessions', () => ({
  default: () => null,
}));

const { default: SidebarProjectItem } = await import('@/modules/sidebar/SidebarProjectItem');

const t = ((key: string, options?: string | { defaultValue?: string }) =>
  typeof options === 'string' ? options : options?.defaultValue ?? key) as unknown as TFunction;

const project: Project = {
  projectId: 'p1',
  name: 'project-one',
  displayName: 'Project One',
  fullPath: '/workspace/project-one',
  sessionMeta: { total: 1, hasMore: false },
};

const sessions: SessionWithProvider[] = [
  { id: 's1', summary: 'Session', __provider: 'claude' },
];

const noop = () => {};

const renderProject = (
  onOpenProjectDirectory: (projectId: string) => void,
  onToggleProject: (projectId: string) => void,
) => render(
  <SidebarProjectItem
    project={project}
    selectedProject={null}
    selectedSession={null}
    isExpanded={false}
    isDeleting={false}
    isStarred={false}
    isEditing={false}
    renameDraft=""
    sessions={sessions}
    initialSessionsLoaded
    isLoadingMoreSessions={false}
    currentTime={new Date('2026-11-27T10:00:00.000Z')}
    sessionRenameId={null}
    sessionRenameDraft=""
    tasksEnabled={false}
    mcpServerStatus={{ hasMCPServer: false, isConfigured: false }}
    onRenameDraftChange={noop}
    onToggleProject={onToggleProject}
    onProjectSelect={noop}
    onToggleStarProject={noop}
    onStartEditingProject={noop}
    onCancelEditingProject={noop}
    onSaveProjectName={noop}
    onOpenProjectDirectory={onOpenProjectDirectory}
    onDeleteProject={noop}
    onSessionSelect={noop}
    onArchiveSession={noop}
    onDeleteSession={noop}
    onLoadMoreSessions={noop}
    activeSessions={new Set()}
    backgroundSessionIds={new Set()}
    attentionSessionIds={new Set()}
    onNewSession={noop}
    onStartEditingSession={noop}
    onCancelEditingSession={noop}
    onSaveEditingSession={noop}
    selectedSessionIds={null}
    onSetSessionSelection={noop}
    onToggleSessionSelected={noop}
    onCancelSessionSelection={noop}
    onDeleteSelectedSessions={noop}
    t={t}
  />,
);

test('the project row opens its folder without toggling the project', () => {
  const openedProjectIds: string[] = [];
  let toggleCount = 0;
  renderProject(
    (projectId) => { openedProjectIds.push(projectId); },
    () => { toggleCount += 1; },
  );

  const folderButton = screen.getByRole('button', { name: 'tooltips.openProjectFolder' });
  const rowButton = screen.getByText('Project One').closest('button');
  assert.ok(rowButton, 'the row is a button');
  assert.equal(rowButton.contains(folderButton), false, 'the folder action is not nested inside the row button');

  fireEvent.click(folderButton);

  assert.deepEqual(openedProjectIds, ['p1']);
  assert.equal(toggleCount, 0, 'opening the folder must not expand or select the project');
});
