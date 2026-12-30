import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { AppTab, WorkspaceMainView, WorkspacePanelFront, WorkspaceTool, WorkspaceViews } from '@/shared/types';
import { getPluginNameOfView } from '@/shared/utils';

const MAIN_VIEW_KEY = 'workspace-main-view';
const TOOL_KEY = 'workspace-side-tool';
const PANEL_WIDTH_KEY = 'workspace-side-panel-width';
const PANEL_EXPANDED_KEY = 'workspace-side-panel-expanded';

const BUILT_IN_TOOLS: ReadonlySet<string> = new Set(['files', 'git', 'tasks', 'browser']);

/** The part of the layout that is state; the rest of `WorkspaceViews` is the ways to change it. */
type ViewsState = Pick<WorkspaceViews, 'mainView' | 'tool' | 'panelFront' | 'panelWidth' | 'panelExpanded'>;

const isMainView = (view: string | null): view is WorkspaceMainView => view === 'chat' || view === 'shell';

const isTool = (view: string | null): view is WorkspaceTool => (
  view !== null && (BUILT_IN_TOOLS.has(view) || getPluginNameOfView(view) !== null)
);

const readStoredViews = (): ViewsState => {
  const views: ViewsState = { mainView: 'chat', tool: null, panelFront: 'tool', panelWidth: null, panelExpanded: false };
  try {
    const mainView = localStorage.getItem(MAIN_VIEW_KEY);
    const tool = localStorage.getItem(TOOL_KEY);
    const panelWidth = Number(localStorage.getItem(PANEL_WIDTH_KEY));
    if (isMainView(mainView)) views.mainView = mainView;
    if (isTool(tool)) views.tool = tool;
    if (Number.isFinite(panelWidth) && panelWidth > 0) views.panelWidth = panelWidth;
    // An expanded panel with nothing in it would hide the main view behind an empty one.
    views.panelExpanded = views.tool !== null && localStorage.getItem(PANEL_EXPANDED_KEY) === 'true';
  } catch {
    // Storage is unavailable: start from the default layout.
  }
  return views;
};

const storeViews = (views: ViewsState) => {
  try {
    localStorage.setItem(MAIN_VIEW_KEY, views.mainView);
    if (views.tool === null) localStorage.removeItem(TOOL_KEY);
    else localStorage.setItem(TOOL_KEY, views.tool);
    if (views.panelWidth === null) localStorage.removeItem(PANEL_WIDTH_KEY);
    else localStorage.setItem(PANEL_WIDTH_KEY, String(Math.round(views.panelWidth)));
    localStorage.setItem(PANEL_EXPANDED_KEY, String(views.panelExpanded));
  } catch {
    // Storage is full or unavailable: the layout still works for this visit.
  }
};

/**
 * The layout of the workspace: Chat or Shell in the main area, and at most one
 * tool (Files, Source Control, Browser, Tasks, a plugin) in a panel beside it.
 * Called once, by useProjectsState, which hands it to the header and the layout.
 */
export function useWorkspaceViews(): WorkspaceViews {
  // The layout the user chose. It starts from what this browser saved, so a reload keeps the
  // main view, the open tool and the panel's size.
  const [views, setViews] = useState<ViewsState>(readStoredViews);
  // Whether an open tool hides the main view even when the panel is not expanded. Only read
  // when something asks for the main view, so the layout reports it without a render.
  const toolCoversMainRef = useRef(false);

  useEffect(() => {
    storeViews(views);
  }, [views]);

  // The main view is in sight once the panel is back beside it, or closed where there is
  // no room beside it.
  const withMainInSight = useCallback((current: ViewsState, mainView: WorkspaceMainView): ViewsState => {
    const tool = toolCoversMainRef.current ? null : current.tool;
    if (current.mainView === mainView && current.tool === tool && !current.panelExpanded) {
      return current;
    }
    return { ...current, mainView, tool, panelExpanded: false };
  }, []);

  const showView = useCallback((view: AppTab) => {
    setViews((current) => {
      if (isMainView(view)) {
        return withMainInSight(current, view);
      }
      if (current.tool === view && current.panelFront === 'tool') {
        return current;
      }
      return { ...current, tool: view, panelFront: 'tool' };
    });
  }, [withMainInSight]);

  const toggleTool = useCallback((tool: WorkspaceTool) => {
    setViews((current) => (
      current.tool === tool
        ? { ...current, tool: null }
        : { ...current, tool, panelFront: 'tool' }
    ));
  }, []);

  const closeTool = useCallback(() => {
    setViews((current) => (current.tool === null ? current : { ...current, tool: null }));
  }, []);

  const revealMain = useCallback(() => {
    setViews((current) => withMainInSight(current, current.mainView));
  }, [withMainInSight]);

  const setPanelFront = useCallback((panelFront: WorkspacePanelFront) => {
    setViews((current) => (current.panelFront === panelFront ? current : { ...current, panelFront }));
  }, []);

  const setPanelWidth = useCallback((panelWidth: number) => {
    setViews((current) => (current.panelWidth === panelWidth ? current : { ...current, panelWidth }));
  }, []);

  const setPanelExpanded = useCallback((panelExpanded: boolean) => {
    setViews((current) => (current.panelExpanded === panelExpanded ? current : { ...current, panelExpanded }));
  }, []);

  const setToolCoversMain = useCallback((covers: boolean) => {
    toolCoversMainRef.current = covers;
  }, []);

  return useMemo(
    () => ({
      ...views,
      showView,
      toggleTool,
      closeTool,
      revealMain,
      setPanelFront,
      setPanelWidth,
      setPanelExpanded,
      setToolCoversMain,
    }),
    [views, showView, toggleTool, closeTool, revealMain, setPanelFront, setPanelWidth, setPanelExpanded, setToolCoversMain],
  );
}
