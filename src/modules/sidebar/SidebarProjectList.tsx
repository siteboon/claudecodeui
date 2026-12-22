import { MoreVertical } from 'lucide-react';
import { useEffect, useState } from 'react';

import type { SidebarProjectListProps } from '@/shared/types';
import { cn, getPageTitle } from '@/shared/utils';
import SidebarProjectItem from '@/modules/sidebar/SidebarProjectItem';
import SidebarProjectsState from '@/modules/sidebar/SidebarProjectsState';


/** Rendered by SidebarContent to list the filtered projects, delegating each row to SidebarProjectItem. */
export default function SidebarProjectList({
  includeOffPagePins = true,
  onMoveProject,
  projects,
  filteredProjects,
  selectedProject,
  selectedSession,
  isLoading,
  loadingProgress,
  isProjectExpanded,
  activeRename,
  initialSessionsLoaded,
  currentTime,

  deletingProjects,
  tasksEnabled,
  mcpServerStatus,
  getProjectSessions,
  onLoadMoreSessions,
  loadingMoreProjects,
  activeSessions,
  backgroundSessionIds,
  attentionSessionIds,
  isProjectStarred,
  onRenameDraftChange,
  onToggleProject,
  onProjectSelect,
  onToggleStarProject,
  onStartEditingProject,
  onCancelEditingProject,
  onSaveProjectName,
  onDeleteProject,
  onSessionSelect,
  onArchiveSession,
  onDeleteSession,
  onForkSession,
  onNewSession,
  onStartEditingSession,
  onCancelEditingSession,
  onSaveEditingSession,
  sessionSelection,
  onSetSessionSelection,
  onToggleSessionSelected,
  onCancelSessionSelection,
  onDeleteSelectedSessions,
  t,
}: SidebarProjectListProps) {
  const pageTitle = getPageTitle(selectedProject, selectedSession);
  const canReorder = onMoveProject !== undefined;
  // The row being dragged and the one it is over, so the list can mark where the drop lands (just before that row).
  const [draggedProjectId, setDraggedProjectId] = useState<string | null>(null);
  const [dragOverProjectId, setDragOverProjectId] = useState<string | null>(null);
  const endDrag = () => {
    setDraggedProjectId(null);
    setDragOverProjectId(null);
  };
  const state = (
    <SidebarProjectsState
      isLoading={isLoading}
      loadingProgress={loadingProgress}
      projectsCount={projects.length}
      filteredProjectsCount={filteredProjects.length}
      t={t}
    />
  );

  useEffect(() => {
    document.title = pageTitle;
  }, [pageTitle]);

  const showProjects = !isLoading && projects.length > 0 && filteredProjects.length > 0;

  return (
      <div className="pb-safe-area-inset-bottom md:space-y-1">
        {!showProjects
          ? state
          : filteredProjects.map((project) => {
              // Both renames are resolved here rather than inside the row, so
              // every other row is handed the same scalars on each keystroke and
              // its memo boundary holds.
              const renamingProject =
                activeRename?.target === 'project' && activeRename.id === project.projectId
                  ? activeRename
                  : null;
              const renamingSession =
                activeRename?.target === 'session' && activeRename.projectId === project.projectId
                  ? activeRename
                  : null;
              // Resolved here for the same reason as the renames: only the
              // project in selection mode sees a set, every other row keeps
              // being handed the same `null` and its memo holds.
              const selectedSessionIds =
                sessionSelection?.projectId === project.projectId ? sessionSelection.sessionIds : null;

              // React key + per-project state lookups all use the DB `projectId`
              // so they remain stable across renames and session changes.
              return (
              <div
                key={project.projectId}
                // The whole project row can be grabbed, so clicking, renaming and starring work as before (a drag only
                // starts once the pointer moves). Its sticky header gets room on the right for the three-dot hint.
                draggable={canReorder && renamingProject === null}
                onDragStart={(event) => {
                  // A session link inside the open project starts its own drag, which bubbles up here; only a drag of the row itself counts.
                  if (event.target !== event.currentTarget) return;
                  event.dataTransfer.effectAllowed = 'move';
                  // Firefox starts no drag without data; the project's header line is the drag image.
                  event.dataTransfer.setData('text/plain', project.projectId);
                  const header = event.currentTarget.querySelector('button') ?? event.currentTarget;
                  event.dataTransfer.setDragImage(header, 16, 16);
                  setDraggedProjectId(project.projectId);
                }}
                onDragEnd={endDrag}
                className={cn(
                  'group/project relative',
                  canReorder && '[&_button.sticky]:md:pr-7',
                  dragOverProjectId === project.projectId && draggedProjectId !== project.projectId && 'border-t-2 border-t-primary',
                )}
                onDragOver={(event) => {
                  if (!canReorder || draggedProjectId === null) return;
                  event.preventDefault();
                  setDragOverProjectId(project.projectId);
                }}
                onDragLeave={() => setDragOverProjectId((current) => (current === project.projectId ? null : current))}
                onDrop={(event) => {
                  event.preventDefault();
                  if (canReorder && draggedProjectId !== null) onMoveProject?.(draggedProjectId, project.projectId);
                  endDrag();
                }}
              >
                {canReorder && renamingProject === null && (
                  // A hint that the row can be dragged: it sits in the project's own header line (not the vertical
                  // middle of the block, which grows with the open session list), above that sticky header (z-10),
                  // and lets pointer events through so the row itself is what gets grabbed.
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute right-1 top-7 z-20 hidden h-8 w-4 -translate-y-1/2 items-center justify-center text-muted-foreground opacity-60 transition-opacity group-hover/project:opacity-100 md:flex"
                  >
                    <MoreVertical className="h-4 w-4 flex-shrink-0" />
                  </span>
                )}
              <SidebarProjectItem
                project={project}
                selectedProject={selectedProject}
                selectedSession={selectedSession}
                isExpanded={isProjectExpanded(project.projectId)}
                isDeleting={deletingProjects.has(project.projectId)}
                isStarred={isProjectStarred(project.projectId)}
                isEditing={renamingProject !== null}
                renameDraft={renamingProject?.draft ?? ''}
                includeOffPagePins={includeOffPagePins}
                sessions={getProjectSessions(project)}
                initialSessionsLoaded={initialSessionsLoaded.has(project.projectId)}
                isLoadingMoreSessions={loadingMoreProjects.has(project.projectId)}
                currentTime={currentTime}
                sessionRenameId={renamingSession?.id ?? null}
                sessionRenameDraft={renamingSession?.draft ?? ''}
                tasksEnabled={tasksEnabled}
                mcpServerStatus={mcpServerStatus}
                onRenameDraftChange={onRenameDraftChange}
                onToggleProject={onToggleProject}
                onProjectSelect={onProjectSelect}
                onToggleStarProject={onToggleStarProject}
                onStartEditingProject={onStartEditingProject}
                onCancelEditingProject={onCancelEditingProject}
                onSaveProjectName={onSaveProjectName}
                onDeleteProject={onDeleteProject}
                onSessionSelect={onSessionSelect}
                onArchiveSession={onArchiveSession}
                onDeleteSession={onDeleteSession}
                onForkSession={onForkSession}
                onLoadMoreSessions={onLoadMoreSessions}
                activeSessions={activeSessions}
                backgroundSessionIds={backgroundSessionIds}
                attentionSessionIds={attentionSessionIds}
                onNewSession={onNewSession}
                onStartEditingSession={onStartEditingSession}
                onCancelEditingSession={onCancelEditingSession}
                onSaveEditingSession={onSaveEditingSession}
                selectedSessionIds={selectedSessionIds}
                onSetSessionSelection={onSetSessionSelection}
                onToggleSessionSelected={onToggleSessionSelected}
                onCancelSessionSelection={onCancelSessionSelection}
                onDeleteSelectedSessions={onDeleteSelectedSessions}
                t={t}
              />
              </div>
            );
          })}
    </div>
  );
}
