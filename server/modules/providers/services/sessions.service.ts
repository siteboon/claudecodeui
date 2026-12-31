import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

import { getConnection, projectsDb, sessionPinsDb, sessionsDb } from '@/modules/database/index.js';
import { broadcastSessionUpserted, chatRunRegistry } from '@/modules/websocket/index.js';
import { findCodexHistoryDependents, scanCodexHistoryForErasure } from '@/modules/providers/list/codex/codex-sessions.provider.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { antigravityCliLivenessService } from '@/modules/providers/services/antigravity-cli-liveness.service.js';
import { listBusyClaudeCliSessions } from '@/modules/providers/services/claude-cli-liveness.service.js';
import { providerCapabilitiesService } from '@/modules/providers/services/provider-capabilities.service.js';
import { sessionHistoryCache } from '@/modules/providers/services/session-history-cache.service.js';
import {
  confirmTranscriptErasures, prepareTranscriptErasures, retryPendingTranscriptErasures,
} from '@/modules/providers/services/transcript-erasure.service.js';
import type {
  BackgroundTaskSummary,
  ClearedContextSegment,
  FetchHistoryOptions,
  FetchHistoryResult,
  LLMProvider,
  NormalizedMessage,
  SubagentTimelineSource,
  TranscriptErasureTarget,
  WorkflowAgentActivity,
} from '@/shared/index.js';
import { AppError, createNormalizedMessage, sliceTailPage } from '@/shared/index.js';

/**
 * One session the running-sessions poll reports as busy.
 *
 * A chat run in progress is listed as before. A session whose turn has ended
 * but whose background tasks are still outstanding is listed with
 * `background: true` and `canInterrupt: false`: the composer stays usable
 * (the runtime accepts a new turn while the work runs) and there is no run to
 * abort — a task is stopped by id through `chat.stop-task` instead. `tasks`
 * rides along on both kinds whenever the session has any.
 *
 * A turn driven outside CloudCLI — the Claude CLI in the Shell view, or a
 * terminal the user opened themselves — is listed the same way, with
 * `canInterrupt: false` because there is no run here to abort, and a
 * `statusText` saying where the work is happening.
 */
type RunningSessionEntry = {
  sessionId: string;
  provider: LLMProvider;
  startedAt: number;
  lastSeq: number;
  background?: true;
  canInterrupt?: false;
  statusText?: string;
  tasks?: BackgroundTaskSummary[];
};

type CreateAppSessionResult = {
  sessionId: string;
  provider: LLMProvider;
  projectPath: string;
  sessionName: string;
};

type ArchivedSessionListItem = {
  sessionId: string;
  provider: LLMProvider;
  projectId: string | null;
  projectPath: string | null;
  projectDisplayName: string;
  sessionTitle: string;
  createdAt: string | null;
  updatedAt: string | null;
  lastActivity: string | null;
  isProjectArchived: boolean;
};

type RecentSessionListItem = Pick<
  ArchivedSessionListItem,
  'sessionId' | 'provider' | 'projectId' | 'projectDisplayName' | 'sessionTitle' | 'lastActivity'
>;

type PinnedSessionListItem = RecentSessionListItem & {
  forkedFromSessionId: string | null;
  forkAncestors: ReturnType<typeof sessionsDb.getForkAncestors>;
};

type RecentSessionsPage = {
  conversations: RecentSessionListItem[];
  total: number;
  hasMore: boolean;
};

type SessionDetails = {
  /** Canonical app-facing session id (may differ from the looked-up id when a provider-native id was given). */
  sessionId: string;
  provider: LLMProvider;
  summary: string;
  createdAt: string | null;
  updatedAt: string | null;
  lastActivity: string | null;
  isArchived: boolean;
  project: {
    projectId: string;
    path: string;
    fullPath: string;
    displayName: string;
    isStarred: boolean;
    isArchived: boolean;
  } | null;
};

const MAX_CLOUDCLI_SESSION_NAME_WORDS = 4;
// Room a name may take, counted in the columns of a fixed-width font. A
// Chinese, Japanese or Korean character takes two, so the limit is twenty of
// those or forty Latin letters: about the same room on screen either way.
const MAX_CLOUDCLI_SESSION_NAME_COLUMNS = 40;
// What takes two columns: the East Asian wide and fullwidth ranges (with the
// kana, Tangut and Nushu blocks beyond the basic plane), pictographs, flags
// (a pair of regional indicators) and keycaps (a digit with U+20E3).
const WIDE_CHARACTER_PATTERN =
  /[\u1100-\u115F\u2E80-\uA4CF\uA960-\uA97F\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{16FE0}-\u{18CFF}\u{1AFF0}-\u{1B2FF}\u{1F200}-\u{1F2FF}\u{20000}-\u{3FFFD}]|\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20E3/u;
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
// No name needs more of a word than this. Forty columns are at most forty
// characters, and even a family emoji is under thirty code units.
const MAX_MEASURED_WORD_LENGTH = 2_000;

/**
 * The start of a word that fits in `maxColumns`, cut between characters as a
 * reader sees them, so an emoji or a flag is never split.
 *
 * Stops at the first character that does not fit. The first message can be
 * megabytes of pasted text without a space, and this runs while the session is
 * created: walking all of it, character by character, held the server up for
 * seconds.
 */
function fitWordToColumns(word: string, maxColumns: number): { fitted: string; columns: number; isWhole: boolean } {
  const isShortened = word.length > MAX_MEASURED_WORD_LENGTH;
  const measured = isShortened ? word.slice(0, MAX_MEASURED_WORD_LENGTH) : word;

  let columns = 0;
  let lastCharacterStart = 0;
  for (const { segment, index } of graphemeSegmenter.segment(measured)) {
    const characterColumns = WIDE_CHARACTER_PATTERN.test(segment) ? 2 : 1;
    if (columns + characterColumns > maxColumns) {
      return { fitted: measured.slice(0, index), columns, isWhole: false };
    }
    columns += characterColumns;
    lastCharacterStart = index;
  }

  if (!isShortened) {
    return { fitted: word, columns, isWhole: true };
  }
  // Everything measured fits, which takes characters of a hundred code units
  // each. The last of them may have been cut in two, so it is left off.
  return { fitted: measured.slice(0, lastCharacterStart), columns, isWhole: false };
}

/**
 * Names a new session after the first words of its first message.
 *
 * Four words is the rule, and it only means something where words are
 * separated by spaces. Chinese and Japanese are written without them, so a
 * whole prompt was one "word" and became the name, however long it was; the
 * same went for a pasted link or path. The name therefore also has a width
 * limit: words that do not fit are left off whole, and a single word wider
 * than the limit is cut, with an ellipsis to say so.
 */
function buildCloudCliSessionName(initialMessage: string): string {
  let name = '';
  let columnsLeft = MAX_CLOUDCLI_SESSION_NAME_COLUMNS;
  let wordCount = 0;

  // Only the first words are read; the rest of the message is never split up.
  for (const [word] of initialMessage.matchAll(/\S+/g)) {
    const separatorColumns = name ? 1 : 0;
    const { columns, isWhole } = fitWordToColumns(word, columnsLeft - separatorColumns);
    if (!isWhole) {
      if (name) {
        break;
      }
      // One unbroken run wider than the limit. The ellipsis takes a column itself.
      return `${fitWordToColumns(word, MAX_CLOUDCLI_SESSION_NAME_COLUMNS - 1).fitted}…`;
    }

    name = name ? `${name} ${word}` : word;
    columnsLeft -= separatorColumns + columns;
    wordCount += 1;
    if (wordCount === MAX_CLOUDCLI_SESSION_NAME_WORDS) {
      break;
    }
  }

  return name || 'Untitled Session';
}

type RemovalOptions = {
  force?: boolean;
  deletedFromDisk?: boolean;
  includeDescendants?: boolean;
  expectedScope?: string;
};

type RemovalSession = NonNullable<ReturnType<typeof sessionsDb.getSessionById>>;
type RemovalBlocker = { sessionId: string; title: string };
type RemovedSessions = { sessionIds: string[]; activeSessionIds: string[]; projectId: string | null };

const sessionsBeingRemoved = new Set<string>();
const forksInProgress = new Map<string, number>();

function getRemovalSessions(sessionId: string, force: boolean): RemovalSession[] {
  const root = sessionsDb.getSessionById(sessionId);
  if (!root) {
    throw new AppError(`Session "${sessionId}" was not found.`, {
      code: 'SESSION_NOT_FOUND',
      statusCode: 404,
    });
  }
  const descendants = sessionsDb.getForkDescendants(sessionId);
  return [root, ...descendants.filter((session) => force || !session.isArchived)];
}

function removalScope(sessions: readonly RemovalSession[], force: boolean): string {
  const transcripts = force ? getRemovalTranscripts(sessions) : new Map<string, TranscriptErasureTarget[]>();
  const scope = sessions.map((session) => [
    session.session_id,
    (transcripts.get(session.session_id) ?? []).map(({ path, provider, providerSessionId }) =>
      JSON.stringify([path, provider, providerSessionId])).sort(),
  ]).sort(([a], [b]) => String(a).localeCompare(String(b)));
  return createHash('sha256').update(JSON.stringify([force, scope])).digest('hex');
}

function getRemovalTranscripts(sessions: readonly RemovalSession[]): Map<string, TranscriptErasureTarget[]> {
  return new Map(sessions.map((session) => [
    session.session_id,
    [
      // A conversation may have left earlier transcripts after edits or clearing context.
      ...sessionsDb.getSupersededTranscripts(session.session_id),
      ...(session.jsonl_path ? [{ jsonl_path: session.jsonl_path, provider_session_id: session.provider_session_id }] : []),
    ].map((transcript) => ({
      path: path.resolve(transcript.jsonl_path),
      provider: session.provider,
      providerSessionId: transcript.provider_session_id,
    })),
  ]));
}

function hasRemovalActivity(sessions: readonly RemovalSession[]): boolean {
  return sessions.some((session) => chatRunRegistry.isProcessing(session.session_id)
    || (providerRegistry.resolveProvider(session.provider as LLMProvider).runtime.listBackgroundWork?.() ?? [])
      .some((entry) => entry.sessionId === session.session_id));
}

function getRemovalResult(sessions: readonly RemovalSession[]): RemovedSessions {
  const projectPath = sessions[0].project_path;
  const project = projectPath ? projectsDb.getProjectPath(projectPath) : null;
  return {
    sessionIds: sessions.map((session) => session.session_id),
    projectId: project?.project_id ?? null,
    activeSessionIds: project?.isArchived ? [] : sessions.filter((session) => !session.isArchived)
      .map((session) => session.session_id),
  };
}

function getRemovalBlockers(
  dependents: ReadonlyMap<string, ReadonlySet<string>>,
  sessionIds: readonly string[],
  transcripts: ReadonlyMap<string, TranscriptErasureTarget[]>,
): RemovalBlocker[] {
  const removedIds = new Set(sessionIds);
  const removedPaths = new Set(sessionIds.flatMap((id) => transcripts.get(id) ?? []).map((file) => file.path));
  return Array.from(dependents.entries())
    .filter(([id, sources]) => !removedIds.has(id) && Array.from(sources).some((source) => removedPaths.has(source)))
    .map(([id]) => ({ sessionId: id, title: sessionsDb.getSessionById(id)?.custom_name?.trim() || id }))
    .sort((a, b) => a.sessionId.localeCompare(b.sessionId));
}

/**
 * Archive rows need a stable project label even when the owning project is not
 * part of the active sidebar payload. This lightweight resolver keeps the
 * archive API self-contained while still matching the project's stored display
 * name when one exists.
 */
function resolveProjectDisplayName(
  projectPath: string | null,
  customProjectName: string | null | undefined,
): string {
  const trimmedCustomName = typeof customProjectName === 'string' ? customProjectName.trim() : '';
  if (trimmedCustomName.length > 0) {
    return trimmedCustomName;
  }

  if (!projectPath) {
    return 'Unknown Project';
  }

  return path.basename(projectPath) || projectPath;
}

/**
 * Application service for provider-backed session message operations.
 *
 * Callers pass a provider id and this service resolves the concrete provider
 * class, keeping normalization/history call sites decoupled from implementation
 * file layout.
 */
/**
 * Reads one earlier part of a conversation — a provider transcript the
 * session's context was cleared off — as the rows shown above the marker.
 *
 * The part never changes again, so it is cached under a key of its own next
 * to the session's live transcript. Its rows lose their transcript anchors:
 * an anchor is what "edit this message" and "fork from here" address, and
 * neither can reach a transcript the session no longer runs on.
 *
 * The rows come without their agents' timelines: the caller attaches those to
 * the rows it sends, see `attachSubagentTimelines`.
 */
async function readClearedContextSegment(
  sessionId: string,
  provider: LLMProvider,
  projectPath: string,
  segment: ClearedContextSegment,
): Promise<NormalizedMessage[]> {
  const providerSessions = providerRegistry.resolveProvider(provider).sessions;
  const loadFull = () => providerSessions.fetchHistory(sessionId, {
    limit: null,
    offset: 0,
    projectPath,
    providerSessionId: segment.providerSessionId,
    transcriptPath: segment.jsonlPath ?? undefined,
    deferSubagentTimelines: true,
  });

  // A reader that parses a per-session file cannot find this part without its
  // path — it would fall back to the session's current transcript and read
  // the wrong conversation. The path is missing only for a session cleared
  // before the indexer saw its file, and only until the indexer does.
  const readsTranscriptFile = provider === 'claude' || provider === 'codex';
  const full = readsTranscriptFile && !segment.jsonlPath
    ? null
    : await sessionHistoryCache.getFullHistory({
      sessionId: `${sessionId}\u0000${segment.providerSessionId}`,
      transcriptPath: segment.jsonlPath,
      loadFull,
    }) ?? await loadFull();

  const messages: NormalizedMessage[] = (full?.messages ?? [])
    .map((message) => ({ ...message, transcriptAnchorId: undefined }));
  messages.push(createNormalizedMessage({
    // Stable across reads, so the client can tell it already has this row.
    id: `context_cleared_${segment.providerSessionId}`,
    sessionId,
    timestamp: segment.clearedAt,
    provider,
    kind: 'text',
    role: 'assistant',
    content: 'Context cleared',
    contextCleared: true,
  }));
  return messages;
}

/**
 * Adds to history rows that are about to be sent what their provider reads
 * only for those: each spawned agent's timeline. The whole history is read
 * and kept without them, because a long session spawns hundreds of agents and
 * a page shows a handful. Rows of a provider with no such step are returned
 * as they are.
 */
async function attachSubagentTimelines(
  provider: LLMProvider,
  messages: NormalizedMessage[],
  source: SubagentTimelineSource,
): Promise<NormalizedMessage[]> {
  const providerSessions = providerRegistry.resolveProvider(provider).sessions;
  return await providerSessions.attachSubagentTimelines?.(messages, source) ?? messages;
}

/**
 * Reads a page of the transcript a session is running on now — its whole
 * history, unless its context was cleared, in which case only what has run
 * since the last clear.
 *
 * With `deferSubagentTimelines` the rows come without their agents'
 * timelines, for a caller that sends only some of them and attaches the
 * timelines to those.
 */
async function readCurrentContextHistory(
  session: { session_id: string; provider: string; provider_session_id: string | null; project_path: string | null; jsonl_path: string | null },
  requestedLimit: number | null,
  requestedOffset: number,
  { deferSubagentTimelines = false }: Pick<FetchHistoryOptions, 'deferSubagentTimelines'> = {},
): Promise<FetchHistoryResult> {
  const sessionId = session.session_id;

  // App-created sessions that never produced a provider transcript yet
  // (e.g. first message still streaming) simply have no history.
  if (!session.provider_session_id) {
    return {
      messages: [],
      total: 0,
      hasMore: false,
      offset: requestedOffset,
      limit: requestedLimit,
    };
  }

  const provider = session.provider as LLMProvider;
  const providerSessions = providerRegistry.resolveProvider(provider).sessions;
  const providerSessionId = session.provider_session_id;
  const projectPath = session.project_path ?? '';

  // Claude and Codex history readers parse `jsonl_path` itself, so a page
  // can be sliced from the stat-validated full-transcript cache instead of
  // re-parsing the whole file per request. Cursor and OpenCode read their
  // messages from elsewhere (store.db / shared SQLite), and Antigravity some of
  // them (its conversation database), so that file's stat says nothing about
  // their history — they stay on the direct path.
  const transcriptPath = provider === 'claude' || provider === 'codex'
    ? session.jsonl_path
    : null;
  const fullHistory = await sessionHistoryCache.getFullHistory({
    sessionId,
    transcriptPath,
    loadFull: () => providerSessions.fetchHistory(sessionId, {
      limit: null,
      offset: 0,
      projectPath,
      providerSessionId,
      deferSubagentTimelines: true,
    }),
  });

  let result: FetchHistoryResult;
  if (fullHistory) {
    // Providers slice with this same helper, so a cached page is identical
    // to what a direct `(limit, offset)` read would have returned.
    const { page, hasMore } = sliceTailPage(fullHistory.messages, requestedLimit, Math.max(0, requestedOffset));
    result = {
      ...fullHistory,
      // The cached history holds no agent timelines. They are read here, for
      // the rows of this page only.
      messages: deferSubagentTimelines
        ? page
        : await attachSubagentTimelines(provider, page, { sessionId, providerSessionId }),
      hasMore,
      offset: requestedOffset,
      limit: requestedLimit,
    };
  } else {
    result = await providerSessions.fetchHistory(sessionId, {
      limit: requestedLimit,
      offset: requestedOffset,
      projectPath,
      providerSessionId,
      deferSubagentTimelines,
    });
  }

  return {
    ...result,
    messages: result.messages.map((message) => ({
      ...message,
      sessionId,
    })),
  };
}

export const sessionsService = {
  /**
   * Lists provider ids that can load session history and normalize live messages.
   */
  listProviderIds(): LLMProvider[] {
    return providerRegistry.listProviders().map((provider) => provider.id);
  },

  /**
   * Returns app-facing ids for provider runs that are currently processing,
   * plus every session whose background work outlived its turn.
   *
   * This is intentionally status-only: callers that only need sidebar activity
   * indicators should not attach to chat streams or request replayed messages.
   */
  async listRunningSessions(): Promise<RunningSessionEntry[]> {
    const entries: RunningSessionEntry[] = chatRunRegistry.listRunningRuns();
    const runningById = new Map(entries.map((entry) => [entry.sessionId, entry]));

    for (const provider of providerRegistry.listProviders()) {
      for (const { sessionId, tasks } of provider.runtime.listBackgroundWork?.() ?? []) {
        const running = runningById.get(sessionId);
        if (running) {
          running.tasks = tasks;
          continue;
        }
        entries.push({
          sessionId,
          provider: provider.id,
          startedAt: Math.min(...tasks.map((task) => task.startedAt)),
          // The completed run stays in the registry for a while, and a client
          // that subscribes with its lastSeq replays the tail it missed.
          lastSeq: chatRunRegistry.getRun(sessionId)?.lastSeq ?? 0,
          background: true,
          canInterrupt: false,
          tasks,
        });
      }
    }

    // The chat-run registry only knows about turns CloudCLI drives itself, so
    // without this a session working under the Claude or Antigravity CLI —
    // including one CloudCLI spawned for its own Shell view — looks idle. A session already
    // listed above keeps its richer entry.
    const busyInCli = [
      ...(await listBusyClaudeCliSessions()).map((live) => ({ ...live, statusText: 'Running in the Claude CLI' })),
      // Without proof of a running CLI the session is simply shown as idle.
      ...(await antigravityCliLivenessService.listSessions().catch(() => []))
        .map((live) => ({ ...live, statusText: 'Running in the Antigravity CLI' })),
    ];
    for (const { providerSessionId, ...live } of busyInCli) {
      const session = sessionsDb.getSessionByProviderSessionId(providerSessionId);
      if (!session || runningById.has(session.session_id)) {
        continue;
      }

      entries.push({
        ...live,
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        lastSeq: chatRunRegistry.getRun(session.session_id)?.lastSeq ?? 0,
        // There is no run here to abort: the turn belongs to a CLI process
        // CloudCLI does not own, so it can be reported but not interrupted.
        canInterrupt: false,
      });
      runningById.set(session.session_id, entries[entries.length - 1]);
    }

    return entries;
  },

  /**
   * Returns the active conversation feed in true global activity order.
   */
  listRecentSessions(limit: number, offset: number): RecentSessionsPage {
    const page = sessionsDb.getRecentSessionsPage(limit, offset);
    const projectCache = new Map<string, ReturnType<typeof projectsDb.getProjectPath>>();
    const conversations = page.sessions.map((session) => {
      const projectPath = session.project_path?.trim() ? session.project_path : null;
      let project = null;

      if (projectPath) {
        if (!projectCache.has(projectPath)) {
          projectCache.set(projectPath, projectsDb.getProjectPath(projectPath));
        }
        project = projectCache.get(projectPath) ?? null;
      }

      return {
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        projectId: project?.project_id ?? null,
        projectDisplayName: resolveProjectDisplayName(projectPath, project?.custom_project_name),
        sessionTitle: session.custom_name?.trim() || session.session_id,
        lastActivity: session.updated_at ?? session.created_at ?? null,
      };
    });

    return {
      conversations,
      total: page.total,
      hasMore: offset + conversations.length < page.total,
    };
  },

  /** The sidebar's Projects and Conversations views use the same per-user pin list. */
  listPinnedSessions(userId: number): PinnedSessionListItem[] {
    return sessionPinsDb.list(userId).map((session) => {
      const timestamp = session.last_activity;
      const normalizedTimestamp = timestamp && /^\d{4}-\d{2}-\d{2} \d{2}:/.test(timestamp)
        ? `${timestamp.replace(' ', 'T')}Z`
        : timestamp;
      return {
        sessionId: session.session_id,
        provider: session.provider,
        projectId: session.project_id,
        projectDisplayName: resolveProjectDisplayName(session.project_path, session.custom_project_name),
        sessionTitle: session.custom_name?.trim() || session.session_id,
        lastActivity: normalizedTimestamp,
        forkedFromSessionId: session.forked_from_session_id,
        forkAncestors: session.forked_from_session_id ? sessionsDb.getForkAncestors(session.session_id) : [],
      };
    });
  },

  /** Pinning is idempotent and never changes session activity or project starring. */
  setSessionPinned(userId: number, sessionId: string, isPinned: boolean): PinnedSessionListItem[] {
    if (isPinned) {
      const session = sessionsDb.getSessionById(sessionId);
      if (!session) {
        throw new AppError('Session was not found.', { code: 'SESSION_NOT_FOUND', statusCode: 404 });
      }
      const project = session.project_path ? projectsDb.getProjectPath(session.project_path) : null;
      if (session.isArchived || project?.isArchived) {
        throw new AppError('Restore the archived session or project before pinning.', {
          code: 'SESSION_ARCHIVED', statusCode: 409,
        });
      }
    }
    sessionPinsDb.setPinned(userId, sessionId, isPinned);
    return this.listPinnedSessions(userId);
  },

  /**
   * Resolves the provider-native session id a runtime needs for resume.
   *
   * Callers hand provider runtimes the stable app session id; the provider
   * CLIs/SDKs only understand their own native id, which lives on the session
   * row. Ids without a row are assumed to be provider-native already (direct
   * API callers that reference sessions the watcher has not indexed yet).
   */
  resolveProviderSessionId(sessionId: string | null | undefined): string | null {
    if (!sessionId) {
      return null;
    }

    const session = sessionsDb.getSessionById(sessionId);
    return session ? session.provider_session_id : sessionId;
  },

  /**
   * Normalizes one provider-native event into frontend session message events.
   */
  normalizeMessage(
    providerName: string,
    raw: unknown,
    sessionId: string | null,
  ): NormalizedMessage[] {
    return providerRegistry.resolveProvider(providerName).sessions.normalizeMessage(raw, sessionId);
  },

  /**
   * Allocates a stable app-facing session id before any provider run happens.
   *
   * This is the entry point of the session gateway: the frontend calls this
   * (via `POST /api/providers/sessions`) when the user starts a brand-new
   * chat, navigates to the returned id immediately, and the id never changes
   * for the lifetime of the conversation. The provider-native id is mapped to
   * this row later, when the provider runtime announces it mid-run. Its title
   * comes directly from the first visible CloudCLI message and is limited to
   * four whole words, and to a width, before any provider-owned storage exists.
   */
  createAppSession(
    provider: LLMProvider,
    projectPath: string,
    initialMessage: string,
  ): CreateAppSessionResult {
    const normalizedProjectPath = projectPath.trim();
    if (!normalizedProjectPath) {
      throw new AppError('projectPath is required.', {
        code: 'PROJECT_PATH_REQUIRED',
        statusCode: 400,
      });
    }

    const sessionId = randomUUID();
    const sessionName = buildCloudCliSessionName(initialMessage);
    // The first words of a prompt are a placeholder: the provider's own title
    // replaces them once it exists (see adoptProviderSessionTitle).
    sessionsDb.createAppSession(sessionId, provider, normalizedProjectPath, sessionName, true);

    return {
      sessionId,
      provider,
      projectPath: normalizedProjectPath,
      sessionName,
    };
  },

  /**
   * Branches a session into an independent one containing its conversation up
   * to `upToAnchorId` (the whole thing when omitted).
   *
   * The source is left completely untouched — this is the "try two approaches"
   * action, not a destructive one.
   */
  async forkSessionById(
    sessionId: string,
    options: { upToAnchorId?: string; title?: string } = {},
  ): Promise<CreateAppSessionResult> {
    if (sessionsBeingRemoved.has(sessionId)) {
      throw new AppError('This session is being removed.', { code: 'SESSION_BUSY', statusCode: 409 });
    }
    forksInProgress.set(sessionId, (forksInProgress.get(sessionId) ?? 0) + 1);
    try {
      const source = sessionsDb.getSessionById(sessionId);
      if (!source) {
        throw new AppError(`Session "${sessionId}" was not found.`, {
          code: 'SESSION_NOT_FOUND',
          statusCode: 404,
        });
      }

      const provider = source.provider as LLMProvider;
      const fork = providerRegistry.resolveProvider(provider).fork;
      if (!fork) {
        throw new AppError(`Sessions cannot be forked for provider "${provider}".`, {
          code: 'FORK_NOT_SUPPORTED',
          statusCode: 409,
        });
      }

      // A session that has never run has no transcript to copy, so there is
      // nothing a fork of it could resume from.
      if (!source.provider_session_id || !source.jsonl_path) {
        throw new AppError('This session has not produced a transcript yet.', {
          code: 'FORK_SOURCE_NOT_READY',
          statusCode: 409,
        });
      }

      const sessionName = options.title?.trim()
        || `${source.custom_name?.trim() || 'Session'} (fork)`;

      const forked = await fork.forkSession({
        providerSessionId: source.provider_session_id,
        jsonlPath: source.jsonl_path,
        projectPath: source.project_path ?? '',
        upToAnchorId: options.upToAnchorId,
        title: sessionName,
      });

      const forkSessionId = randomUUID();
      try {
        sessionsDb.createForkedSession({
          sessionId: forkSessionId,
          provider,
          projectPath: source.project_path ?? '',
          customName: sessionName,
          providerSessionId: forked.providerSessionId,
          jsonlPath: forked.jsonlPath,
          forkedFromSessionId: sessionId,
          // A fork that silently dropped to the catalog default would answer
          // differently from the conversation it was branched from.
          model: source.model,
          effort: source.effort,
          permissionMode: source.permission_mode,
        });
      } catch (error) {
        // The caller is told why the fork was not saved, also when its files cannot be removed.
        try {
          await forked.dispose?.();
        } catch (cleanupError) {
          console.error('[sessions] A fork that was not saved could not be removed:', cleanupError);
        }
        throw error;
      }

      await broadcastSessionUpserted(forkSessionId);

      return {
        sessionId: forkSessionId,
        provider,
        projectPath: source.project_path ?? '',
        sessionName,
      };
    } finally {
      const remaining = (forksInProgress.get(sessionId) ?? 1) - 1;
      if (remaining) forksInProgress.set(sessionId, remaining);
      else forksInProgress.delete(sessionId);
    }
  },

  /**
   * Resolves the provider-native id only for an explicit user copy action.
   * Normal session payloads continue to expose only the stable app id.
   */
  getProviderSessionId(sessionId: string): string {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (!session.provider_session_id) {
      throw new AppError('This session ID is not available yet.', {
        code: 'PROVIDER_SESSION_ID_NOT_AVAILABLE',
        statusCode: 409,
      });
    }

    return session.provider_session_id;
  },

  /**
   * Fetches persisted history by app session id.
   *
   * Provider and provider-specific lookup hints are resolved from the indexed
   * session metadata in the database. The provider adapter receives the
   * provider-native session id (the one written into transcripts on disk),
   * and every returned message is remapped back to the app session id so
   * provider ids never reach the frontend.
   */
  /**
   * Resolves where a conversation must resume from so that one already-sent
   * message, and everything after it, is replaced.
   *
   * Returns `null` when the provider cannot do this at all, which is how the
   * chat gateway knows to refuse the request rather than silently sending the
   * edit as a new message at the end of the conversation.
   */
  async resolveEditAnchor(
    sessionId: string,
    anchorId: string,
  ): Promise<{ found: boolean; resumeThroughId: string | null } | null> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    if (!sessions.resolveEditAnchor) {
      return null;
    }

    return sessions.resolveEditAnchor(sessionId, anchorId);
  },

  /**
   * Whether editing a message on this session's provider means rewinding it on
   * disk first, rather than handing the anchor to the runtime as a resume
   * option.
   *
   * Answering this without doing anything is the point: the rewind moves the
   * session onto a different provider transcript and cannot be undone, so the
   * gateway has to know which shape the run takes before it commits to one.
   */
  providerRewindsForEdit(sessionId: string): boolean {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    return Boolean(providerRegistry.resolveProvider(session.provider as LLMProvider).sessions.rewindSession);
  },

  /**
   * Rewinds a session on disk so `keepThroughId` is the last row it holds.
   *
   * Only call this once the run is admitted — see `providerRewindsForEdit`.
   */
  async rewindSessionForEdit(sessionId: string, keepThroughId: string | null): Promise<void> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    await sessions.rewindSession?.(sessionId, keepThroughId);
  },

  /**
   * Clears a session's context. The session keeps its id, its name and its
   * whole visible history; the next message starts a new provider session, so
   * the model reads none of what came before.
   *
   * `cleared` is false when there was nothing to clear — the session has not
   * run since it was created or last cleared. Refused while the session is
   * working: a turn or background task still writing to the old transcript
   * would be answering into a context the user has already left.
   */
  async clearSessionContext(sessionId: string): Promise<{ sessionId: string; cleared: boolean }> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const provider = session.provider as LLMProvider;
    if (!providerCapabilitiesService.getProviderCapabilities(provider)?.supportsContextClearing) {
      throw new AppError(`Context cannot be cleared for provider "${provider}".`, {
        code: 'CONTEXT_CLEAR_NOT_SUPPORTED',
        statusCode: 409,
      });
    }

    const hasBackgroundWork = (providerRegistry.resolveProvider(provider).runtime.listBackgroundWork?.() ?? [])
      .some((entry) => entry.sessionId === sessionId);
    if (chatRunRegistry.isProcessing(sessionId) || hasBackgroundWork) {
      throw new AppError('Wait for the session to finish, or stop it, before clearing its context.', {
        code: 'SESSION_BUSY',
        statusCode: 409,
      });
    }

    // A session cleared seconds after a turn may not have been indexed yet,
    // and the transcript path is what the earlier conversation is read back
    // through. Index what was written since the session began, so the path is
    // on the row before the row lets go of it. Best effort: the indexer also
    // records the path when it meets the file later.
    if (session.provider_session_id && !session.jsonl_path) {
      try {
        await providerRegistry.resolveProvider(provider).sessionSynchronizer
          .synchronize(new Date(session.created_at));
      } catch (error) {
        console.warn(`[Sessions] Could not index session ${sessionId} before clearing its context:`, error);
      }
    }

    const cleared = sessionsDb.clearProviderSessionContext(sessionId);
    if (cleared) {
      // The cached transcript is the one the session just left.
      sessionHistoryCache.invalidate(sessionId);
      await broadcastSessionUpserted(sessionId);
    }

    return { sessionId, cleared };
  },

  async fetchHistory(
    sessionId: string,
    options: Pick<FetchHistoryOptions, 'limit' | 'offset'> = {},
  ): Promise<FetchHistoryResult> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const provider = session.provider as LLMProvider;
    const projectPath = session.project_path ?? '';
    const requestedLimit = options.limit ?? null;
    const requestedOffset = options.offset ?? 0;

    // A session whose context was cleared reads as one conversation: every
    // earlier part, each closed by its marker, then whatever has run since.
    const clearedSegments = sessionsDb.getClearedContextSegments(sessionId);
    if (clearedSegments.length > 0) {
      const messages: NormalizedMessage[] = [];
      // Which transcript each row that shows an agent was read from. Every
      // part is read without its agents' timelines; they are attached below,
      // to the rows of the page, from the transcript of the part a row is in.
      const timelineSources = new Map<NormalizedMessage, SubagentTimelineSource>();
      const addPart = (part: NormalizedMessage[], source: SubagentTimelineSource) => {
        for (const message of part) {
          messages.push(message);
          if (message.subagent) {
            timelineSources.set(message, source);
          }
        }
      };

      for (const segment of clearedSegments) {
        addPart(await readClearedContextSegment(sessionId, provider, projectPath, segment), {
          sessionId,
          providerSessionId: segment.providerSessionId,
          transcriptPath: segment.jsonlPath,
        });
      }

      // Nothing has run since the last clear until the next run announces its
      // provider session, and an explicit null usage says so — leaving it out
      // would let the client keep showing the cleared context's numbers.
      let tokenUsage: unknown = null;
      if (session.provider_session_id) {
        const current = await readCurrentContextHistory(session, null, 0, { deferSubagentTimelines: true });
        addPart(current.messages, { sessionId, providerSessionId: session.provider_session_id });
        tokenUsage = current.tokenUsage;
      }

      const { page, hasMore } = sliceTailPage(messages, requestedLimit, Math.max(0, requestedOffset));
      for (let index = 0; index < page.length; index += 1) {
        const source = timelineSources.get(page[index]);
        if (source) {
          [page[index]] = await attachSubagentTimelines(provider, [page[index]], source);
        }
      }

      return {
        messages: page.map((message) => ({ ...message, sessionId })),
        total: messages.length,
        hasMore,
        offset: requestedOffset,
        limit: requestedLimit,
        tokenUsage,
      };
    }

    return readCurrentContextHistory(session, requestedLimit, requestedOffset);
  },

  /**
   * Reads what one agent of a workflow run did, for the card that opened it.
   *
   * Not found covers both a provider that spawns no workflow agents and a run
   * that left no transcript for this agent: either way there is nothing to
   * show, and the card says so in one line.
   */
  async readWorkflowAgentActivity(sessionId: string, runId: string, agentId: string): Promise<WorkflowAgentActivity> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    const activity = await sessions.readWorkflowAgentActivity?.(sessionId, runId, agentId);
    if (!activity) {
      throw new AppError(`Workflow agent "${agentId}" was not found.`, {
        code: 'WORKFLOW_AGENT_NOT_FOUND',
        statusCode: 404,
      });
    }

    return activity;
  },

  /**
   * Resolves one session (by app id, falling back to the provider-native id)
   * to its metadata plus the owning project.
   *
   * This backs deep links like `/session/:sessionId`: the frontend's paginated
   * project payloads only carry each project's first session page, so a
   * session opened directly by URL may not be present client-side at all —
   * this lookup is the authoritative way to learn which project owns it.
   */
  getSessionDetailsById(sessionId: string): SessionDetails {
    const session =
      sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const projectPath = session.project_path?.trim() ? session.project_path : null;
    const project = projectPath ? projectsDb.getProjectPath(projectPath) : null;

    return {
      sessionId: session.session_id,
      provider: session.provider as LLMProvider,
      summary: session.custom_name?.trim() || '',
      createdAt: session.created_at ?? null,
      updatedAt: session.updated_at ?? null,
      lastActivity: session.updated_at ?? session.created_at ?? null,
      isArchived: Boolean(session.isArchived),
      project: project && projectPath
        ? {
            projectId: project.project_id,
            path: projectPath,
            fullPath: projectPath,
            displayName: resolveProjectDisplayName(projectPath, project.custom_project_name),
            isStarred: Boolean(project.isStarred),
            isArchived: Boolean(project.isArchived),
          }
        : null,
    };
  },

  /**
   * Returns archived sessions with enough project metadata for the sidebar to
   * group, filter, open, and restore them without a per-row follow-up query.
   */
  listArchivedSessions(): ArchivedSessionListItem[] {
    const archivedSessions = sessionsDb.getArchivedSessions();
    const projectCache = new Map<string, ReturnType<typeof projectsDb.getProjectPath>>();

    return archivedSessions.map((session) => {
      const projectPath = session.project_path?.trim() ? session.project_path : null;
      let project = null;

      if (projectPath) {
        if (!projectCache.has(projectPath)) {
          projectCache.set(projectPath, projectsDb.getProjectPath(projectPath));
        }
        project = projectCache.get(projectPath) ?? null;
      }

      return {
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        projectId: project?.project_id ?? null,
        projectPath,
        projectDisplayName: resolveProjectDisplayName(projectPath, project?.custom_project_name),
        sessionTitle: session.custom_name?.trim() || session.session_id,
        createdAt: session.created_at ?? null,
        updatedAt: session.updated_at ?? null,
        lastActivity: session.updated_at ?? session.created_at ?? null,
        isProjectArchived: Boolean(project?.isArchived),
      };
    });
  },

  /** Supplies the sidebar with the exact branch size and deletion blockers. */
  async getSessionRemovalPreview(sessionId: string, force: boolean) {
    const sessions = getRemovalSessions(sessionId, force);
    const sessionIds = sessions.map((session) => session.session_id);
    const transcripts = force ? getRemovalTranscripts(sessions) : new Map<string, TranscriptErasureTarget[]>();
    const codexPaths = new Set(sessions.filter((session) => session.provider === 'codex')
      .flatMap((session) => transcripts.get(session.session_id) ?? []).map((file) => file.path));
    const dependents = await findCodexHistoryDependents(codexPaths, new Set([sessionId]));

    return {
      sessionCount: sessions.length,
      archivedDescendantCount: sessions.slice(1).filter((session) => session.isArchived).length,
      scope: removalScope(sessions, force),
      singleBlockers: getRemovalBlockers(dependents, [sessionId], transcripts),
      branchBlockers: getRemovalBlockers(dependents, sessionIds, transcripts),
    };
  },

  /**
   * Archives or permanently deletes one session, or the confirmed fork
   * branch. Existing callers without a scope still act on one session.
   */
  async deleteOrArchiveSessionById(
    sessionId: string,
    options: RemovalOptions = {},
  ): Promise<RemovedSessions & { sessionId: string; action: 'archived' | 'deleted'; deletedFromDisk: boolean }> {
    const force = Boolean(options.force);
    const branch = getRemovalSessions(sessionId, force);
    const validatePreview = options.includeDescendants || options.expectedScope !== undefined;
    const originalScope = removalScope(validatePreview ? branch : branch.slice(0, 1), force);
    if (validatePreview && options.expectedScope !== originalScope) {
      throw new AppError('The fork branch changed. Review the updated sessions before continuing.', {
        code: 'SESSION_REMOVAL_SCOPE_CHANGED', statusCode: 409,
      });
    }

    const sessions = options.includeDescendants ? branch : branch.slice(0, 1);
    const sessionIds = sessions.map((session) => session.session_id);
    const eraseTranscripts = force && Boolean(options.deletedFromDisk);
    const checkActivity = options.includeDescendants || eraseTranscripts;
    if (sessionIds.some((id) => sessionsBeingRemoved.has(id) || forksInProgress.has(id))
      || (checkActivity && hasRemovalActivity(sessions))) {
      throw new AppError('Wait for the affected sessions to finish before continuing.', {
        code: 'SESSION_BUSY', statusCode: 409,
      });
    }
    sessionIds.forEach((id) => sessionsBeingRemoved.add(id));
    try {
      const transcripts = eraseTranscripts ? getRemovalTranscripts(sessions) : new Map<string, TranscriptErasureTarget[]>();
      const files = Array.from(transcripts.values()).flat();
      const erasures = prepareTranscriptErasures(files);
      if (checkActivity) {
        const nativeIds = new Set([
          ...sessions.filter((session) => session.provider === 'claude').map((session) => session.provider_session_id),
          ...files.filter((file) => file.provider === 'claude').map((file) => file.providerSessionId),
        ].filter(Boolean));
        if (nativeIds.size && (await listBusyClaudeCliSessions()).some((live) => nativeIds.has(live.providerSessionId))) {
          throw new AppError('Wait for the affected sessions to finish before continuing.', {
            code: 'SESSION_BUSY', statusCode: 409,
          });
        }
      }

      const codexPaths = new Set(files.filter((file) => file.provider === 'codex').map((file) => file.path));
      let history: Awaited<ReturnType<typeof scanCodexHistoryForErasure>>;
      try {
        history = await scanCodexHistoryForErasure(codexPaths, new Set(sessionIds));
      } catch {
        throw new AppError('Codex transcript dependencies could not be verified. Review and retry.', {
          code: 'SESSION_HISTORY_UNVERIFIED', statusCode: 409,
        });
      }
      const blockers = getRemovalBlockers(history.dependents, sessionIds, transcripts);
      if (blockers.length) {
        throw new AppError('Other Codex sessions reference transcripts that would be erased.', {
          code: 'SESSION_HISTORY_IN_USE', statusCode: 409, details: { blockers },
        });
      }

      const removed = getConnection().transaction(() => {
        const currentBranch = getRemovalSessions(sessionId, force);
        const currentSessions = options.includeDescendants ? currentBranch : currentBranch.slice(0, 1);
        if (removalScope(validatePreview ? currentBranch : currentSessions, force) !== originalScope) {
          throw new AppError('The fork branch or its transcripts changed. Review the updated sessions before continuing.', {
            code: 'SESSION_REMOVAL_SCOPE_CHANGED', statusCode: 409,
          });
        }
        if (checkActivity && hasRemovalActivity(currentSessions)) {
          throw new AppError('Wait for the affected sessions to finish before continuing.', {
            code: 'SESSION_BUSY', statusCode: 409,
          });
        }
        if (eraseTranscripts && currentSessions.some((session) =>
          (session.provider === 'codex' || session.provider === 'claude')
          && session.provider_session_id && !session.jsonl_path)) {
          throw new AppError('A native transcript has not been indexed. Retry once its storage is confirmed.', {
            code: 'SESSION_TRANSCRIPT_STORAGE_UNVERIFIED', statusCode: 409,
          });
        }
        const result = getRemovalResult(currentSessions);
        if (force) {
          confirmTranscriptErasures(files, erasures);
          history.confirm();
          sessionsDb.deleteSessions(result.sessionIds, erasures);
        } else {
          sessionsDb.archiveSessions(result.sessionIds);
        }
        return result;
      }).immediate();

      const batchId = erasures[0]?.batchId;
      if (batchId) {
        const erased = await retryPendingTranscriptErasures(batchId).catch((error: unknown) => {
          console.warn('[Sessions] Could not retry committed transcript erasures:', error);
          return false;
        });
        if (!erased) {
          throw new AppError('Sessions were removed and their transcript erasure is still pending.', {
            code: 'SESSION_REMOVAL_CLEANUP_FAILED', details: removed,
          });
        }
      }
      return {
        sessionId, ...removed, action: force ? 'deleted' : 'archived', deletedFromDisk: erasures.length > 0,
      };
    } finally {
      sessionIds.forEach((id) => sessionsBeingRemoved.delete(id));
    }
  },

  /**
   * Restores one archived session back into the active sidebar lists.
   */
  restoreSessionById(sessionId: string): { sessionId: string; isArchived: false } {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    sessionsDb.updateSessionIsArchived(sessionId, false);
    return { sessionId, isArchived: false };
  },

  /**
   * Renames one session by id without requiring the caller to pass provider.
   */
  renameSessionById(sessionId: string, summary: string): { sessionId: string; summary: string } {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    sessionsDb.updateSessionCustomName(sessionId, summary);
    return { sessionId, summary };
  },
};
