import { ChevronDown, Layers, Plus } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';

import type { SessionTabView } from '@/shared/types';
import { cn } from '@/shared/utils';
import HeaderPopover from '@/modules/project-workspace/HeaderPopover';
import NewSessionButton from '@/modules/project-workspace/NewSessionButton';
import SessionTab from '@/modules/project-workspace/SessionTab';
import SessionTabList from '@/modules/project-workspace/SessionTabList';
import { useSessionTabs } from '@/modules/project-workspace/hooks/useSessionTabs';

type WorkspaceSessionNavProps = {
  isMobile: boolean;
};

/** The narrowest a tab may get before the strip moves tabs into the overflow menu instead. */
const MIN_TAB_WIDTH = 116;
/** Room the strip keeps for the overflow button and the new-session button. */
const STRIP_CONTROLS_WIDTH = 104;

/**
 * Splits the tabs into the ones the strip has room for and the rest. The tab in
 * view is always among the visible ones: when it would fall outside, it takes
 * the last visible place. An unmeasured strip (width 0) shows every tab.
 */
const splitTabsByRoom = (tabs: SessionTabView[], stripWidth: number) => {
  const room = stripWidth > 0
    ? Math.max(1, Math.floor((stripWidth - STRIP_CONTROLS_WIDTH) / MIN_TAB_WIDTH))
    : tabs.length;
  if (tabs.length <= room) {
    return { visible: tabs, hidden: [] as SessionTabView[] };
  }

  const visible = tabs.slice(0, room);
  const active = tabs.find((tab) => tab.isActive);
  if (active && !visible.includes(active)) {
    visible[room - 1] = active;
  }
  return { visible, hidden: tabs.filter((tab) => !visible.includes(tab)) };
};

/**
 * Rendered by WorkspaceMain into the header: on desktop the strip of open
 * session tabs with its new-session button, on a phone a button that lists the
 * open sessions, because a strip of tabs does not fit there.
 */
export default function WorkspaceSessionNav({ isMobile }: WorkspaceSessionNavProps) {
  const { t } = useTranslation();
  const { tabs, projects, selectedProject, selectTab, closeTab, startNewSession, renameSession } = useSessionTabs();

  const stripRef = useRef<HTMLDivElement>(null);
  const listButtonRef = useRef<HTMLButtonElement>(null);
  // The strip's measured width, which decides how many tabs it shows before the overflow menu.
  const [stripWidth, setStripWidth] = useState(0);
  // Whether the list of sessions (the overflow menu, or the whole list on a phone) is showing.
  const [isListOpen, setIsListOpen] = useState(false);

  useEffect(() => {
    const strip = stripRef.current;
    if (!strip || typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(() => setStripWidth(strip.clientWidth));
    observer.observe(strip);
    setStripWidth(strip.clientWidth);
    return () => observer.disconnect();
  }, [isMobile]);

  const closeList = useCallback(() => setIsListOpen(false), []);

  const selectFromList = (tabId: string) => {
    closeList();
    selectTab(tabId);
  };

  // Arrow keys move the focus along the strip without opening each session on the way;
  // Enter or Space opens the focused one. Delete closes it.
  const handleStripKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (target.getAttribute('role') !== 'tab') {
      return;
    }
    const tabButtons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const currentIndex = tabButtons.indexOf(target as HTMLButtonElement);

    if (event.key === 'Delete') {
      const tabId = target.dataset.tabId;
      if (tabId) {
        event.preventDefault();
        // The focus moves to the tab that takes the closed one's place, not off the strip.
        (tabButtons[currentIndex + 1] ?? tabButtons[currentIndex - 1])?.focus();
        closeTab(tabId);
      }
      return;
    }

    let nextIndex: number;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % tabButtons.length;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + tabButtons.length) % tabButtons.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = tabButtons.length - 1;
    else return;

    event.preventDefault();
    tabButtons[nextIndex]?.focus();
  };

  const { visible, hidden } = splitTabsByRoom(tabs, isMobile ? 0 : stripWidth);
  const listLabel = t('sessionTabs.label', { defaultValue: 'Open sessions' });

  // The overflow menu has nothing to show once every tab fits again (its last row was closed,
  // the window got wider). Left open, it would come back by itself with the next tab that
  // does not fit.
  if (isListOpen && !isMobile && hidden.length === 0) {
    setIsListOpen(false);
  }

  if (isMobile) {
    // The unsent new session is not a row of its own: the list's "New Session" row stands for it.
    const sessionTabs = tabs.filter((tab) => !tab.isDraft);
    const isDraftInView = tabs.some((tab) => tab.isDraft && tab.isActive);
    const openCountLabel = t('sessionTabs.openCount', { count: sessionTabs.length, defaultValue: '{{count}} open sessions' });
    return (
      <>
        <button
          ref={listButtonRef}
          type="button"
          aria-label={openCountLabel}
          aria-haspopup="dialog"
          aria-expanded={isListOpen}
          onClick={() => setIsListOpen((open) => !open)}
          className="flex h-11 min-w-[44px] shrink-0 items-center justify-center gap-1 rounded-md px-2 text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/60"
        >
          <Layers aria-hidden="true" className="h-4 w-4" />
          <span className="text-xs font-semibold tabular-nums">{sessionTabs.length}</span>
        </button>
        {isListOpen && (
          <HeaderPopover anchorRef={listButtonRef} onClose={closeList} align="end" label={listLabel}>
            <SessionTabList tabs={sessionTabs} onSelect={selectFromList} onClose={closeTab} />
            {selectedProject && (
              <button
                type="button"
                aria-current={isDraftInView ? 'true' : undefined}
                onClick={() => {
                  closeList();
                  startNewSession(selectedProject);
                }}
                className={cn(
                  'flex min-h-11 w-full shrink-0 items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-primary/60',
                  sessionTabs.length > 0 && 'mt-1 border-t border-border/60',
                  isDraftInView && 'font-semibold',
                )}
              >
                <Plus aria-hidden="true" className="h-4 w-4 text-muted-foreground" />
                {t('mainContent.newSession')}
              </button>
            )}
          </HeaderPopover>
        )}
      </>
    );
  }

  const moreLabel = t('sessionTabs.more', { count: hidden.length, defaultValue: '{{count}} more open sessions' });

  return (
    <div ref={stripRef} className="flex min-w-0 flex-1 items-center gap-0.5">
      <div
        role="tablist"
        aria-label={listLabel}
        onKeyDown={handleStripKeyDown}
        className="flex min-w-0 items-center gap-0.5 overflow-hidden p-0.5"
      >
        {visible.map((tab) => (
          <SessionTab
            key={tab.id}
            tab={tab}
            onSelect={selectTab}
            onClose={closeTab}
            onRenameSession={renameSession}
          />
        ))}
      </div>

      {hidden.length > 0 && (
        <button
          ref={listButtonRef}
          type="button"
          aria-label={moreLabel}
          title={moreLabel}
          aria-haspopup="dialog"
          aria-expanded={isListOpen}
          onClick={() => setIsListOpen((open) => !open)}
          className="flex h-7 shrink-0 items-center gap-0.5 rounded-md px-1.5 text-xs font-semibold tabular-nums text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/60"
        >
          +{hidden.length}
          <ChevronDown aria-hidden="true" className="h-3 w-3" />
        </button>
      )}
      {isListOpen && hidden.length > 0 && (
        <HeaderPopover anchorRef={listButtonRef} onClose={closeList} label={moreLabel}>
          <SessionTabList tabs={hidden} onSelect={selectFromList} onClose={closeTab} />
        </HeaderPopover>
      )}

      <NewSessionButton projects={projects} selectedProject={selectedProject} onNewSession={startNewSession} />
    </div>
  );
}
