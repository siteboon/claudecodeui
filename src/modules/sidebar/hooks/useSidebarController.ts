import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';

import { api } from '@/shared/api';
import { subscribeToUserPreferences } from '@/shared/userSettings';
import { usePaletteOps } from '@/modules/command-palette';
import type { ArchivedProjectListItem, ArchivedSessionListItem, ConversationProjectResult, ConversationSearchResults, LLMProvider, Project, ProjectSession, ProjectSortOrder, RecentConversationListItem, SearchProgress, ActiveSidebarRename, PendingSidebarDeletion, ServerEvent, SessionTitleSearchResult, SessionWithProvider, SidebarSearchMode, SidebarSessionSelection, SubscribeToWorkspaceTitleRenames } from '@/shared/types';
import {
  filterProjects,
  getAllSessions,
  sortProjects,
} from '@/modules/sidebar/utils/sidebarProjectFormatting';
import {
  clearLegacyStarredProjectIds,
  readLegacyStarredProjectIds,
  readProjectSortOrder,
} from '@/modules/sidebar/utils/sidebarStoredPreferences';


const EXPANDED_PROJECTS_STORAGE_KEY = 'cloudcli-expanded-projects';
const CONVERSATIONS_PAGE_SIZE = 40;
const CONVERSATIONS_API_LIMIT = 100;
const CONVERSATIONS_REFRESH_DELAY_MS = 150;
const CONVERSATIONS_READ_TIMEOUT_MS = 30_000;
const RENAME_REVISION_TIMEOUT_MS = 2_000;

/** Read browser-local project expansion, tolerating missing or invalid storage. */
function readExpandedProjects(): Set<string> | null {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(EXPANDED_PROJECTS_STORAGE_KEY) ?? 'null');
    return Array.isArray(saved)
      ? new Set(saved.filter((id): id is string => typeof id === 'string'))
      : null;
  } catch {
    return null;
  }
}

type ArchivedSessionsApiPayload = {
  success?: boolean;
  data?: {
    sessions?: ArchivedSessionListItem[];
  };
};

type ArchivedProjectsApiPayload = {
  success?: boolean;
  data?: {
    projects?: ArchivedProjectListItem[];
  };
};

type RecentConversationsApiPayload = {
  success?: boolean;
  data?: {
    conversations?: RecentConversationListItem[];
    total?: number;
    hasMore?: boolean;
    revision?: number;
  };
};

type RecentConversationRename = { title: string; revision?: number };

type RecentConversationFeed = {
  rows: RecentConversationListItem[];
  total: number | null;
  revision?: number;
  titleRevision?: number;
  // Read generation of the prefix, preserved when appending or pruning rows.
  prefixReadSequence?: number;
  localTitles: ReadonlyMap<string, RecentConversationRename>;
};

type PendingUnversionedRename = {
  originalTitle: string | undefined;
  title: string;
  readsStartedAtConfirmation: number;
};

type RecentRenameAcknowledgement = {
  sequence: number;
  highestRevision?: number;
  unversioned: boolean;
};

function feedIncludesRename(feedRevision?: number, renameRevision?: number): boolean {
  return feedRevision !== undefined && renameRevision !== undefined && feedRevision >= renameRevision;
}

/** Read optional metadata after a successful rename without holding the editor open. */
async function readRenameRevision(response: Response, controller: AbortController): Promise<number | undefined> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const timedOut = new Promise<undefined>((resolve) => {
      deadline = setTimeout(() => {
        resolve(undefined);
        controller.abort();
      }, RENAME_REVISION_TIMEOUT_MS);
    });
    const payload = await Promise.race([
      response.json() as Promise<{ data?: { revision?: number } }>,
      timedOut,
    ]);
    const revision = payload?.data?.revision;
    return Number.isSafeInteger(revision) ? revision : undefined;
  } catch {
    // A successful response can omit revision metadata or carry an unreadable body.
    return undefined;
  } finally {
    clearTimeout(deadline);
  }
}

function applyUnversionedRenames(
  feed: RecentConversationFeed,
  renames: ReadonlyMap<string, PendingUnversionedRename>,
): RecentConversationFeed {
  const localTitles = new Map(feed.localTitles);
  for (const row of feed.rows) {
    const rename = renames.get(row.sessionId);
    // A read started after the success headers already observes the write or
    // a later value, even when its title happens to match the original.
    if (rename && row.sessionTitle === rename.originalTitle
      && (feed.prefixReadSequence ?? 0) <= rename.readsStartedAtConfirmation) {
      localTitles.set(row.sessionId, { title: rename.title });
    }
  }
  return { ...feed, localTitles };
}

type UseSidebarControllerArgs = {
  projects: Project[];
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  activeSessions: ReadonlySet<string>;
  /** The busy sessions only running background work; unlike the rest of `activeSessions` they can be deleted. */
  backgroundSessionIds: ReadonlySet<string>;
  isLoading: boolean;
  isMobile: boolean;
  t: TFunction;
  onRefresh: () => Promise<void> | void;
  onProjectSelect: (project: Project) => void;
  onSessionSelect: (session: ProjectSession) => void;
  onSessionDelete?: (sessionId: string) => void;
  onLoadMoreSessions?: (projectId: string) => Promise<void> | void;
  // `projectId` is the DB-assigned identifier; callbacks use that post-migration.
  onProjectDelete?: (projectId: string) => void;
  setCurrentProject: (project: Project) => void;
  setSidebarVisible: (visible: boolean) => void;
  sidebarVisible: boolean;
  keepProjectsExpanded?: boolean;
  subscribeToSessionEvents?: (listener: (event: ServerEvent) => void) => () => void;
  subscribeToWorkspaceTitleRenames?: SubscribeToWorkspaceTitleRenames;
};

/** Used by Sidebar to coordinate project navigation, expansion and session actions. */
export function useSidebarController({
  projects,
  selectedProject,
  selectedSession: _selectedSession,
  activeSessions,
  backgroundSessionIds,
  isLoading,
  isMobile,
  t,
  onRefresh,
  onProjectSelect,
  onSessionSelect,
  onSessionDelete,
  onLoadMoreSessions,
  onProjectDelete,
  setCurrentProject,
  setSidebarVisible,
  sidebarVisible,
  keepProjectsExpanded = false,
  subscribeToSessionEvents,
  subscribeToWorkspaceTitleRenames,
}: UseSidebarControllerArgs) {
  const paletteOps = usePaletteOps();
  // Remember whether a saved set existed before the first persistence effect.
  const restoredExpandedProjects = useRef<Set<string> | null>(null);
  // Project expansion is browser-local; the opt-in preference follows the user.
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(() => {
    restoredExpandedProjects.current = keepProjectsExpanded ? readExpandedProjects() : null;
    return restoredExpandedProjects.current ?? new Set();
  });
  // Detect preference hydration as well as a live toggle without overwriting saved groups.
  const previousKeepProjectsExpanded = useRef(keepProjectsExpanded);
  // Distinguish the initial restored selection from subsequent navigation.
  const selectionExpansion = useRef<{ seenSelection: boolean; projectId?: string }>({ seenSelection: false });
  useEffect(() => {
    const wasEnabled = previousKeepProjectsExpanded.current;
    previousKeepProjectsExpanded.current = keepProjectsExpanded;
    if (!keepProjectsExpanded) {
      if (wasEnabled && expandedProjects.size > 1) {
        const retainedId = selectedProject?.projectId && expandedProjects.has(selectedProject.projectId)
          ? selectedProject.projectId
          : [...expandedProjects][0];
        setExpandedProjects(new Set([retainedId]));
      }
      return;
    }
    if (!wasEnabled) {
      const saved = readExpandedProjects();
      restoredExpandedProjects.current = saved;
      if (saved) {
        setExpandedProjects(saved);
        return;
      }
    }
    try {
      localStorage.setItem(EXPANDED_PROJECTS_STORAGE_KEY, JSON.stringify([...expandedProjects]));
    } catch { /* Keep navigation working when browser storage is unavailable. */ }
  }, [expandedProjects, keepProjectsExpanded, selectedProject?.projectId]);
  // Running groups start expanded and remember manual collapses independently of Projects.
  const [collapsedRunningProjects, setCollapsedRunningProjects] = useState<Set<string>>(new Set());
  // The one rename the sidebar has open, as a single value so a project and a
  // session cannot both be mid-rename. See ActiveSidebarRename.
  const [activeRename, setActiveRename] = useState<ActiveSidebarRename | null>(null);
  const [showNewProject, setShowNewProject] = useState(false);
  const [initialSessionsLoaded, setInitialSessionsLoaded] = useState<Set<string>>(new Set());
  const [currentTime, setCurrentTime] = useState(new Date());
  const [projectSortOrder, setProjectSortOrder] = useState<ProjectSortOrder>('name');
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [searchFilter, setSearchFilter] = useState('');
  const [deletingProjects, setDeletingProjects] = useState<Set<string>>(new Set());
  // The one delete confirmation the sidebar has open. One value because the
  // project and session dialogs are portalled at the same z-index and would
  // otherwise stack. See PendingSidebarDeletion.
  const [pendingDeletion, setPendingDeletion] = useState<PendingSidebarDeletion | null>(null);
  // The one session list currently in bulk-selection mode, with the rows ticked
  // in it. It lives here rather than in the list component because the delete it
  // feeds runs from this hook, and because holding a single selection is what
  // keeps a bulk delete from spanning two projects. See SidebarSessionSelection.
  const [sessionSelection, setSessionSelection] = useState<SidebarSessionSelection | null>(null);
  // The ids a bulk delete has sent and not yet heard back about. A ref, not
  // state: nothing renders from it, it only stops a second confirmation of the
  // same rows (still on screen until the first settles) from sending them again.
  const sessionIdsBeingDeletedRef = useRef<Set<string>>(new Set());
  const [showVersionModal, setShowVersionModal] = useState(false);
  const [searchMode, setSearchMode] = useState<SidebarSearchMode>('projects');
  const [conversationResults, setConversationResults] = useState<ConversationSearchResults | null>(null);
  const [isSearching, setIsSearching] = useState(false);
  const [searchProgress, setSearchProgress] = useState<SearchProgress | null>(null);
  const [archivedProjects, setArchivedProjects] = useState<ArchivedProjectListItem[]>([]);
  const [archivedSessions, setArchivedSessions] = useState<ArchivedSessionListItem[]>([]);
  const [isArchivedSessionsLoading, setIsArchivedSessionsLoading] = useState(false);
  // Retain the server's titles separately from local confirmations. A removal
  // may invalidate offsets without invalidating the revision of those titles.
  const [recentConversationFeed, setRecentConversationFeed] = useState<RecentConversationFeed>(
    () => ({ rows: [], total: null, localTitles: new Map() }),
  );
  const { rows: recentConversations, total: recentConversationsTotal, revision: recentConversationsRevision } = recentConversationFeed;
  const [recentConversationsHasMore, setRecentConversationsHasMore] = useState(false);
  const [isRecentConversationsLoading, setIsRecentConversationsLoading] = useState(false);
  const [isLoadingMoreRecentConversations, setIsLoadingMoreRecentConversations] = useState(false);
  const [recentConversationsError, setRecentConversationsError] = useState(false);
  // Whether the recent conversations have been asked for and answered at least
  // once, with a list or with an error. Until then the empty list above says
  // nothing about which projects were used last.
  const [hasRecentConversationsSettled, setHasRecentConversationsSettled] = useState(false);
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState('');
  const [optimisticStarByProjectId, setOptimisticStarByProjectId] = useState<Map<string, boolean>>(new Map());
  const [loadingMoreProjects, setLoadingMoreProjects] = useState<Set<string>>(new Set());
  // The projects whose next session page is being fetched; `loadingMoreProjects`
  // only mirrors it for the button. A ref, because the click handler has to know
  // at once whether a load is running, and a flag set inside a state updater is
  // not set yet when read back: React may hold the updater until the next render.
  const projectIdsLoadingMoreSessionsRef = useRef<Set<string>>(new Set());
  const searchSeqRef = useRef(0);
  // Coordinate background refreshes with the page the user is already loading.
  const recentConversationsRequestRef = useRef<AbortController | null>(null);
  // Mutation acknowledgements must also reconcile reads that already finished.
  const recentReadSequenceRef = useRef(0);
  // Repeated clicks for one failed read share its recovery until completion.
  const recentRetryRef = useRef<Promise<void> | null>(null);
  // Deferred deletion refreshes belong to this mounted controller only.
  const recentConversationsMountedRef = useRef(true);
  // Confirmed mutations waiting on one read share its next reconciliation.
  const recentReconciliationRef = useRef<Promise<void> | null>(null);
  // Mutations during reconciliation share one further read.
  const recentReconciliationPendingRef = useRef(false);
  // Wake queued refreshes on replacement as well as completion of a read.
  const recentRequestWaitersRef = useRef(new Set<() => void>());
  // Only mutations confirmed during the current read override its snapshot.
  const recentReadMutationsRef = useRef<{ removed: Set<string> } | null>(null);
  // Request order breaks ties when an acknowledgement lacks a server revision.
  const renameRequestSequenceRef = useRef(0);
  // Keep the revision high-water mark per session separate from the ordered feed.
  const latestRenameAcknowledgementRef = useRef(new Map<string, RecentRenameAcknowledgement>());
  // Apply confirmed titles without revisions after the current read settles.
  const pendingUnversionedRenamesRef = useRef(new Map<string, PendingUnversionedRename>());
  // Preserve the loaded depth when the server reorders the list.
  const recentConversationsDepthRef = useRef(CONVERSATIONS_PAGE_SIZE);
  const eventSourceRef = useRef<EventSource | null>(null);
  const starToggleSequenceByProjectRef = useRef<Map<string, number>>(new Map());
  const migrationStartedRef = useRef(false);
  const onRefreshRef = useRef(onRefresh);

  const isSidebarCollapsed = !isMobile && !sidebarVisible;
  const activeSessionIds = activeSessions;
  const runningSessionsCount = activeSessionIds.size;

  useEffect(() => {
    const timer = setInterval(() => {
      setCurrentTime(new Date());
    }, 60000);

    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    setInitialSessionsLoaded(new Set());
  }, [projects]);

  useEffect(() => {
    // Auto-expand only when the selected project identity changes.
    // Depending on the full `selectedProject` object (or `selectedSession`) causes
    // websocket-driven list refreshes to re-open projects users manually collapsed.
    const selectedProjectId = selectedProject?.projectId;
    if (selectionExpansion.current.projectId === selectedProjectId) return;
    const isInitialSelection = !selectionExpansion.current.seenSelection;
    selectionExpansion.current.projectId = selectedProjectId;
    if (!selectedProjectId) return;
    selectionExpansion.current.seenSelection = true;
    // A saved set is authoritative on reload, including an intentionally empty set.
    if (isInitialSelection && keepProjectsExpanded && restoredExpandedProjects.current !== null) return;

    setExpandedProjects((prev) => {
      if (prev.has(selectedProjectId)) {
        return prev;
      }
      const next = new Set(prev);
      next.add(selectedProjectId);
      return next;
    });
  }, [selectedProject?.projectId, keepProjectsExpanded]);

  useEffect(() => {
    if (projects.length > 0 && !isLoading) {
      const loadedProjects = new Set<string>();
      projects.forEach((project) => {
        if (project.sessions && project.sessions.length >= 0) {
          loadedProjects.add(project.projectId);
        }
      });
      setInitialSessionsLoaded(loadedProjects);
    }
  }, [projects, isLoading]);

  // The sort order used to be polled once a second (plus a `storage` listener
  // for other tabs) because nothing announced a change. The preference store
  // notifies on every write and on every hydrate, so both are unnecessary.
  useEffect(() => {
    const loadSortOrder = () => {
      setProjectSortOrder(readProjectSortOrder());
    };

    loadSortOrder();
    return subscribeToUserPreferences(loadSortOrder);
  }, []);

  useEffect(() => {
    onRefreshRef.current = onRefresh;
  }, [onRefresh]);

  const fetchArchivedSessions = useCallback(async () => {
    setIsArchivedSessionsLoading(true);

    try {
      const [archivedProjectsResponse, archivedSessionsResponse] = await Promise.all([
        api.archivedProjects(),
        api.getArchivedSessions(),
      ]);

      if (!archivedProjectsResponse.ok) {
        throw new Error(`Failed to load archived projects: ${archivedProjectsResponse.status}`);
      }

      if (!archivedSessionsResponse.ok) {
        throw new Error(`Failed to load archived sessions: ${archivedSessionsResponse.status}`);
      }

      const archivedProjectsPayload = (await archivedProjectsResponse.json()) as ArchivedProjectsApiPayload;
      const archivedSessionsPayload = (await archivedSessionsResponse.json()) as ArchivedSessionsApiPayload;
      const nextProjects = Array.isArray(archivedProjectsPayload.data?.projects) ? archivedProjectsPayload.data.projects : [];
      const archivedProjectIds = new Set(nextProjects.map((project) => project.projectId));
      const nextStandaloneSessions = Array.isArray(archivedSessionsPayload.data?.sessions)
        ? archivedSessionsPayload.data.sessions.filter((session) => !session.projectId || !archivedProjectIds.has(session.projectId))
        : [];

      setArchivedProjects(nextProjects);
      setArchivedSessions(nextStandaloneSessions);
    } catch (error) {
      console.error('[Sidebar] Failed to load archived sessions:', error);
    } finally {
      setIsArchivedSessionsLoading(false);
    }
  }, []);

  const notifyRecentRequestChanged = useCallback(() => {
    const waiters = [...recentRequestWaitersRef.current];
    recentRequestWaitersRef.current.clear();
    waiters.forEach((resolve) => resolve());
  }, []);

  const waitForRecentRequestChange = useCallback(() => new Promise<void>((resolve) => {
    recentRequestWaitersRef.current.add(resolve);
  }), []);

  const fetchRecentConversationsPage = useCallback(function fetchPage(
    offset: number,
    mode: 'reload' | 'append' | 'refresh',
    loadedPrefix?: { sessionIds: ReadonlySet<string>; total: number | null; revision?: number },
    visibilitySignal?: AbortSignal,
  ): Promise<void> {
    const controller = new AbortController();
    const { signal } = controller;
    const cancel = () => controller.abort();
    visibilitySignal?.addEventListener('abort', cancel, { once: true });

    // Bound ownership even if the transport or a response body never settles.
    const timeoutError = new DOMException('Recent conversation read timed out', 'TimeoutError');
    let chunkDeadline: ReturnType<typeof setTimeout> | undefined;
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    recentConversationsRequestRef.current?.abort();
    recentConversationsRequestRef.current = controller;
    notifyRecentRequestChanged();

    const append = mode === 'append';
    if (mode === 'reload') {
      // Retry must use page one even if this read fails before it can commit.
      recentConversationsDepthRef.current = CONVERSATIONS_PAGE_SIZE;
    }
    const limit = mode === 'refresh' ? recentConversationsDepthRef.current : CONVERSATIONS_PAGE_SIZE;
    // Bound the entire operation even if short pages keep making progress.
    const maxChunks = Math.ceil(limit / CONVERSATIONS_API_LIMIT);
    const scanBudget = maxChunks * CONVERSATIONS_READ_TIMEOUT_MS;
    const startedAt = Date.now();
    const timeOutRead = () => controller.abort(timeoutError);
    let deadline = setTimeout(timeOutRead, scanBudget * 2);
    if (append) {
      // Retain the accepted target even if the page fails, so Retry reaches
      // older rows instead of silently re-reading only the current prefix.
      recentConversationsDepthRef.current = Math.max(recentConversationsDepthRef.current, offset + limit);
    }
    setIsLoadingMoreRecentConversations(append);
    setIsRecentConversationsLoading(!append);
    if (mode !== 'refresh') {
      setRecentConversationsError(false);
    }

    const readSequence = ++recentReadSequenceRef.current;
    const mutations = { removed: new Set<string>() };
    recentReadMutationsRef.current = mutations;
    const read = Promise.resolve().then(async () => {
      const conversations = new Map<string, RecentConversationListItem>();
      let total = 0;
      let hasMore = false;
      let revision: number | undefined;

      // Every versioned chunk must describe the same feed revision. Retry
      // from page one without changing the displayed rows or cursor.
      let attemptLimit = 2;
      let previousLegacyPrefix: string | undefined;
      for (let attempt = 0; attempt < attemptLimit; attempt += 1) {
        conversations.clear();
        let inconsistent = false;
        let pageCount = 0;
        let previousTotal: number | undefined;
        revision = undefined;
        for (let fetched = 0; fetched < limit;) {
          if (signal.aborted) return;
          chunkDeadline = setTimeout(() => controller.abort(timeoutError), CONVERSATIONS_READ_TIMEOUT_MS);
          const response = await api.recentConversations({
            limit: Math.min(CONVERSATIONS_API_LIMIT, limit - fetched),
            offset: offset + fetched,
          }, { signal });
          if (signal.aborted) return;
          if (!response.ok) {
            throw new Error(`Failed to load recent conversations: ${response.status}`);
          }
          const payload = (await response.json()) as RecentConversationsApiPayload;
          clearTimeout(chunkDeadline);
          if (signal.aborted) return;

          const pageRevision = Number.isSafeInteger(payload.data?.revision) ? payload.data?.revision : undefined;
          pageCount += 1;
          if (pageCount > 1 && pageRevision !== revision) {
            inconsistent = true;
            break;
          }
          revision = pageRevision;

          const page = Array.isArray(payload.data?.conversations) ? payload.data.conversations : [];
          for (const conversation of page) {
            if (conversations.has(conversation.sessionId)) {
              inconsistent = true;
            }
            conversations.set(conversation.sessionId, conversation);
          }
          total = Number(payload.data?.total ?? conversations.size);
          if (previousTotal !== undefined && previousTotal !== total) {
            inconsistent = true;
          }
          previousTotal = total;
          hasMore = Boolean(payload.data?.hasMore);
          fetched += page.length;
          if (mode !== 'refresh' || !hasMore || page.length === 0 || inconsistent) {
            break;
          }
          if (fetched < limit && revision === undefined && attemptLimit === 2) {
            // The updater can serve a new client before the old server restarts.
            // Include the third scan in the bound, measured from the first chunk.
            attemptLimit = 3;
            clearTimeout(deadline);
            deadline = setTimeout(timeOutRead, Math.max(0, scanBudget * attemptLimit - (Date.now() - startedAt)));
          }
        }
        if (inconsistent) {
          previousLegacyPrefix = undefined;
        } else {
          if (revision !== undefined || pageCount === 1) break;
          const legacyPrefix = JSON.stringify([total, hasMore, Array.from(conversations.values(), (row) => [
            row.sessionId, row.sessionTitle, row.lastActivity, row.projectId, row.projectDisplayName, row.provider,
          ])]);
          if (legacyPrefix === previousLegacyPrefix) break;
          previousLegacyPrefix = legacyPrefix;
        }
        if (attempt === attemptLimit - 1) {
          throw new Error('Recent conversation order changed during pagination; retry the read');
        }
      }

      if (append && mutations.removed.size > 0) {
        // Deletion may have shifted the server offset before it was read.
        // Keep the pruned prefix until reconciliation succeeds, carrying the
        // accepted expanded depth even when this append cannot be committed.
        recentConversationsDepthRef.current = Math.max(recentConversationsDepthRef.current, offset + limit);
        return;
      }

      const receivedRows = [...conversations.values()];
      if (loadedPrefix && (
        revision === undefined
        || loadedPrefix.revision !== revision
        || loadedPrefix.total !== total
        || receivedRows.some((row) => loadedPrefix.sessionIds.has(row.sessionId))
      )) {
        // A shifted feed invalidates the offset. Reconcile the whole accepted
        // prefix, including the requested page, before advancing.
        void fetchPage(0, 'refresh');
        return;
      }
      const rows = receivedRows.filter((row) => !mutations.removed.has(row.sessionId));
      recentConversationsDepthRef.current = Math.max(
        CONVERSATIONS_PAGE_SIZE,
        mode === 'refresh' ? limit : offset + receivedRows.length,
      );
      // A read overlapping deletion can describe either side of it.
      // The next post-deletion read establishes the total for these rows.
      const reconciledTotal = mutations.removed.size === 0 ? total : null;
      setRecentConversationFeed((previous) => {
        const existingIds = new Set(previous.rows.map((conversation) => conversation.sessionId));
        const nextRows = append
          ? [...previous.rows, ...rows.filter((conversation) => !existingIds.has(conversation.sessionId))]
          : rows;
        const localTitles = new Map<string, RecentConversationRename>();
        for (const row of nextRows) {
          const rename = previous.localTitles.get(row.sessionId);
          // Appends keep the existing prefix. A replacement read supersedes
          // unversioned patches and any versioned patch it can account for.
          if (rename && ((append && existingIds.has(row.sessionId))
            || (rename.revision !== undefined && !feedIncludesRename(revision, rename.revision)))) {
            localTitles.set(row.sessionId, rename);
          }
        }
        return {
          rows: nextRows,
          localTitles,
          total: reconciledTotal,
          revision: mutations.removed.size === 0 ? revision : undefined,
          titleRevision: revision,
          prefixReadSequence: append ? previous.prefixReadSequence : readSequence,
        };
      });
      setRecentConversationsHasMore(hasMore);
      if (mode !== 'refresh' || rows.length > 0 || !hasMore) {
        setRecentConversationsError(false);
      }
    });

    return Promise.race([read, aborted]).catch((error) => {
      if (controller !== recentConversationsRequestRef.current || (signal.aborted && signal.reason !== timeoutError)) {
        return;
      }
      console.error('[Sidebar] Failed to load recent conversations:', signal.aborted ? timeoutError : error);
      setRecentConversationsError(true);
    }).finally(() => {
      clearTimeout(chunkDeadline);
      clearTimeout(deadline);
      visibilitySignal?.removeEventListener('abort', cancel);
      if (controller === recentConversationsRequestRef.current) {
        recentConversationsRequestRef.current = null;
        recentReadMutationsRef.current = null;
        notifyRecentRequestChanged();
        setIsRecentConversationsLoading(false);
        setIsLoadingMoreRecentConversations(false);
        // Hiding the list cancels its read, which is no answer. A timeout ends in
        // the error state, so it counts as one.
        if (!signal.aborted || signal.reason === timeoutError) {
          setHasRecentConversationsSettled(true);
        }
      }
    });
  }, [notifyRecentRequestChanged]);

  useEffect(() => {
    recentConversationsMountedRef.current = true;
    return () => {
      recentConversationsMountedRef.current = false;
      recentConversationsRequestRef.current?.abort();
      recentConversationsRequestRef.current = null;
      recentReadMutationsRef.current = null;
      pendingUnversionedRenamesRef.current.clear();
      notifyRecentRequestChanged();
    };
  }, [notifyRecentRequestChanged]);

  const refreshRecentConversationsAfterRequest = useCallback(async (visibilitySignal?: AbortSignal) => {
    // A deletion must not discard an accepted load-more. Follow replacement
    // requests too, and allow visibility-owned callers to cancel their wait.
    while (recentConversationsMountedRef.current && !visibilitySignal?.aborted && recentConversationsRequestRef.current) {
      await waitForRecentRequestChange();
    }
    if (!recentConversationsMountedRef.current || visibilitySignal?.aborted) {
      return;
    }
    await fetchRecentConversationsPage(0, 'refresh', undefined, visibilitySignal);
  }, [fetchRecentConversationsPage, waitForRecentRequestChange]);

  const reconcileRecentConversationMutations = useCallback(function reconcileMutations() {
    recentReconciliationPendingRef.current = true;
    if (recentReconciliationRef.current) return;
    const reconciliation = Promise.resolve().then(async () => {
      while (recentConversationsMountedRef.current && recentReconciliationPendingRef.current) {
        while (recentConversationsMountedRef.current && recentConversationsRequestRef.current) {
          await waitForRecentRequestChange();
        }
        if (!recentConversationsMountedRef.current) return;
        // Everything confirmed before this read shares it. A confirmation
        // during the read sets the flag again for exactly one follow-up.
        recentReconciliationPendingRef.current = false;
        const confirmedRenames = pendingUnversionedRenamesRef.current;
        if (confirmedRenames.size > 0) {
          pendingUnversionedRenamesRef.current = new Map();
          setRecentConversationFeed((previous) => applyUnversionedRenames(previous, confirmedRenames));
        }
        await fetchRecentConversationsPage(0, 'refresh');
      }
    }).finally(() => {
      if (recentReconciliationRef.current === reconciliation) {
        recentReconciliationRef.current = null;
        if (recentConversationsMountedRef.current && recentReconciliationPendingRef.current) {
          reconcileMutations();
        }
      }
    });
    recentReconciliationRef.current = reconciliation;
  }, [fetchRecentConversationsPage, waitForRecentRequestChange]);

  const removeRecentConversationRows = useCallback((deletedIds: ReadonlySet<string>, readOverlappedDeletion: boolean) => {
    // An unmatched ID may have belonged to an older page. The endpoint can
    // distinguish that case from an ID that was already outside the feed.
    const needsReconciliation = readOverlappedDeletion || (
      recentConversationsHasMore
      && recentConversations.filter((row) => deletedIds.has(row.sessionId)).length < deletedIds.size
    );
    deletedIds.forEach((sessionId) => recentReadMutationsRef.current?.removed.add(sessionId));
    deletedIds.forEach((sessionId) => onSessionDelete?.(sessionId));
    setRecentConversationFeed((previous) => {
      const rows = previous.rows.filter((row) => !deletedIds.has(row.sessionId));
      const total = needsReconciliation || previous.total === null
        ? null
        : Math.max(0, previous.total - (previous.rows.length - rows.length));
      // Optimistically pruned rows may no longer match the server revision.
      const localTitles = new Map(previous.localTitles);
      deletedIds.forEach((id) => localTitles.delete(id));
      return {
        rows,
        total,
        localTitles,
        titleRevision: previous.titleRevision,
        prefixReadSequence: previous.prefixReadSequence,
      };
    });
    if (needsReconciliation) {
      reconcileRecentConversationMutations();
    }
  }, [onSessionDelete, recentConversations, recentConversationsHasMore, reconcileRecentConversationMutations]);

  const retryRecentConversations = useCallback(() => {
    if (recentRetryRef.current) return;
    const retry = refreshRecentConversationsAfterRequest().finally(() => {
      if (recentRetryRef.current === retry) recentRetryRef.current = null;
    });
    recentRetryRef.current = retry;
  }, [refreshRecentConversationsAfterRequest]);

  const reloadRecentConversations = useCallback(() => {
    void fetchRecentConversationsPage(0, 'reload');
  }, [fetchRecentConversationsPage]);

  const loadMoreRecentConversations = useCallback(() => {
    if (recentConversationsRequestRef.current || !recentConversationsHasMore) {
      return;
    }
    if (recentConversationsError) {
      retryRecentConversations();
      return;
    }
    void fetchRecentConversationsPage(recentConversations.length, 'append', {
      sessionIds: new Set(recentConversations.map((row) => row.sessionId)),
      total: recentConversationsTotal,
      revision: recentConversationsRevision,
    });
  }, [fetchRecentConversationsPage, recentConversations, recentConversationsRevision, recentConversationsTotal, recentConversationsHasMore, recentConversationsError, retryRecentConversations]);

  useEffect(() => {
    if (migrationStartedRef.current) {
      return;
    }

    const legacyStarredProjectIds = readLegacyStarredProjectIds();
    if (legacyStarredProjectIds.length === 0) {
      return;
    }

    migrationStartedRef.current = true;

    const migrateLegacyStars = async () => {
      try {
        await api.migrateLegacyProjectStars(legacyStarredProjectIds);
        await onRefreshRef.current();
      } catch (error) {
        console.error('[Sidebar] Failed to migrate legacy starred projects:', error);
      } finally {
        clearLegacyStarredProjectIds();
      }
    };

    void migrateLegacyStars();
  }, [onRefresh]);

  useEffect(() => {
    void fetchArchivedSessions();
  }, [fetchArchivedSessions]);

  const isConversationsTab = searchMode === 'conversations';
  const isRecentConversationsVisible = isConversationsTab && searchFilter.trim().length < 2 && !isSidebarCollapsed;
  // Keep the loaded depth when returning from a search or reopening the sidebar.
  // A new visit to the Conversations tab starts with the first page.
  const hasShownRecentConversationsRef = useRef(false);
  useEffect(() => {
    if (!isConversationsTab) {
      hasShownRecentConversationsRef.current = false;
    }
    if (!isRecentConversationsVisible) return;

    const visibility = new AbortController();
    if (hasShownRecentConversationsRef.current) {
      void refreshRecentConversationsAfterRequest(visibility.signal);
    } else {
      hasShownRecentConversationsRef.current = true;
      void fetchRecentConversationsPage(0, 'reload', undefined, visibility.signal);
    }
    return () => {
      visibility.abort();
      notifyRecentRequestChanged();
    };
  }, [fetchRecentConversationsPage, isConversationsTab, isRecentConversationsVisible, refreshRecentConversationsAfterRequest, notifyRecentRequestChanged]);

  useEffect(() => {
    if (!isRecentConversationsVisible || !subscribeToSessionEvents) {
      return;
    }

    const visibility = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let refreshing = false;
    let invalidated = false;

    function scheduleRefresh() {
      if (!invalidated || refreshing || timer !== undefined) {
        return;
      }
      timer = setTimeout(() => {
        timer = undefined;
        void refresh();
      }, CONVERSATIONS_REFRESH_DELAY_MS);
    }

    async function refresh() {
      refreshing = true;
      // Keep a load-more request in flight from being replaced by a refresh
      // of the shorter list. One more refresh covers events received mid-read.
      while (!visibility.signal.aborted && recentConversationsRequestRef.current) {
        await waitForRecentRequestChange();
      }
      if (!visibility.signal.aborted) {
        invalidated = false;
        void fetchRecentConversationsPage(0, 'refresh', undefined, visibility.signal);
        // A manual reload can replace our own refresh too. Follow current
        // ownership rather than pinning the event pump to an obsolete read.
        while (!visibility.signal.aborted && recentConversationsRequestRef.current) {
          await waitForRecentRequestChange();
        }
        refreshing = false;
        if (!visibility.signal.aborted) {
          scheduleRefresh();
        }
      }
    }

    const unsubscribe = subscribeToSessionEvents((event) => {
      if (event.kind === 'session_upserted' || event.kind === 'websocket_reconnected') {
        invalidated = true;
        scheduleRefresh();
      }
    });

    return () => {
      visibility.abort();
      clearTimeout(timer);
      unsubscribe();
      notifyRecentRequestChanged();
    };
  }, [fetchRecentConversationsPage, isRecentConversationsVisible, notifyRecentRequestChanged, subscribeToSessionEvents, waitForRecentRequestChange]);

  // Only confirmed writes overlay feed titles. Project summaries can arrive
  // independently and do not establish the freshness of a conversation title.
  const recentConversationsWithCurrentTitles = useMemo(() => {
    const localTitles = recentConversationFeed.localTitles;
    if (localTitles.size === 0) return recentConversations;
    return recentConversations.map((row) => {
      const rename = localTitles.get(row.sessionId);
      return rename && rename.title !== row.sessionTitle ? { ...row, sessionTitle: rename.title } : row;
    });
  }, [recentConversationFeed.localTitles, recentConversations]);

  useEffect(() => {
    if (searchMode !== 'archived') {
      return;
    }

    // Refresh archive contents when the archived tab opens so restore actions
    // and background synchronizer updates are reflected without a full reload.
    void fetchArchivedSessions();
  }, [fetchArchivedSessions, searchMode]);

  useEffect(() => {
    setOptimisticStarByProjectId((previous) => {
      if (previous.size === 0) {
        return previous;
      }

      const next = new Map(previous);
      let changed = false;

      for (const [projectId, optimisticValue] of previous.entries()) {
        const project = projects.find((candidate) => candidate.projectId === projectId);
        if (!project) {
          next.delete(projectId);
          changed = true;
          continue;
        }

        if (Boolean(project.isStarred) === optimisticValue) {
          next.delete(projectId);
          changed = true;
        }
      }

      return changed ? next : previous;
    });
  }, [projects]);

  // Debounce search text updates so both project filtering and conversation
  // SSE requests avoid running on every keypress.
  useEffect(() => {
    const timeout = setTimeout(() => {
      setDebouncedSearchQuery(searchFilter.trim());
    }, 300);

    return () => {
      clearTimeout(timeout);
    };
  }, [searchFilter]);

  // Debounced conversation search with SSE streaming
  useEffect(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }

    const query = debouncedSearchQuery;
    if (searchMode !== 'conversations' || query.length < 2) {
      searchSeqRef.current += 1;
      setConversationResults(null);
      setSearchProgress(null);
      setIsSearching(false);
      return;
    }

    setIsSearching(true);
    setConversationResults(null);
    setSearchProgress(null);
    const seq = ++searchSeqRef.current;

    if (seq !== searchSeqRef.current) {
      return;
    }

    const url = api.searchConversationsUrl(query);
    const es = new EventSource(url);
    eventSourceRef.current = es;

    const accumulated: ConversationProjectResult[] = [];
    let titleResults: SessionTitleSearchResult[] = [];
    let totalMatches = 0;

    es.addEventListener('title-results', (evt) => {
      if (seq !== searchSeqRef.current) { es.close(); return; }
      try {
        const data = JSON.parse(evt.data) as { titleResults: SessionTitleSearchResult[] };
        titleResults = Array.isArray(data.titleResults) ? data.titleResults : [];
        setConversationResults({
          results: [...accumulated],
          titleResults: [...titleResults],
          totalMatches,
          query,
        });
      } catch {
        // Ignore malformed SSE data
      }
    });

    es.addEventListener('result', (evt) => {
      if (seq !== searchSeqRef.current) { es.close(); return; }
      try {
        const data = JSON.parse(evt.data) as {
          projectResult: ConversationProjectResult;
          totalMatches: number;
          scannedProjects: number;
          totalProjects: number;
        };
        accumulated.push(data.projectResult);
        totalMatches = data.totalMatches;
        setConversationResults({
          results: [...accumulated],
          titleResults: [...titleResults],
          totalMatches,
          query,
        });
        setSearchProgress({ scannedProjects: data.scannedProjects, totalProjects: data.totalProjects });
      } catch {
        // Ignore malformed SSE data
      }
    });

    es.addEventListener('progress', (evt) => {
      if (seq !== searchSeqRef.current) { es.close(); return; }
      try {
        const data = JSON.parse(evt.data) as { totalMatches: number; scannedProjects: number; totalProjects: number };
        totalMatches = data.totalMatches;
        setSearchProgress({ scannedProjects: data.scannedProjects, totalProjects: data.totalProjects });
      } catch {
        // Ignore malformed SSE data
      }
    });

    es.addEventListener('done', () => {
      if (seq !== searchSeqRef.current) { es.close(); return; }
      es.close();
      eventSourceRef.current = null;
      setIsSearching(false);
      setSearchProgress(null);
      setConversationResults({
        results: [...accumulated],
        titleResults: [...titleResults],
        totalMatches,
        query,
      });
    });

    es.addEventListener('error', () => {
      if (seq !== searchSeqRef.current) { es.close(); return; }
      es.close();
      eventSourceRef.current = null;
      setIsSearching(false);
      setSearchProgress(null);
      setConversationResults({
        results: [...accumulated],
        titleResults: [...titleResults],
        totalMatches,
        query,
      });
    });

    return () => {
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
    };
  }, [debouncedSearchQuery, searchMode]);

  // All sidebar state keys (expanded, starred, loading, etc.) use the DB
  // `projectId` as their identifier after the migration.
  const toggleProject = useCallback(
    (projectId: string) => {
      // Collapsing or expanding takes the ticked rows off screen, so the
      // selection they belong to is dropped with them.
      setSessionSelection(null);

      if (searchMode === 'running') {
        setCollapsedRunningProjects((prev) => {
          const next = new Set(prev);
          if (!next.delete(projectId)) {
            next.add(projectId);
          }
          return next;
        });
        return;
      }

      setExpandedProjects((prev) => {
        const next = keepProjectsExpanded ? new Set(prev) : new Set<string>();
        if (prev.has(projectId)) {
          next.delete(projectId);
        } else {
          next.add(projectId);
        }
        return next;
      });
    },
    [searchMode, keepProjectsExpanded],
  );

  const isProjectExpanded = useCallback(
    (projectId: string) =>
      searchMode === 'running'
        ? !collapsedRunningProjects.has(projectId)
        : expandedProjects.has(projectId),
    [collapsedRunningProjects, expandedProjects, searchMode],
  );

  const handleSessionClick = useCallback(
    (session: SessionWithProvider, projectId: string) => {
      // Tag the session with its owning projectId so downstream handlers
      // can correlate it with the selectedProject in the app state.
      onSessionSelect({ ...session, __projectId: projectId });
    },
    [onSessionSelect],
  );

  const resolveProjectStarState = useCallback(
    (projectId: string): boolean => {
      if (optimisticStarByProjectId.has(projectId)) {
        return Boolean(optimisticStarByProjectId.get(projectId));
      }

      return projects.some((project) => project.projectId === projectId && Boolean(project.isStarred));
    },
    [optimisticStarByProjectId, projects],
  );

  const toggleStarProject = useCallback((projectId: string) => {
    const previousStarState = resolveProjectStarState(projectId);
    const optimisticStarState = !previousStarState;
    const latestSequence = (starToggleSequenceByProjectRef.current.get(projectId) ?? 0) + 1;
    starToggleSequenceByProjectRef.current.set(projectId, latestSequence);

    setOptimisticStarByProjectId((previous) => {
      const next = new Map(previous);
      next.set(projectId, optimisticStarState);
      return next;
    });

    const updateStar = async () => {
      try {
        const response = await api.toggleProjectStar(projectId);
        if (!response.ok) {
          const payload = (await response.json()) as { error?: string | { message?: string } };
          const errorPayload = payload.error;
          const message =
            typeof errorPayload === 'string'
              ? errorPayload
              : errorPayload && typeof errorPayload === 'object' && errorPayload.message
                ? errorPayload.message
                : t('messages.updateProjectError');
          throw new Error(message);
        }

        const payload = (await response.json()) as { isStarred?: boolean };
        const isLatestSequence = starToggleSequenceByProjectRef.current.get(projectId) === latestSequence;
        if (!isLatestSequence) {
          return;
        }

        setOptimisticStarByProjectId((previous) => {
          const next = new Map(previous);
          next.set(projectId, Boolean(payload.isStarred));
          return next;
        });
      } catch (error) {
        const isLatestSequence = starToggleSequenceByProjectRef.current.get(projectId) === latestSequence;
        if (!isLatestSequence) {
          return;
        }

        setOptimisticStarByProjectId((previous) => {
          const next = new Map(previous);
          next.set(projectId, previousStarState);
          return next;
        });
        console.error('[Sidebar] Failed to toggle project star:', error);
        alert(t('messages.updateProjectError'));
      }
    };

    void updateStar();
  }, [resolveProjectStarState, t]);

  const isProjectStarred = useCallback(
    (projectId: string) => resolveProjectStarState(projectId),
    [resolveProjectStarState],
  );

  const getProjectSessions = useCallback((project: Project) => getAllSessions(project), []);

  const loadMoreSessionsForProject = useCallback(async (projectId: string) => {
    if (!onLoadMoreSessions) {
      return;
    }

    // A second click before the button re-renders as disabled would fetch the
    // same page again.
    if (projectIdsLoadingMoreSessionsRef.current.has(projectId)) {
      return;
    }

    projectIdsLoadingMoreSessionsRef.current.add(projectId);
    setLoadingMoreProjects((previous) => {
      const next = new Set(previous);
      next.add(projectId);
      return next;
    });

    try {
      await onLoadMoreSessions(projectId);
    } catch (error) {
      console.error('[Sidebar] Failed to load more sessions:', error);
      alert(t('messages.refreshError'));
    } finally {
      projectIdsLoadingMoreSessionsRef.current.delete(projectId);
      setLoadingMoreProjects((previous) => {
        const next = new Set(previous);
        next.delete(projectId);
        return next;
      });
    }
  }, [onLoadMoreSessions, t]);

  const projectsWithResolvedStarState = useMemo(() => {
    if (optimisticStarByProjectId.size === 0) {
      return projects;
    }

    return projects.map((project) => {
      const optimisticStarState = optimisticStarByProjectId.get(project.projectId);
      if (optimisticStarState === undefined) {
        return project;
      }

      const currentStarState = Boolean(project.isStarred);
      if (currentStarState === optimisticStarState) {
        return project;
      }

      return {
        ...project,
        isStarred: optimisticStarState,
      };
    });
  }, [optimisticStarByProjectId, projects]);

  const sortedProjects = useMemo(
    () => sortProjects(projectsWithResolvedStarState, projectSortOrder),
    [projectSortOrder, projectsWithResolvedStarState],
  );

  const runningProjects = useMemo(() => {
    if (activeSessionIds.size === 0) {
      return [];
    }

    return sortedProjects.reduce<Project[]>((acc, project) => {
      const sessions = (project.sessions ?? []).filter((session) => activeSessionIds.has(String(session.id)));
      const runningCount = sessions.length;

      if (runningCount === 0) {
        return acc;
      }

      acc.push({
        ...project,
        sessions,
        sessionMeta: {
          ...project.sessionMeta,
          total: runningCount,
          hasMore: false,
        },
      });
      return acc;
    }, []);
  }, [activeSessionIds, sortedProjects]);

  const filteredProjects = useMemo(
    () => filterProjects(searchMode === 'running' ? runningProjects : sortedProjects, debouncedSearchQuery),
    [debouncedSearchQuery, runningProjects, searchMode, sortedProjects],
  );

  const filteredArchivedSessions = useMemo(() => {
    const normalizedSearch = debouncedSearchQuery.trim().toLowerCase();
    if (!normalizedSearch) {
      return archivedSessions;
    }

    return archivedSessions.filter((session) => {
      const searchableFields = [
        session.sessionTitle,
        session.projectDisplayName,
        session.projectPath ?? '',
        session.provider,
      ];

      return searchableFields.some((value) => value.toLowerCase().includes(normalizedSearch));
    });
  }, [archivedSessions, debouncedSearchQuery]);

  const filteredArchivedProjects = useMemo(() => {
    const normalizedSearch = debouncedSearchQuery.trim().toLowerCase();
    if (!normalizedSearch) {
      return archivedProjects;
    }

    return archivedProjects.filter((project) => {
      const projectMatches = [
        project.displayName,
        project.fullPath || '',
      ].some((value) => value.toLowerCase().includes(normalizedSearch));

      if (projectMatches) {
        return true;
      }

      return getAllSessions(project).some((session) => {
        const sessionSummary =
          typeof session.summary === 'string' && session.summary.trim().length > 0
            ? session.summary
            : typeof session.name === 'string'
              ? session.name
              : '';

        return [
          sessionSummary,
          session.__provider,
        ].some((value) => value.toLowerCase().includes(normalizedSearch));
      });
    });
  }, [archivedProjects, debouncedSearchQuery]);

  // Keyed by projectId so the rename survives display-name mutations that arrive
  // while the input is open.
  const startEditingProject = useCallback((project: Project) => {
    setActiveRename({ target: 'project', id: project.projectId, draft: project.displayName });
  }, []);

  const startEditingSession = useCallback(
    (projectId: string, sessionId: string, initialName: string) => {
      setActiveRename({ target: 'session', id: sessionId, projectId, draft: initialName });
    },
    [],
  );

  const updateRenameDraft = useCallback((draft: string) => {
    setActiveRename((previous) => (previous ? { ...previous, draft } : previous));
  }, []);

  const cancelRename = useCallback(() => {
    setActiveRename(null);
  }, []);

  const saveProjectName = useCallback(
    // `projectId` is the DB primary key; the rename API resolves the path
    // through the `projects` table before writing the new display name.
    async (projectId: string, nextName: string) => {
      try {
        const response = await api.renameProject(projectId, nextName);
        if (response.ok) {
          await paletteOps.refreshProjects();
        } else {
          console.error('Failed to rename project');
        }
      } catch (error) {
        console.error('Error renaming project:', error);
      } finally {
        setActiveRename(null);
      }
    },
    [paletteOps],
  );

  const showDeleteSessionConfirmation = useCallback(
    (sessionId: string, sessionTitle: string) => {
      setPendingDeletion({ kind: 'session', sessionId, sessionTitle });
    },
    [],
  );

  // Shared by archive and permanent delete: the server takes the same route for
  // both, and either way the session leaves the active lists.
  const removeSession = useCallback(async (sessionId: string, hardDelete: boolean) => {
    const readSequence = recentReadSequenceRef.current;
    const readWasActive = Boolean(recentConversationsRequestRef.current);
    try {
      const response = await api.deleteSession(sessionId, hardDelete);

      if (response.ok) {
        const readOverlappedDeletion = readWasActive || recentReadSequenceRef.current !== readSequence;
        removeRecentConversationRows(new Set([sessionId]), readOverlappedDeletion);
        await fetchArchivedSessions();
      } else {
        const errorText = await response.text();
        console.error(`[Sidebar] Failed to ${hardDelete ? 'delete' : 'archive'} session:`, {
          status: response.status,
          error: errorText,
        });
        alert(hardDelete
          ? t('messages.deleteSessionFailed')
          : t('messages.archiveSessionFailed', 'Failed to archive session. Please try again.'));
      }
    } catch (error) {
      console.error(`[Sidebar] Error ${hardDelete ? 'deleting' : 'archiving'} session:`, error);
      alert(hardDelete
        ? t('messages.deleteSessionError')
        : t('messages.archiveSessionError', 'Error archiving session. Please try again.'));
    }
  }, [fetchArchivedSessions, removeRecentConversationRows, t]);

  // Archiving is reversible from the archive list, so it skips the confirmation
  // that guards a permanent delete.
  const archiveSession = useCallback((sessionId: string) => {
    void removeSession(sessionId, false);
  }, [removeSession]);

  const confirmDeleteSession = useCallback(async () => {
    if (pendingDeletion?.kind !== 'session') {
      return;
    }

    const { sessionId } = pendingDeletion;
    setPendingDeletion(null);
    await removeSession(sessionId, true);
  }, [pendingDeletion, removeSession]);

  const setProjectSessionSelection = useCallback((selection: SidebarSessionSelection) => {
    setSessionSelection(selection);
    // Selecting replaces the row's controls, so an open rename would be left
    // hanging behind the checkboxes with no way to save it.
    setActiveRename(null);
  }, []);

  const toggleSessionSelected = useCallback((projectId: string, sessionId: string) => {
    setSessionSelection((previous) => {
      // A row of another project starts that project's selection from scratch;
      // one selection at a time is what keeps a bulk delete inside one list.
      const sessionIds = new Set(previous?.projectId === projectId ? previous.sessionIds : []);
      if (!sessionIds.delete(sessionId)) {
        sessionIds.add(sessionId);
      }
      return { projectId, sessionIds };
    });
  }, []);

  const cancelSessionSelection = useCallback(() => {
    setSessionSelection(null);
  }, []);

  // Takes the ids instead of reading `sessionSelection`, so it stays referentially
  // stable: it is handed to every memoized project row, and re-creating it on each
  // tick of the selection would re-render all of them.
  const showDeleteSelectedSessionsConfirmation = useCallback((sessionIds: string[]) => {
    if (sessionIds.length === 0) {
      return;
    }

    setPendingDeletion({ kind: 'sessions', sessionIds });
  }, []);

  const confirmDeleteSessions = useCallback(async (hardDelete = false) => {
    if (pendingDeletion?.kind !== 'sessions') {
      return;
    }

    const selectionProjectId = sessionSelection?.projectId ?? null;
    setPendingDeletion(null);
    // Leaving selection mode as soon as the dialog is accepted takes the
    // "Delete N sessions" button away while the requests are out, so the same
    // rows cannot be confirmed twice.
    setSessionSelection(null);

    // The ids were resolved when the dialog opened, so they are checked again
    // now: a session that started a response since then is left alone (the rule
    // the rows apply), and one an earlier confirmation is still deleting is not
    // sent twice. Neither is a failure — nothing was attempted for them.
    const deletingIds = sessionIdsBeingDeletedRef.current;
    const sessionIds = pendingDeletion.sessionIds.filter(
      (sessionId) =>
        !deletingIds.has(sessionId) &&
        !(activeSessions.has(sessionId) && !backgroundSessionIds.has(sessionId)),
    );
    if (sessionIds.length === 0) {
      return;
    }
    sessionIds.forEach((sessionId) => deletingIds.add(sessionId));

    // One request per id: the endpoint deletes a single session, and settling
    // them all means one failure does not hide the sessions that did go.
    const readSequence = recentReadSequenceRef.current;
    const readWasActive = Boolean(recentConversationsRequestRef.current);
    const outcomes = await Promise.allSettled(
      sessionIds.map(async (sessionId) => {
        const response = await api.deleteSession(sessionId, hardDelete);
        if (!response.ok) {
          const errorText = await response.text();
          throw new Error(`status ${response.status}: ${errorText}`);
        }
        return sessionId;
      }),
    );
    sessionIds.forEach((sessionId) => deletingIds.delete(sessionId));

    const deletedSessionIds: string[] = [];
    const failedSessionIds: string[] = [];
    outcomes.forEach((outcome, index) => {
      if (outcome.status === 'fulfilled') {
        deletedSessionIds.push(outcome.value);
      } else {
        failedSessionIds.push(sessionIds[index]);
        console.error('[Sidebar] Failed to delete session:', {
          sessionId: sessionIds[index],
          error: outcome.reason,
        });
      }
    });

    if (deletedSessionIds.length > 0) {
      const readOverlappedDeletion = readWasActive || recentReadSequenceRef.current !== readSequence;
      removeRecentConversationRows(new Set(deletedSessionIds), readOverlappedDeletion);
      await fetchArchivedSessions();
    }

    if (failedSessionIds.length > 0) {
      // The rows that could not be deleted come back ticked, ready to retry —
      // unless another selection was started while the requests were out.
      if (selectionProjectId) {
        setSessionSelection(
          (current) => current ?? { projectId: selectionProjectId, sessionIds: new Set(failedSessionIds) },
        );
      }
      alert(
        t('messages.deleteSessionsPartialFailure', {
          count: failedSessionIds.length,
          total: sessionIds.length,
        }),
      );
    }
  }, [activeSessions, backgroundSessionIds, fetchArchivedSessions, pendingDeletion, removeRecentConversationRows, sessionSelection, t]);

  const requestProjectDelete = useCallback(
    (project: Project) => {
      setPendingDeletion({
        kind: 'project',
        project,
        sessionCount: getProjectSessions(project).length,
      });
    },
    [getProjectSessions],
  );

  const confirmDeleteProject = useCallback(async (deleteData = false) => {
    if (pendingDeletion?.kind !== 'project') {
      return;
    }

    const { project } = pendingDeletion;

    setPendingDeletion(null);
    // Track in-flight deletes by projectId so the UI can disable actions
    // even if the project object is rebuilt while the request is flying.
    setDeletingProjects((prev) => new Set([...prev, project.projectId]));

    try {
      const response = await api.deleteProject(project.projectId, deleteData);

      if (response.ok) {
        onProjectDelete?.(project.projectId);
      } else {
        const data = (await response.json()) as { error?: string | { message?: string } };
        const err = data.error;
        const message =
          typeof err === 'string' ? err : err && typeof err === 'object' && err.message ? err.message : t('messages.deleteProjectFailed');
        alert(message);
      }
    } catch (error) {
      console.error('Error deleting project:', error);
      alert(t('messages.deleteProjectError'));
    } finally {
      setDeletingProjects((prev) => {
        const next = new Set(prev);
        next.delete(project.projectId);
        return next;
      });
    }
  }, [pendingDeletion, onProjectDelete, t]);

  const handleProjectSelect = useCallback(
    (project: Project) => {
      onProjectSelect(project);
      setCurrentProject(project);
    },
    [onProjectSelect, setCurrentProject],
  );

  const openArchivedSession = useCallback((session: ArchivedSessionListItem) => {
    const activeProject = session.projectId
      ? projects.find((candidate) => candidate.projectId === session.projectId)
      : null;
    const archivedProject = session.projectId
      ? archivedProjects.find((candidate) => candidate.projectId === session.projectId)
      : null;
    const matchingProject = activeProject ?? archivedProject ?? null;
    const sessionPayload: ProjectSession = {
      id: session.sessionId,
      summary: session.sessionTitle,
      __provider: session.provider,
      __projectId: matchingProject?.projectId ?? session.projectId ?? undefined,
    };

    // Archived sessions still need a selected project context. Active projects
    // come from the normal sidebar list, while archived-project sessions resolve
    // through the archive payload loaded by this controller.
    if (matchingProject) {
      handleProjectSelect(matchingProject);
    }

    onSessionSelect(sessionPayload);
  }, [archivedProjects, handleProjectSelect, onSessionSelect, projects]);

  const restoreArchivedProject = useCallback(async (projectId: string) => {
    try {
      const response = await api.restoreProject(projectId);
      if (!response.ok) {
        const errorText = await response.text();
        console.error('[Sidebar] Failed to restore project:', {
          status: response.status,
          error: errorText,
        });
        alert(t('messages.restoreProjectFailed', 'Failed to restore project. Please try again.'));
        return;
      }

      await Promise.all([
        Promise.resolve(onRefresh()),
        fetchArchivedSessions(),
      ]);
    } catch (error) {
      console.error('[Sidebar] Error restoring project:', error);
      alert(t('messages.restoreProjectError', 'Error restoring project. Please try again.'));
    }
  }, [fetchArchivedSessions, onRefresh, t]);

  const restoreArchivedSession = useCallback(async (sessionId: string) => {
    try {
      const response = await api.restoreSession(sessionId);
      if (!response.ok) {
        const errorText = await response.text();
        console.error('[Sidebar] Failed to restore session:', {
          status: response.status,
          error: errorText,
        });
        alert(t('messages.restoreSessionFailed', 'Failed to restore session. Please try again.'));
        return;
      }

      await Promise.all([
        Promise.resolve(onRefresh()),
        fetchArchivedSessions(),
      ]);
    } catch (error) {
      console.error('[Sidebar] Error restoring session:', error);
      alert(t('messages.restoreSessionError', 'Error restoring session. Please try again.'));
    }
  }, [fetchArchivedSessions, onRefresh, t]);

  const refreshProjects = useCallback(async () => {
    setIsRefreshing(true);
    try {
      await Promise.all([
        Promise.resolve(onRefresh()),
        fetchArchivedSessions(),
        searchMode === 'conversations'
          ? fetchRecentConversationsPage(0, 'reload')
          : Promise.resolve(),
      ]);
    } finally {
      setIsRefreshing(false);
    }
  }, [fetchArchivedSessions, fetchRecentConversationsPage, onRefresh, searchMode]);

  const beginRecentTitleRename = useCallback((sessionId: string, title: string, fromWorkspace = false) => {
    const readSequence = recentReadSequenceRef.current;
    const readWasActive = Boolean(recentConversationsRequestRef.current);
    const sequence = ++renameRequestSequenceRef.current;
    const originalTitle = recentConversations.find((row) => row.sessionId === sessionId)?.sessionTitle;

    return (revision?: number, readsStartedAtConfirmation = recentReadSequenceRef.current) => {
      if (!recentConversationsMountedRef.current) return false;
      const readOverlapped = readWasActive || recentReadSequenceRef.current !== readSequence;
      const previous = latestRenameAcknowledgementRef.current.get(sessionId);
      if (feedIncludesRename(previous?.highestRevision, revision)) return false;
      if (previous && sequence < previous.sequence && (revision === undefined || previous.unversioned)) {
        // Request order protects a later confirmation while the feed reconciles ambiguous replies.
        reconcileRecentConversationMutations();
        return false;
      }

      latestRenameAcknowledgementRef.current.set(sessionId, {
        sequence: Math.max(sequence, previous?.sequence ?? 0),
        highestRevision: revision ?? previous?.highestRevision,
        unversioned: revision === undefined,
      });
      pendingUnversionedRenamesRef.current.delete(sessionId);
      if (revision === undefined) {
        const rename = { originalTitle, title, readsStartedAtConfirmation };
        if (fromWorkspace && originalTitle !== undefined) {
          const renames = new Map([[sessionId, rename]]);
          setRecentConversationFeed((feed) => applyUnversionedRenames(feed, renames));
        }
        if (!fromWorkspace || readOverlapped) {
          pendingUnversionedRenamesRef.current.set(sessionId, rename);
          reconcileRecentConversationMutations();
        }
        return true;
      }

      setRecentConversationFeed((feed) => {
        if (feedIncludesRename(feed.titleRevision, revision)) return feed;
        const localTitles = new Map(feed.localTitles);
        localTitles.set(sessionId, { title, revision });
        return { ...feed, localTitles };
      });
      if (readOverlapped) {
        reconcileRecentConversationMutations();
      }
      return true;
    };
  }, [recentConversations, reconcileRecentConversationMutations]);

  useEffect(() => subscribeToWorkspaceTitleRenames?.((sessionId, title) => (
    beginRecentTitleRename(sessionId, title, true)
  )), [beginRecentTitleRename, subscribeToWorkspaceTitleRenames]);

  const updateSessionSummary = useCallback(
    // `_projectId` and `_provider` are preserved for compatibility with
    // existing sidebar callback signatures; backend rename only needs sessionId.
    async (_projectId: string, sessionId: string, summary: string, _provider: LLMProvider) => {
      const closeEditor = () => setActiveRename((current) => current === activeRename ? null : current);
      const trimmed = summary.trim();
      if (!trimmed) {
        closeEditor();
        return;
      }
      const confirmTitle = beginRecentTitleRename(sessionId, trimmed);
      const controller = new AbortController();
      try {
        const response = await api.renameSession(sessionId, trimmed, { signal: controller.signal }).finally(closeEditor);
        if (!response.ok) {
          console.error('[Sidebar] Failed to rename session:', response.status);
          alert(t('messages.renameSessionFailed'));
          return;
        }
        const readsStartedAtConfirmation = recentReadSequenceRef.current;
        if (!confirmTitle(await readRenameRevision(response, controller), readsStartedAtConfirmation)) return;
      } catch (error) {
        console.error('[Sidebar] Error renaming session:', error);
        alert(t('messages.renameSessionError'));
        return;
      }
      if (recentConversationsMountedRef.current) {
        try {
          await onRefresh();
        } catch (error) {
          console.error('[Sidebar] Failed to refresh projects after renaming session:', error);
        }
      }
    },
    [activeRename, beginRecentTitleRename, onRefresh, t],
  );

  /**
   * Branches a session and opens the copy.
   *
   * The new row arrives over the websocket as a `session_upserted`, so nothing
   * is refetched here — the sidebar already has it by the time this navigates.
   */
  const forkSession = useCallback(
    async (session: SessionWithProvider) => {
      try {
        const response = await api.forkSession(session.id);
        const payload = await response.json();
        const forkedSessionId = payload?.data?.sessionId;
        if (!response.ok || typeof forkedSessionId !== 'string') {
          throw new Error(payload?.message || `HTTP ${response.status}`);
        }

        onSessionSelect({
          id: forkedSessionId,
          summary: payload.data.sessionName,
          __provider: session.__provider,
          __projectId: session.__projectId,
        } as ProjectSession);
      } catch (error) {
        console.error('[Sidebar] Error forking session:', error);
        alert(t('messages.forkSessionError'));
      }
    },
    [onSessionSelect, t],
  );

  const collapseSidebar = useCallback(() => {
    setSidebarVisible(false);
  }, [setSidebarVisible]);

  const expandSidebar = useCallback(() => {
    setSidebarVisible(true);
  }, [setSidebarVisible]);

  // Wrapped rather than reset from an effect: leaving the Projects tab hides the
  // ticked rows, and a selection left behind would come back with the tab.
  const changeSearchMode = useCallback((mode: SidebarSearchMode) => {
    setSessionSelection(null);
    setSearchMode(mode);
  }, []);

  return {
    isSidebarCollapsed,
    isProjectExpanded,
    activeRename,
    showNewProject,
    initialSessionsLoaded,
    currentTime,
    isRefreshing,
    searchFilter,
    deletingProjects,
    loadingMoreProjects,
    pendingDeletion,
    showVersionModal,
    filteredProjects,
    sortedProjects,
    runningSessionsCount,
    archivedProjects: filteredArchivedProjects,
    archivedSessions: filteredArchivedSessions,
    archivedSessionsCount: archivedProjects.length + archivedSessions.length,
    isArchivedSessionsLoading,
    recentConversations: recentConversationsWithCurrentTitles,
    recentConversationsTotal,
    recentConversationsHasMore,
    isRecentConversationsLoading,
    isLoadingMoreRecentConversations,
    recentConversationsError,
    hasRecentConversationsSettled,
    reloadRecentConversations,
    retryRecentConversations,
    loadMoreRecentConversations,
    toggleProject,
    handleSessionClick,
    forkSession,
    toggleStarProject,
    isProjectStarred,
    getProjectSessions,
    loadMoreSessionsForProject,
    startEditingProject,
    startEditingSession,
    updateRenameDraft,
    cancelRename,
    saveProjectName,
    showDeleteSessionConfirmation,
    archiveSession,
    confirmDeleteSession,
    sessionSelection,
    setProjectSessionSelection,
    toggleSessionSelected,
    cancelSessionSelection,
    showDeleteSelectedSessionsConfirmation,
    confirmDeleteSessions,
    requestProjectDelete,
    confirmDeleteProject,
    handleProjectSelect,
    openArchivedSession,
    restoreArchivedProject,
    restoreArchivedSession,
    refreshProjects,
    updateSessionSummary,
    collapseSidebar,
    expandSidebar,
    setShowNewProject,
    searchMode,
    setSearchMode: changeSearchMode,
    conversationResults,
    isSearching,
    searchProgress,
    clearConversationResults: useCallback(() => {
      searchSeqRef.current += 1;
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
      setIsSearching(false);
      setSearchProgress(null);
      setConversationResults(null);
    }, []),
    setSearchFilter,
    setPendingDeletion,
    setShowVersionModal,
  };
}
