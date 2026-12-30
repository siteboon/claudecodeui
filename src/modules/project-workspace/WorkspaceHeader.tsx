import { useEffect, useRef, type ReactNode } from 'react';

import type { AppTab, Project, ProjectSession, WorkspaceTool } from '@/shared/types';
import MobileMenuButton from '@/modules/project-workspace/MobileMenuButton';
import WorkspaceConnectionStatus from '@/modules/project-workspace/WorkspaceConnectionStatus';
import WorkspaceTabs from '@/modules/project-workspace/WorkspaceTabs';
import WorkspaceTitle from '@/modules/project-workspace/WorkspaceTitle';

type WorkspaceHeaderProps = {
  /** The view the main area shows: Chat or Shell, or a tool while its panel is over them. */
  activeTab: AppTab;
  /** Shows a view where it belongs: Chat and Shell in the main area, a tool in the side panel. */
  setActiveTab: (view: AppTab) => void;
  /**
   * The tool open in the side panel, which on a wide screen sits beside the main view. Left out
   * where there is no panel beside the main view: the tool in view, if any, is then the open one.
   */
  openTool?: WorkspaceTool | null;
  /** Opens a tool in the side panel, or closes the open one. Left out, a tool is only ever opened. */
  onToggleTool?: (tool: WorkspaceTool) => void;
  /**
   * Whether the side panel is over the main view. With a tool in it `activeTab` already says so;
   * with only a file in it `activeTab` is still Chat or Shell, and this keeps the switch from
   * marking a view that is not on screen.
   */
  isMainViewCovered?: boolean;
  selectedProject: Project;
  selectedSession: ProjectSession | null;
  shouldShowTasksTab: boolean;
  shouldShowBrowserTab: boolean;
  /** True when the visible co-browse engine is selected; the Browser tab is then labelled Co-browse. */
  shouldLabelBrowserTabAsCobrowse?: boolean;
  isMobile: boolean;
  onMenuClick: () => void;
  /** Persists a new title for a session; resolves false when the backend refuses it. */
  onRenameSession: (sessionId: string, summary: string) => Promise<boolean>;
  /**
   * The open sessions: on desktop the strip of session tabs, which takes the place of the title,
   * and on a phone the button that lists them, which sits beside the title.
   */
  sessionNav?: ReactNode;
};

/**
 * Rendered by WorkspaceMain as the one bar above the workspace: which project
 * is open, the open sessions, the chat connection status, the switch between
 * Chat and Shell and the tools of the side panel. One row on desktop; on a
 * phone the switch and the tools get a row of their own under the title.
 */
export default function WorkspaceHeader({
  activeTab,
  setActiveTab,
  openTool,
  onToggleTool,
  isMainViewCovered = false,
  selectedProject,
  selectedSession,
  shouldShowTasksTab,
  shouldShowBrowserTab,
  shouldLabelBrowserTabAsCobrowse = false,
  isMobile,
  onMenuClick,
  onRenameSession,
  sessionNav,
}: WorkspaceHeaderProps) {
  const viewsScrollRef = useRef<HTMLDivElement>(null);

  // The views only scroll when the header is too narrow for them. A mouse wheel has no
  // sideways axis, so its up and down moves the row.
  useEffect(() => {
    const el = viewsScrollRef.current;
    if (!el) return;

    const handleWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;

      const maxScrollLeft = el.scrollWidth - el.clientWidth;
      const canMove = event.deltaY < 0 ? el.scrollLeft > 0 : el.scrollLeft < maxScrollLeft;
      if (!canMove) return;

      event.preventDefault();
      const lineMultiplier = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 20 : 1;
      el.scrollBy({ left: event.deltaY * lineMultiplier, behavior: 'auto' });
    };

    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [isMobile]);

  const toolInView: WorkspaceTool | null = activeTab === 'chat' || activeTab === 'shell' ? null : activeTab;
  const shownOpenTool = openTool === undefined ? toolInView : openTool;

  // Keeps the control of what is in view in sight when the row is scrolled: the open tool
  // when there is one, since it is the one that may be off the edge, else the main view.
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      const el = viewsScrollRef.current;
      const activeTabElement = el?.querySelector<HTMLElement>('[aria-pressed="true"]')
        ?? el?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      if (el && activeTabElement && el.scrollWidth > el.clientWidth) {
        activeTabElement.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
      }
    });

    return () => window.cancelAnimationFrame(frame);
  }, [activeTab, shownOpenTool]);

  const views = (
    <WorkspaceTabs
      frontView={isMainViewCovered && toolInView === null ? null : activeTab}
      openTool={shownOpenTool}
      onShowView={setActiveTab}
      onToggleTool={onToggleTool ?? setActiveTab}
      shouldShowTasksTab={shouldShowTasksTab}
      shouldShowBrowserTab={shouldShowBrowserTab}
      shouldLabelBrowserTabAsCobrowse={shouldLabelBrowserTabAsCobrowse}
      isMobile={isMobile}
    />
  );

  if (isMobile) {
    return (
      <header className="pwa-header-safe flex-shrink-0 border-b border-border/60 bg-background/95 px-3 py-1.5 backdrop-blur-sm">
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex min-w-0 items-center gap-2">
            <MobileMenuButton onMenuClick={onMenuClick} />
            <WorkspaceTitle
              activeTab={activeTab}
              selectedProject={selectedProject}
              selectedSession={selectedSession}
              shouldShowTasksTab={shouldShowTasksTab}
              shouldLabelBrowserTabAsCobrowse={shouldLabelBrowserTabAsCobrowse}
              onRenameSession={onRenameSession}
            />
            <WorkspaceConnectionStatus />
            {sessionNav && <div className="ml-auto flex shrink-0 items-center">{sessionNav}</div>}
          </div>
          <div
            ref={viewsScrollRef}
            className="scrollbar-hide -mx-3 overflow-x-auto overscroll-x-contain px-3 [-webkit-overflow-scrolling:touch]"
          >
            {views}
          </div>
        </div>
      </header>
    );
  }

  return (
    <header className="pwa-header-safe flex-shrink-0 border-b border-border/60 bg-background/95 px-2 backdrop-blur-sm sm:px-3">
      <div className="flex h-11 min-w-0 items-center gap-2">
        {/* Files, Source Control and Shell work on this project whichever session tab is in view. */}
        <span
          title={selectedProject.displayName}
          className="max-w-36 shrink-0 truncate text-[13px] font-medium text-muted-foreground"
        >
          {selectedProject.displayName}
        </span>
        <span aria-hidden="true" className="h-4 w-px shrink-0 bg-border" />

        <div className="flex min-w-40 flex-1 items-center">{sessionNav}</div>

        <WorkspaceConnectionStatus />

        <div
          ref={viewsScrollRef}
          className="scrollbar-hide min-w-0 shrink overflow-x-auto overscroll-x-contain"
        >
          {views}
        </div>
      </div>
    </header>
  );
}
