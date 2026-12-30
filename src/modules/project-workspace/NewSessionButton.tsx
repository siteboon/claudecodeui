import { Check, ChevronDown, FolderOpen, Plus } from 'lucide-react';
import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { Project } from '@/shared/types';
import { Tooltip } from '@/shared/ui';
import { cn } from '@/shared/utils';
import HeaderPopover from '@/modules/project-workspace/HeaderPopover';

type NewSessionButtonProps = {
  projects: Project[];
  selectedProject: Project | null;
  /** Starts a new session in a project, with the provider that was used last. */
  onNewSession: (project: Project) => void;
};

/** From this many projects on, the picker gets a filter field. */
const FILTER_FROM_PROJECT_COUNT = 7;

/**
 * Rendered by WorkspaceSessionNav after the last session tab. The plus starts a
 * session in the project in view, the common case, in one click; the arrow
 * beside it picks another project first, as the mobile app's New Chat does.
 */
export default function NewSessionButton({ projects, selectedProject, onNewSession }: NewSessionButtonProps) {
  const { t } = useTranslation();
  const pickerButtonRef = useRef<HTMLButtonElement>(null);
  // Whether the project picker is showing.
  const [isPickerOpen, setIsPickerOpen] = useState(false);
  // What the user typed to narrow a long project list; cleared each time the picker closes.
  const [filter, setFilter] = useState('');

  const closePicker = useCallback(() => {
    setIsPickerOpen(false);
    setFilter('');
  }, []);

  const startIn = (project: Project) => {
    closePicker();
    onNewSession(project);
  };

  const query = filter.trim().toLowerCase();
  const matchingProjects = query
    ? projects.filter((project) => project.displayName.toLowerCase().includes(query))
    : projects;

  const newTabLabel = t('sessionTabs.newTab', { defaultValue: 'New tab' });
  const pickerLabel = t('sessionTabs.chooseProject', { defaultValue: 'Start in another project' });
  const hasOtherProjects = projects.some((project) => project.projectId !== selectedProject?.projectId);

  return (
    <div className="flex shrink-0 items-center">
      <Tooltip
        content={selectedProject
          ? t('sessionTabs.newTabIn', { project: selectedProject.displayName, defaultValue: 'New session in {{project}}' })
          : newTabLabel}
        position="bottom"
      >
        <button
          type="button"
          aria-label={newTabLabel}
          disabled={!selectedProject}
          onClick={() => selectedProject && onNewSession(selectedProject)}
          className={cn(
            'flex h-7 w-7 items-center justify-center text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/60 disabled:opacity-50',
            hasOtherProjects ? 'rounded-l-md' : 'rounded-md',
          )}
        >
          <Plus aria-hidden="true" className="h-4 w-4" />
        </button>
      </Tooltip>

      {hasOtherProjects && (
        <button
          ref={pickerButtonRef}
          type="button"
          aria-label={pickerLabel}
          title={pickerLabel}
          aria-haspopup="dialog"
          aria-expanded={isPickerOpen}
          onClick={() => (isPickerOpen ? closePicker() : setIsPickerOpen(true))}
          className="flex h-7 w-4 items-center justify-center rounded-r-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/60"
        >
          <ChevronDown aria-hidden="true" className="h-3 w-3" />
        </button>
      )}

      {isPickerOpen && (
        <HeaderPopover anchorRef={pickerButtonRef} onClose={closePicker} label={pickerLabel}>
          <div className="px-2 pb-1 pt-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            {t('sessionTabs.projectPickerTitle', { defaultValue: 'New session in' })}
          </div>
          {projects.length >= FILTER_FROM_PROJECT_COUNT && (
            <input
              type="search"
              autoFocus
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              aria-label={t('sessionTabs.filterProjects', { defaultValue: 'Filter projects' })}
              placeholder={t('sessionTabs.filterProjects', { defaultValue: 'Filter projects' })}
              className="mx-1 mb-1 h-8 rounded-md border border-border bg-background px-2 text-sm text-foreground outline-none focus:ring-1 focus:ring-primary"
            />
          )}
          <ul className="min-h-0 overflow-y-auto">
            {matchingProjects.map((project) => {
              const isCurrent = project.projectId === selectedProject?.projectId;
              return (
                <li key={project.projectId}>
                  <button
                    type="button"
                    onClick={() => startIn(project)}
                    className="flex min-h-9 w-full items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-primary/60"
                  >
                    <FolderOpen aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    <span className={cn('min-w-0 flex-1 truncate', isCurrent && 'font-semibold')}>{project.displayName}</span>
                    {isCurrent && (
                      <Check
                        role="img"
                        aria-label={t('sessionTabs.currentProject', { defaultValue: 'Project in view' })}
                        className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                      />
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
          {matchingProjects.length === 0 && (
            <p className="px-2 py-2 text-sm text-muted-foreground">
              {t('sessionTabs.noProjects', { defaultValue: 'No project matches' })}
            </p>
          )}
        </HeaderPopover>
      )}
    </div>
  );
}
