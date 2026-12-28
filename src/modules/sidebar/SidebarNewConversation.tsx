import { ChevronDown, Folder, FolderOpen, Plus } from 'lucide-react';
import type { TFunction } from 'i18next';

import { ActionMenu } from '@/shared/ui';
import type { Project, RecentConversationListItem } from '@/shared/types';

// How many other projects the menu offers. It lists them most recently used
// first, so the rest are the ones least likely to be wanted here; for those
// the menu ends in "All projects". A fixed count also keeps the menu on screen.
const MAX_OTHER_PROJECTS = 10;

type SidebarNewConversationProps = {
  /** Every project of the sidebar, in the order Projects lists them: starred first, then the chosen sort. */
  projects: Project[];
  /** The project that is open, if one is. With an archived session open it is not one of `projects`. */
  selectedProject: Project | null;
  /** The loaded recent conversations, newest first: they say which projects were used last. */
  recentConversations: RecentConversationListItem[];
  /** Whether that list has been answered yet. An empty list that was never loaded says nothing. */
  hasLoadedRecentConversations: boolean;
  onNewSession: (project: Project) => void;
  /** Opens the Projects tab, for a project the menu has no room for. */
  onShowAllProjects: () => void;
  t: TFunction;
};

/**
 * Orders the projects by how likely a new chat belongs in them: the open one,
 * then the ones the recent conversations are in, newest first, then the rest.
 */
function orderProjectsForNewSession(
  projects: Project[],
  selectedProject: Project | null,
  recentConversations: RecentConversationListItem[],
): Project[] {
  const byId = new Map(projects.map((project) => [project.projectId, project]));
  // The open project comes first also when it is not listed: the project of
  // an archived session is open without being among the active ones, and a
  // new session there is what brings it back.
  if (selectedProject && !byId.has(selectedProject.projectId)) {
    byId.set(selectedProject.projectId, selectedProject);
  }
  const ordered = new Map<string, Project>();
  const candidateIds = [
    selectedProject?.projectId,
    ...recentConversations.map((conversation) => conversation.projectId),
    ...projects.map((project) => project.projectId),
  ];
  for (const projectId of candidateIds) {
    const project = projectId ? byId.get(projectId) : undefined;
    if (project && !ordered.has(project.projectId)) {
      ordered.set(project.projectId, project);
    }
  }
  return [...ordered.values()];
}

/**
 * Rendered by SidebarContent at the top of the Conversations tab, which listed
 * chats and had no way to start one: that took a trip to Projects, opening a
 * project there and pressing its "New Session". The button starts a chat in the
 * project in use; the menu beside it starts one in another.
 */
export default function SidebarNewConversation({
  projects,
  selectedProject,
  recentConversations,
  hasLoadedRecentConversations,
  onNewSession,
  onShowAllProjects,
  t,
}: SidebarNewConversationProps) {
  const [target, ...others] = orderProjectsForNewSession(projects, selectedProject, recentConversations);
  // No project yet: the header's "new project" is the first step, not this.
  if (!target) {
    return null;
  }
  // With no project open the target is the one used last, and that is not
  // known before the conversations have loaded: shown now, the button would
  // name the first project and change under the pointer a moment later.
  if (!selectedProject && !hasLoadedRecentConversations) {
    return null;
  }

  const chooseProjectLabel = t('recent.newSessionChooseProject', 'New Session in another project');

  return (
    <div className="flex items-center gap-1 px-1 pb-2" data-testid="conversations-new-session">
      <button
        type="button"
        onClick={() => onNewSession(target)}
        title={t('recent.newSessionIn', { project: target.displayName, defaultValue: 'New Session in {{project}}' })}
        className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-border/70 bg-background px-3 py-2 text-left text-sm font-medium text-foreground transition-colors hover:bg-accent/60 focus:outline-none focus-visible:ring-1 focus-visible:ring-primary"
      >
        <Plus className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
        <span className="flex-shrink-0">{t('recent.newSession', 'New Session')}</span>
        <span className="min-w-0 truncate font-normal text-muted-foreground">{target.displayName}</span>
      </button>
      {others.length > 0 && (
        <ActionMenu
          label={chooseProjectLabel}
          ariaLabel={chooseProjectLabel}
          icon={ChevronDown}
          iconOnly
          portal
          variant="ghost"
          size="sm"
          className="flex-none"
          triggerClassName="h-9 rounded-lg px-2 text-muted-foreground hover:text-foreground"
          items={[
            ...others.slice(0, MAX_OTHER_PROJECTS).map((project) => ({
              key: project.projectId,
              label: project.displayName,
              icon: Folder,
              onSelect: () => onNewSession(project),
            })),
            // Never a dead end: what did not fit is listed under Projects.
            ...(others.length > MAX_OTHER_PROJECTS
              ? [{
                key: 'all-projects',
                label: t('recent.newSessionAllProjects', 'All projects'),
                icon: FolderOpen,
                showDividerBefore: true,
                onSelect: onShowAllProjects,
              }]
              : []),
          ]}
        />
      )}
    </div>
  );
}
