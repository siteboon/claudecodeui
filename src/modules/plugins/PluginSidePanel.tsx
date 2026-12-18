import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';

import { Tooltip } from '@/shared/ui';
import { getLocalizedPluginText, pluginHasSlot } from '@/shared/utils';
import { readUserPreference, subscribeToUserPreferences, writeUserPreference } from '@/shared/userSettings';
import type { Project, ProjectSession } from '@/shared/types';
import { usePlugins } from '@/modules/plugins/context/PluginsContext';
import PluginIcon from '@/modules/plugins/PluginIcon';
import PluginTabContent from '@/modules/plugins/PluginTabContent';

type PluginSidePanelProps = {
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
};

/** What the panel remembers for the user: the plugin it shows (null when closed) and its width in pixels. */
type SidePanelState = {
  openPlugin: string | null;
  width: number;
};

const DEFAULT_WIDTH = 360;
const MIN_WIDTH = 240;
const MAX_WIDTH = 900;
const KEYBOARD_RESIZE_STEP = 16;

const clampWidth = (width: number) => Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width)));

function readSidePanelState(): SidePanelState {
  const stored = readUserPreference<Partial<SidePanelState> | null>('pluginSidePanel', null);
  return {
    openPlugin: typeof stored?.openPlugin === 'string' ? stored.openPlugin : null,
    width: typeof stored?.width === 'number' && Number.isFinite(stored.width) ? clampWidth(stored.width) : DEFAULT_WIDTH,
  };
}

/**
 * Rendered by the project-workspace module to the right of the chat. Shows one icon per enabled plugin
 * whose manifest asks for the 'panel' slot; an icon opens that plugin in a resizable panel through the
 * same mount contract as a plugin tab, with `context.surface` set to 'panel'. Renders nothing when no
 * plugin asks for the slot.
 */
export default function PluginSidePanel({ selectedProject, selectedSession }: PluginSidePanelProps) {
  const { t, i18n } = useTranslation('common');
  const { plugins } = usePlugins();
  // The open plugin and width, mirrored from the user's stored preference so they follow the user
  // between reloads and devices. Updated from the store when another tab or device changes it.
  const [panelState, setPanelState] = useState<SidePanelState>(readSidePanelState);
  // The width while a drag is in progress. Kept apart from `panelState` so a drag writes the
  // preference once, on release, and not on every pointer move.
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // The width the panel is shown at. CSS can shrink the panel below its stored width in a narrow
  // window; null until measured (and in environments without ResizeObserver).
  const [shownWidth, setShownWidth] = useState<number | null>(null);

  useEffect(() => subscribeToUserPreferences(() => setPanelState(readSidePanelState())), []);

  // The write notifies preference listeners (this panel included), so it stays out of a state updater.
  const updatePanelState = (next: Partial<SidePanelState>) => {
    const merged = { ...panelState, ...next };
    setPanelState(merged);
    writeUserPreference('pluginSidePanel', merged);
  };

  const panelPlugins = plugins.filter((plugin) => plugin.enabled && pluginHasSlot(plugin, 'panel'));
  // A stored plugin that was since disabled or uninstalled shows as closed, without forgetting it.
  const openPlugin = panelPlugins.find((plugin) => plugin.name === panelState.openPlugin) ?? null;
  const width = dragWidth ?? panelState.width;
  const isPanelOpen = openPlugin !== null;

  useEffect(() => {
    const panel = panelRef.current;
    if (!isPanelOpen || !panel || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => {
      const measured = Math.round(panel.getBoundingClientRect().width);
      setShownWidth(measured > 0 ? measured : null);
    });
    observer.observe(panel);
    return () => observer.disconnect();
  }, [isPanelOpen]);

  /** The width the user sees: the stored width, or less when CSS shrinks the panel. */
  const readDisplayedWidth = () => {
    const measured = Math.round(panelRef.current?.getBoundingClientRect().width ?? 0);
    return measured > 0 ? Math.min(width, measured) : width;
  };
  const displayedWidth = shownWidth === null ? width : Math.min(width, shownWidth);

  const handleResizePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    // Capture keeps the drag going while the pointer is over the plugin's own content, iframes included.
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragWidth(width);
  };

  const handleResizePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (dragWidth === null || !panelRef.current) return;
    // The panel's right edge stays put, so its new width is the distance from the pointer to that edge.
    setDragWidth(clampWidth(panelRef.current.getBoundingClientRect().right - event.clientX));
  };

  const handleResizePointerUp = () => {
    if (dragWidth === null) return;
    updatePanelState({ width: dragWidth });
    setDragWidth(null);
  };

  const handleResizeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // The handle is on the panel's left edge, so ArrowLeft makes the panel wider. Step from the
    // displayed width, so a key press changes the panel at once when CSS has shrunk it.
    const current = readDisplayedWidth();
    if (event.key === 'ArrowLeft') updatePanelState({ width: clampWidth(current + KEYBOARD_RESIZE_STEP) });
    else if (event.key === 'ArrowRight') updatePanelState({ width: clampWidth(current - KEYBOARD_RESIZE_STEP) });
    else return;
    event.preventDefault();
  };

  if (panelPlugins.length === 0) {
    return null;
  }

  const openPluginLabel = openPlugin ? getLocalizedPluginText(openPlugin, i18n).name : '';

  return (
    // Capped at half the workspace row so a narrow window keeps room for the chat; the panel shrinks first.
    <div className="flex h-full min-w-0 max-w-[50%] overflow-hidden border-l border-border/60">
      {openPlugin && (
        <section
          ref={panelRef}
          aria-label={openPluginLabel}
          className="relative flex h-full min-w-[200px] shrink flex-col bg-background"
          style={{ width }}
        >
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t('pluginPanel.resize', { defaultValue: 'Resize plugin panel' })}
            aria-valuenow={displayedWidth}
            aria-valuemin={MIN_WIDTH}
            aria-valuemax={MAX_WIDTH}
            tabIndex={0}
            onPointerDown={handleResizePointerDown}
            onPointerMove={handleResizePointerMove}
            onPointerUp={handleResizePointerUp}
            onPointerCancel={handleResizePointerUp}
            onKeyDown={handleResizeKeyDown}
            className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize touch-none hover:bg-primary/20 focus-visible:bg-primary/30 focus-visible:outline-none"
          />
          <header className="flex h-9 shrink-0 items-center gap-2 border-b border-border/60 px-3">
            <PluginIcon
              pluginName={openPlugin.name}
              iconFile={openPlugin.icon}
              className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-muted-foreground [&>svg]:h-full [&>svg]:w-full"
            />
            <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">{openPluginLabel}</span>
            <button
              type="button"
              onClick={() => updatePanelState({ openPlugin: null })}
              aria-label={t('pluginPanel.close', { defaultValue: 'Close panel' })}
              className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </header>
          <div className="min-h-0 flex-1 overflow-hidden">
            {/* Keyed by plugin so switching panels unmounts the old plugin before the next one mounts. */}
            <PluginTabContent
              key={openPlugin.name}
              pluginName={openPlugin.name}
              selectedProject={selectedProject}
              selectedSession={selectedSession}
              surface="panel"
            />
          </div>
        </section>
      )}

      <div
        role="toolbar"
        aria-orientation="vertical"
        aria-label={t('pluginPanel.toolbar', { defaultValue: 'Plugin panels' })}
        className="flex w-10 shrink-0 flex-col items-center gap-1 border-l border-border/60 bg-muted/30 py-2"
      >
        {panelPlugins.map((plugin) => {
          const label = getLocalizedPluginText(plugin, i18n).name;
          const isOpen = plugin.name === openPlugin?.name;
          return (
            <Tooltip key={plugin.name} content={label} position="left">
              <button
                type="button"
                aria-label={label}
                aria-pressed={isOpen}
                onClick={() => updatePanelState({ openPlugin: isOpen ? null : plugin.name })}
                className={`flex h-8 w-8 items-center justify-center rounded-md transition-colors ${
                  isOpen ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                }`}
              >
                <PluginIcon
                  pluginName={plugin.name}
                  iconFile={plugin.icon}
                  className="flex h-4 w-4 items-center justify-center [&>svg]:h-full [&>svg]:w-full"
                />
              </button>
            </Tooltip>
          );
        })}
      </div>
    </div>
  );
}
