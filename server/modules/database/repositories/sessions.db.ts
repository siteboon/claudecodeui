import { getConnection } from '@/modules/database/connection.js';
import { projectsDb } from '@/modules/database/repositories/projects.db.js';
import { normalizeProjectPath } from '@/shared/index.js';
import type { ClearedContextSegment, SessionForkAncestor } from '@/shared/index.js';

type SessionRow = {
  session_id: string;
  provider: string;
  provider_session_id: string | null;
  project_path: string | null;
  jsonl_path: string | null;
  custom_name: string | null;
  /** 1 while `custom_name` is still the placeholder made from the first message. */
  name_is_provisional: number;
  /** Title last set with the provider CLI's /rename: '' for none, NULL while the transcript has not been read for it. */
  cli_title: string | null;
  /** Model this session runs with; NULL until the app records one for it. */
  model: string | null;
  /** Reasoning effort this session runs with; NULL until the app records one. */
  effort: string | null;
  /** Permission mode this session runs with; NULL until the app records one. */
  permission_mode: string | null;
  /** The app session this one was branched from; NULL unless it is a fork. */
  forked_from_session_id: string | null;
  isArchived: number;
  created_at: string;
  updated_at: string;
};

type RecentSessionsPage = {
  sessions: SessionRow[];
  total: number;
};

// The caller's transaction replaces a duplicate row. Keep its pins and native
// children attached to the canonical app session, and return the visible forks
// whose summaries need to be refreshed once the transaction commits.
function replaceSessionPreservingReferences(sourceId: string, targetId: string, replace: () => void): string[] {
  const db = getConnection();
  if (sourceId === targetId) {
    replace();
    return [];
  }

  const pins = db.prepare(
    'SELECT pin_id, user_id FROM session_pins WHERE session_id = ?'
  ).all(sourceId) as Array<{ pin_id: number; user_id: number }>;
  replace();
  const restore = db.prepare('INSERT OR IGNORE INTO session_pins (pin_id, user_id, session_id) VALUES (?, ?, ?)');
  for (const pin of pins) restore.run(pin.pin_id, pin.user_id, targetId);

  const redirected = db.prepare(`UPDATE sessions SET forked_from_session_id = ?
    WHERE forked_from_session_id = ? AND native_fork_parent_id IS NOT NULL AND session_id <> ?
    RETURNING session_id`
  ).all(targetId, sourceId, targetId) as Array<{ session_id: string }>;
  return visibleForkSubtrees(redirected, targetId);
}

function visibleForkSubtrees(roots: Array<{ session_id: string }>, excludedId: string | null = null): string[] {
  if (roots.length === 0) return [];
  const db = getConnection();

  // A paginated descendant can carry the old ancestor hint even if its own
  // parent didn't change. Follow the same visibility boundaries as its summary.
  const affected = db.prepare(`WITH RECURSIVE affected_forks(session_id, provider, project_path) AS (
      SELECT session_id, provider, project_path FROM sessions
      WHERE isArchived = 0 AND session_id IN (SELECT value FROM json_each(?))
      UNION
      SELECT child.session_id, child.provider, child.project_path FROM sessions AS child
      JOIN affected_forks AS parent ON child.forked_from_session_id = parent.session_id
        AND child.provider = parent.provider AND child.project_path = parent.project_path
      WHERE child.isArchived = 0 AND child.session_id IS NOT ?
    )
    SELECT session_id FROM affected_forks`
  ).all(JSON.stringify(roots.map((row) => row.session_id)), excludedId) as Array<{ session_id: string }>;
  return affected.map((row) => row.session_id);
}

const SESSION_ROW_COLUMNS =
  'session_id, provider, provider_session_id, project_path, jsonl_path, custom_name, name_is_provisional, cli_title, model, effort, permission_mode, forked_from_session_id, isArchived, created_at, updated_at';

const SQLITE_UTC_TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

function normalizeTimestamp(value?: string): string | null {
  if (!value) return null;

  // SQLite CURRENT_TIMESTAMP is stored as UTC without a timezone suffix.
  // Normalize it here so every session reader returns canonical ISO strings
  // and the sidebar never interprets fresh rows as local-time "hours old".
  const normalizedValue = SQLITE_UTC_TIMESTAMP_REGEX.test(value)
    ? `${value.replace(' ', 'T')}Z`
    : value;

  const parsed = new Date(normalizedValue);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }

  return parsed.toISOString();
}

function normalizeSessionRow<T extends SessionRow | null | undefined>(row: T): T {
  if (!row) {
    return row;
  }

  return {
    ...row,
    created_at: normalizeTimestamp(row.created_at) ?? row.created_at,
    updated_at: normalizeTimestamp(row.updated_at) ?? row.updated_at,
  };
}

function normalizeSessionRows(rows: SessionRow[]): SessionRow[] {
  return rows.map((row) => normalizeSessionRow(row) as SessionRow);
}

function normalizeProjectPathForProvider(provider: string, projectPath: string): string {
  void provider;
  return normalizeProjectPath(projectPath);
}

/** Providers, Projects and WebSocket use this repository to persist and read app sessions. */
export const sessionsDb = {
  /**
   * Upserts one session row discovered on disk by a provider synchronizer.
   *
   * The given id is the provider-native session id. Rows are keyed by
   * `provider_session_id` so a session that was first created by the app
   * (with an app-allocated `session_id`) is updated in place once its
   * transcript shows up on disk, instead of producing a duplicate row. An
   * app-created row keeps its existing name; synchronizer names only update
   * rows that were themselves created by indexing provider storage.
   */
  createSession(
    providerSessionId: string,
    provider: string,
    projectPath: string,
    customName?: string,
    createdAt?: string,
    updatedAt?: string,
    jsonlPath?: string | null,
    nativeForkParentId?: string,
  ): string {
    const db = getConnection();
    const createdAtValue = normalizeTimestamp(createdAt);
    const updatedAtValue = normalizeTimestamp(updatedAt);
    const normalizedProjectPath = normalizeProjectPathForProvider(provider, projectPath);
    const nativeParent = nativeForkParentId && nativeForkParentId !== providerSessionId
      ? nativeForkParentId : null;

    // First, ensure the project path is recorded in the projects table,
    // since it's a foreign key in the sessions table.
    projectsDb.createProjectPath(normalizedProjectPath);

    const existing = db
      .prepare(
        `SELECT session_id FROM sessions
         WHERE provider_session_id = ? AND provider = ?
         LIMIT 1`
      )
      .get(providerSessionId, provider) as { session_id: string } | undefined;

    if (existing) {
      db.prepare(
        `UPDATE sessions SET
           provider = ?,
           updated_at = COALESCE(?, CURRENT_TIMESTAMP),
           project_path = ?,
           jsonl_path = ?,
           native_fork_parent_id = CASE WHEN session_id = provider_session_id
             THEN COALESCE(native_fork_parent_id, ?) ELSE native_fork_parent_id END,
           isArchived = CASE WHEN ? IS NULL OR julianday(?) > julianday(updated_at) THEN 0 ELSE isArchived END,
           custom_name = CASE
             WHEN session_id <> provider_session_id AND custom_name IS NOT NULL THEN custom_name
             ELSE COALESCE(?, custom_name)
           END
         WHERE session_id = ?`
      ).run(
        provider,
        updatedAtValue,
        normalizedProjectPath,
        jsonlPath ?? null,
        nativeParent,
        updatedAtValue,
        updatedAtValue,
        customName ?? null,
        existing.session_id
      );

      return existing.session_id;
    }

    // Sessions created outside the app (directly via the provider CLI) are
    // keyed by the provider-native id for both columns. The ON CONFLICT path
    // covers legacy rows that predate the provider_session_id mapping.
    db.prepare(
      `INSERT INTO sessions (session_id, provider, provider_session_id, custom_name, project_path, jsonl_path, native_fork_parent_id, isArchived, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, COALESCE(?, CURRENT_TIMESTAMP), COALESCE(?, CURRENT_TIMESTAMP))
       ON CONFLICT(session_id) DO UPDATE SET
         provider = excluded.provider,
         provider_session_id = excluded.provider_session_id,
         updated_at = excluded.updated_at,
         project_path = excluded.project_path,
         jsonl_path = excluded.jsonl_path,
         native_fork_parent_id = COALESCE(sessions.native_fork_parent_id, excluded.native_fork_parent_id),
         isArchived = CASE WHEN ? IS NULL OR julianday(excluded.updated_at) > julianday(sessions.updated_at) THEN 0 ELSE sessions.isArchived END,
         custom_name = CASE
           WHEN sessions.session_id <> sessions.provider_session_id AND sessions.custom_name IS NOT NULL
             THEN sessions.custom_name
           ELSE COALESCE(excluded.custom_name, sessions.custom_name)
         END`
    ).run(
      providerSessionId,
      provider,
      providerSessionId,
      customName ?? null,
      normalizedProjectPath,
      jsonlPath ?? null,
      nativeParent,
      createdAtValue,
      updatedAtValue,
      updatedAtValue
    );

    return providerSessionId;
  },

  /** Providers recover the original parent of a native session after an in-app edit or clear. */
  recordSupersededNativeForkParent(provider: string, nativeId: string, parentNativeId: string): string | null {
    if (nativeId === parentNativeId) return null;
    const row = getConnection().prepare(`
      UPDATE sessions AS child SET native_fork_parent_id = ?
      WHERE provider = ? AND session_id = (
        SELECT session_id FROM superseded_provider_sessions WHERE provider = ? AND provider_session_id = ?
      ) AND native_fork_parent_id IS NULL
        AND forked_from_session_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM sessions AS parent
          WHERE parent.provider = child.provider AND parent.session_id = child.session_id
            AND (parent.provider_session_id = ? OR parent.session_id = (
              SELECT session_id FROM superseded_provider_sessions
              WHERE provider = child.provider AND provider_session_id = ?
            ))
        )
      RETURNING session_id
    `).get(parentNativeId, provider, provider, nativeId, parentNativeId, parentNativeId) as { session_id: string } | undefined;
    return row?.session_id ?? null;
  },

  /** Providers pages unresolved native parents during bounded shared-store WAL imports. */
  getPendingNativeForkParentIds(provider: string, afterId: string, limit: number): string[] {
    const rows = getConnection().prepare(`
      SELECT DISTINCT native_fork_parent_id AS id FROM sessions
      WHERE provider = ? AND forked_from_session_id IS NULL
        AND native_fork_parent_id > ?
        AND (provider_session_id IS NULL OR native_fork_parent_id <> provider_session_id)
      ORDER BY native_fork_parent_id LIMIT ?
    `).all(provider, afterId, limit) as Array<{ id: string }>;
    return rows.map(({ id }) => id);
  },

  /**
   * Providers calls this after importing files. Keep the native id until the
   * parent is indexed, then store its stable app id. Links already set by the
   * app or by a previous import survive transcript rewrites and re-indexing.
   * Both scans and the watcher refresh newly linked children and their visible descendants.
   */
  reconcileNativeForks(sessionId?: string): string[] {
    const rows = getConnection().prepare(`
      UPDATE sessions AS child
      SET forked_from_session_id = parent.session_id
      FROM sessions AS parent
      WHERE child.forked_from_session_id IS NULL
        AND child.native_fork_parent_id IS NOT NULL
        AND child.provider = parent.provider
        AND child.project_path = parent.project_path
        AND child.session_id <> parent.session_id
        AND (parent.provider_session_id = child.native_fork_parent_id OR parent.session_id = (
          SELECT session_id FROM superseded_provider_sessions
          WHERE provider = child.provider AND provider_session_id = child.native_fork_parent_id
        ))
        ${sessionId === undefined ? '' : 'AND (child.session_id = ? OR parent.session_id = ?)'}
      RETURNING session_id
    `).all(...(sessionId === undefined ? [] : [sessionId, sessionId])) as Array<{ session_id: string }>;
    return visibleForkSubtrees(rows);
  },

  /**
   * Inserts one app-allocated session row before any provider run happens.
   *
   * The session gateway uses this when the frontend starts a brand-new chat:
   * `session_id` is the stable app-facing id, while `provider_session_id`
   * stays NULL until the provider runtime announces its own id and
   * `assignProviderSessionId` records the mapping. `customName` is derived
   * from the first visible CloudCLI message by the sessions service, which
   * passes `nameIsProvisional` so the provider's own title may replace it.
   */
  createAppSession(
    sessionId: string,
    provider: string,
    projectPath: string,
    customName?: string,
    nameIsProvisional = false,
  ): string {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPathForProvider(provider, projectPath);

    projectsDb.createProjectPath(normalizedProjectPath);

    db.prepare(
      `INSERT INTO sessions (session_id, provider, provider_session_id, custom_name, name_is_provisional, project_path, jsonl_path, isArchived, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, ?, NULL, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
    ).run(sessionId, provider, customName ?? null, nameIsProvisional ? 1 : 0, normalizedProjectPath);

    return sessionId;
  },

  /**
   * Inserts a session that already has its provider artifact on disk.
   *
   * Unlike `createAppSession` this writes `provider_session_id` and
   * `jsonl_path` immediately, because a fork's transcript file exists before
   * the row does — and the filesystem watcher would otherwise index it as an
   * unrelated session under its own id. Returns the new app ID and any
   * existing forks whose saved summary changed when replacing that alias.
   */
  createForkedSession(input: {
    sessionId: string;
    provider: string;
    projectPath: string;
    customName: string | null;
    providerSessionId: string;
    jsonlPath: string;
    forkedFromSessionId: string;
    model: string | null;
    effort: string | null;
    permissionMode?: string | null;
  }): { sessionId: string; affectedForkIds: string[] } {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPathForProvider(input.provider, input.projectPath);

    projectsDb.createProjectPath(normalizedProjectPath);

    // The watcher may already have created a row for the new transcript. Its
    // id is the provider-native one, which is what this row claims, so replace
    // it rather than leaving two sidebar entries for one conversation.
    const affectedForkIds = db.transaction(() => replaceSessionPreservingReferences(input.providerSessionId, input.sessionId, () => {
      db.prepare('DELETE FROM sessions WHERE session_id = ? AND session_id <> ?')
        .run(input.providerSessionId, input.sessionId);
      db.prepare(
        `INSERT INTO sessions (session_id, provider, provider_session_id, custom_name, project_path, jsonl_path, model, effort, permission_mode, forked_from_session_id, isArchived, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
      ).run(
        input.sessionId,
        input.provider,
        input.providerSessionId,
        input.customName,
        normalizedProjectPath,
        input.jsonlPath,
        input.model,
        input.effort,
        input.permissionMode ?? null,
        input.forkedFromSessionId,
      );
    }))();

    return { sessionId: input.sessionId, affectedForkIds };
  },

  /**
   * Records the provider-native session id for one app-allocated session.
   *
   * If the filesystem watcher indexed the provider transcript before this
   * mapping was recorded (a duplicate row keyed by the provider id exists),
   * the duplicate is merged into the app row: its transcript path and name
   * are adopted and the duplicate row is removed. Runs in a transaction so
   * the sidebar can never observe both rows at once. Returns the IDs of
   * visible forks that the caller must refresh after the transaction.
   */
  assignProviderSessionId(sessionId: string, providerSessionId: string): string[] {
    const db = getConnection();

    const merge = db.transaction(() => {
      const duplicate = db
        .prepare(
          `SELECT ${SESSION_ROW_COLUMNS} FROM sessions
           WHERE (session_id = ? OR provider_session_id = ?)
             AND session_id <> ?
           LIMIT 1`
        )
        .get(providerSessionId, providerSessionId, sessionId) as SessionRow | undefined;

      if (duplicate) {
        return replaceSessionPreservingReferences(duplicate.session_id, sessionId, () => {
          db.prepare('DELETE FROM sessions WHERE session_id = ?').run(duplicate.session_id);
          db.prepare(
            `UPDATE sessions SET
               provider_session_id = ?,
               jsonl_path = COALESCE(jsonl_path, ?),
               custom_name = COALESCE(custom_name, ?),
               updated_at = CURRENT_TIMESTAMP
             WHERE session_id = ?`
          ).run(providerSessionId, duplicate.jsonl_path, duplicate.custom_name, sessionId);
        });
      }

      db.prepare(
        `UPDATE sessions SET
           provider_session_id = ?,
           updated_at = CURRENT_TIMESTAMP
         WHERE session_id = ?`
      ).run(providerSessionId, sessionId);
      return [];
    });

    return merge();
  },

  /**
   * Moves one session onto a different provider session and transcript.
   *
   * Only editing a message on a provider that has to branch to rewind (Codex)
   * does this — an ordinary run keeps the same provider session for its whole
   * life. `assignProviderSessionId` cannot be used for it: that one keeps the
   * existing `jsonl_path` on purpose, so a session repointed with it would
   * claim the new thread while still reading the old transcript.
   *
   * The watcher may already have indexed the new transcript under its own id.
   * That row is the same conversation this one is about to become, so it is
   * replaced rather than left behind as a second sidebar entry. Returns the
   * visible fork IDs whose summaries changed when their ancestor was replaced.
   */
  repointSessionToProviderSession(
    sessionId: string,
    input: { providerSessionId: string; jsonlPath: string },
  ): string[] {
    const db = getConnection();

    return db.transaction(() => replaceSessionPreservingReferences(input.providerSessionId, sessionId, () => {
      db.prepare('DELETE FROM sessions WHERE session_id = ? AND session_id <> ?')
        .run(input.providerSessionId, sessionId);
      db.prepare(
        `UPDATE sessions SET
           provider_session_id = ?,
           jsonl_path = ?,
           updated_at = CURRENT_TIMESTAMP
         WHERE session_id = ?`
      ).run(input.providerSessionId, input.jsonlPath, sessionId);
    }))();
  },

  /**
   * Detaches a session from its provider session so the next run starts a new
   * one.
   *
   * Used when an edit replaces the very first prompt: there is no conversation
   * left to branch from, so the session starts over instead.
   */
  detachProviderSession(sessionId: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions SET
         provider_session_id = NULL,
         jsonl_path = NULL,
         updated_at = CURRENT_TIMESTAMP
       WHERE session_id = ?`
    ).run(sessionId);
  },

  /**
   * Moves a session onto the provider session that replaced its conversation.
   *
   * The one it leaves is recorded as superseded so the indexer does not offer
   * it back. The transcript path is cleared unless the indexer already saw the
   * new file, in which case its row is merged here; otherwise the indexer
   * fills the path in, as it does for a brand-new chat.
   *
   * Used by the chat run registry when an edit of the first prompt announces
   * its new provider session. Returns visible forks that need new summaries.
   */
  replaceProviderSession(sessionId: string, providerSessionId: string): string[] {
    const db = getConnection();

    return db.transaction(() => {
      const session = db
        .prepare('SELECT provider, provider_session_id, jsonl_path FROM sessions WHERE session_id = ?')
        .get(sessionId) as Pick<SessionRow, 'provider' | 'provider_session_id' | 'jsonl_path'> | undefined;

      if (session?.provider_session_id && session.provider_session_id !== providerSessionId) {
        sessionsDb.markProviderSessionSuperseded({
          providerSessionId: session.provider_session_id,
          provider: session.provider,
          sessionId,
          jsonlPath: session.jsonl_path,
        });
        sessionsDb.detachProviderSession(sessionId);
      }

      return sessionsDb.assignProviderSessionId(sessionId, providerSessionId);
    })();
  },

  /**
   * Clears a session's context: retires its provider session as an earlier
   * part of the conversation and detaches the session, so the next run starts
   * a new provider session that knows nothing of what came before.
   *
   * One transaction, so the session is never seen detached from a transcript
   * that is not yet recorded as its history — a reader in between would show
   * an empty conversation, and the indexer would take the transcript for a
   * session of its own. Returns false, changing nothing, when the session has
   * no provider session to retire.
   */
  clearProviderSessionContext(sessionId: string): boolean {
    const db = getConnection();

    return db.transaction(() => {
      const session = db
        .prepare('SELECT provider, provider_session_id, jsonl_path FROM sessions WHERE session_id = ?')
        .get(sessionId) as Pick<SessionRow, 'provider' | 'provider_session_id' | 'jsonl_path'> | undefined;
      if (!session?.provider_session_id) {
        return false;
      }

      sessionsDb.markProviderSessionSuperseded({
        providerSessionId: session.provider_session_id,
        provider: session.provider,
        sessionId,
        jsonlPath: session.jsonl_path,
        reason: 'context_cleared',
      });
      sessionsDb.detachProviderSession(sessionId);
      return true;
    })();
  },

  /**
   * The provider sessions a session's context was cleared off, oldest first:
   * the earlier parts of its conversation, in the order they happened.
   */
  getClearedContextSegments(sessionId: string): ClearedContextSegment[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT provider_session_id, jsonl_path, created_at FROM superseded_provider_sessions
         WHERE session_id = ? AND reason = 'context_cleared'
         ORDER BY created_at ASC, rowid ASC`
      )
      .all(sessionId) as Array<{ provider_session_id: string; jsonl_path: string | null; created_at: string }>;

    return rows.map((row) => ({
      providerSessionId: row.provider_session_id,
      jsonlPath: row.jsonl_path,
      clearedAt: normalizeTimestamp(row.created_at) ?? row.created_at,
    }));
  },

  /**
   * Records that a session has left a provider session behind for good.
   *
   * The transcript stays on disk, which is deliberate — the abandoned attempt
   * is recoverable — but the indexer must not offer it back, and on a session
   * discovered from disk (whose app id *is* the provider id) rediscovering it
   * would repoint the row at the conversation the user edited away from.
   */
  markProviderSessionSuperseded(input: {
    providerSessionId: string;
    provider: string;
    sessionId: string;
    jsonlPath: string | null;
    /** Defaults to 'edit': a discarded version, never read back as history. */
    reason?: 'edit' | 'context_cleared';
  }): void {
    const db = getConnection();
    db.prepare(
      `INSERT INTO superseded_provider_sessions (provider_session_id, provider, session_id, jsonl_path, reason)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(provider_session_id, provider) DO UPDATE SET
         session_id = excluded.session_id,
         jsonl_path = excluded.jsonl_path,
         reason = excluded.reason,
         created_at = CURRENT_TIMESTAMP`
    ).run(input.providerSessionId, input.provider, input.sessionId, input.jsonlPath, input.reason ?? 'edit');
  },

  /**
   * Fills in the transcript path of a provider session a session has left,
   * when it was left before the indexer had seen its file.
   *
   * A session can be cleared seconds after its first turn, while its row
   * still has no \`jsonl_path\`; the record of what it left behind then has
   * none either, and that path is the only way the earlier conversation is
   * read back and, later, deleted from disk. A path already recorded is kept.
   */
  recordSupersededTranscriptPath(providerSessionId: string, provider: string, jsonlPath: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE superseded_provider_sessions SET jsonl_path = ?
       WHERE provider_session_id = ? AND provider = ? AND jsonl_path IS NULL`
    ).run(jsonlPath, providerSessionId, provider);
  },

  /** OpenCode resolves retired native ancestors without reimporting or repointing their app row. */
  getSupersededSessionId(providerSessionId: string, provider: string): string | null {
    const row = getConnection().prepare(`
      SELECT s.session_id FROM superseded_provider_sessions AS retired
      JOIN sessions AS s ON s.session_id = retired.session_id AND s.provider = retired.provider
      WHERE retired.provider_session_id = ? AND retired.provider = ?
    `).get(providerSessionId, provider) as { session_id: string } | undefined;
    return row?.session_id ?? null;
  },

  isProviderSessionSuperseded(providerSessionId: string, provider: string): boolean {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT 1 AS found FROM superseded_provider_sessions
         WHERE provider_session_id = ? AND provider = ?
         LIMIT 1`
      )
      .get(providerSessionId, provider) as { found: number } | undefined;

    return Boolean(row);
  },

  /**
   * Transcripts one session has left behind, for the caller that deletes a
   * conversation from disk.
   *
   * A conversation edited more than once has lived in more than one file, and
   * the session row only ever points at the newest.
   */
  getSupersededTranscriptPaths(sessionId: string): string[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT jsonl_path FROM superseded_provider_sessions
         WHERE session_id = ? AND jsonl_path IS NOT NULL`
      )
      .all(sessionId) as Array<{ jsonl_path: string }>;

    return rows.map((row) => row.jsonl_path);
  },

  /**
   * Forgets what a session left behind, once the session itself is gone.
   *
   * Without this the record outlives the row it was written for and keeps the
   * indexer refusing a transcript that no longer belongs to anything — a
   * conversation invisible to the app and impossible to delete through it.
   */
  clearSupersededProviderSessions(sessionId: string): void {
    const db = getConnection();
    db.prepare('DELETE FROM superseded_provider_sessions WHERE session_id = ?').run(sessionId);
  },

  /**
   * Records the model one session runs with.
   *
   * Called both when the user picks a model for the session and on every send,
   * so the row always reflects what the session last ran with and reopening it
   * restores that model instead of a catalog default.
   */
  setSessionModel(sessionId: string, model: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET model = ?
       WHERE session_id = ?`
    ).run(model, sessionId);
  },

  /**
   * Records the reasoning effort one session runs with.
   *
   * `default` is stored as an explicit choice rather than NULL so reopening
   * the session does not inherit a later per-provider effort preference.
   */
  setSessionEffort(sessionId: string, effort: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET effort = ?
       WHERE session_id = ?`
    ).run(effort, sessionId);
  },

  /** Records the permission mode one session runs with, like `setSessionEffort`. */
  setSessionPermissionMode(sessionId: string, permissionMode: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET permission_mode = ?
       WHERE session_id = ?`
    ).run(permissionMode, sessionId);
  },

  /**
   * The selection of the provider's most recently active session in a project,
   * which a new chat in that project starts from.
   */
  getLatestProjectSelection(
    projectPath: string,
    provider: string,
  ): Pick<SessionRow, 'model' | 'effort' | 'permission_mode'> | null {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT model, effort, permission_mode
         FROM sessions
         WHERE project_path = ?
           AND provider = ?
           AND isArchived = 0
           AND (model IS NOT NULL OR permission_mode IS NOT NULL)
         ORDER BY julianday(COALESCE(updated_at, created_at)) DESC, session_id DESC
         LIMIT 1`
      )
      .get(normalizeProjectPath(projectPath), provider) as
      Pick<SessionRow, 'model' | 'effort' | 'permission_mode'> | undefined;

    return row ?? null;
  },

  /**
   * Sets a name somebody chose. It is final: the provider's title no longer
   * replaces it.
   */
  updateSessionCustomName(sessionId: string, customName: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET custom_name = ?, name_is_provisional = 0
       WHERE session_id = ?`
    ).run(customName, sessionId);
  },

  /**
   * Replaces a placeholder name with the title the provider gave the session.
   *
   * Only a row whose name is still provisional changes, and only once, so a
   * name the user typed is never overwritten. The session must still belong
   * to `providerSessionId`: the title is read from that transcript, and the
   * chat may have been cleared while it was being read. Returns whether the
   * name changed.
   * Used by the Claude session synchronizer.
   */
  adoptProviderSessionTitle(sessionId: string, providerSessionId: string, title: string): boolean {
    const db = getConnection();
    const result = db.prepare(
      `UPDATE sessions
       SET custom_name = ?, name_is_provisional = 0
       WHERE session_id = ? AND provider_session_id = ? AND name_is_provisional = 1`
    ).run(title, sessionId, providerSessionId);

    return result.changes > 0;
  },

  /**
   * Records the title a session was last given with the provider CLI's
   * /rename ('' for none), and makes it the session's name when that still is
   * `replacesName` (null when the title is only remembered).
   *
   * The session must still belong to `providerSessionId`, whose transcript
   * the title was read from, and `cli_title` must still be what the caller
   * read before it: two reads of one transcript can overlap, and the one that
   * finishes last must not bring an older title back. A name typed in the
   * sidebar while the transcript was being read is kept, and the title is
   * remembered all the same, so its next repetition does not replace it either.
   * Used by the Claude session synchronizer.
   */
  recordCliTitle(
    sessionId: string,
    providerSessionId: string,
    title: string,
    options: { previous: string | null; replacesName: string | null },
  ): void {
    getConnection().prepare(
      `UPDATE sessions
       SET cli_title = ?,
           custom_name = CASE WHEN custom_name = ? THEN ? ELSE custom_name END,
           name_is_provisional = CASE WHEN custom_name = ? THEN 0 ELSE name_is_provisional END
       WHERE session_id = ? AND provider_session_id = ? AND cli_title IS ?`
    ).run(title, options.replacesName, title, options.replacesName, sessionId, providerSessionId, options.previous);
  },

  getSessionById(sessionId: string): SessionRow | null {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE session_id = ?
         ORDER BY updated_at DESC
         LIMIT 1`
      )
      .get(sessionId) as SessionRow | undefined;

    return normalizeSessionRow(row) ?? null;
  },

  /**
   * Projects and WebSocket summaries use this context to connect a paginated
   * fork to its parents without adding those parents to the page itself.
   * UNION deduplicates rows even if damaged metadata contains a cycle. Stop
   * at archived, missing, cross-project or cross-provider parents.
   */
  getForkAncestors(sessionId: string): SessionForkAncestor[] {
    const rows = getConnection().prepare(
      `WITH RECURSIVE fork_ancestors AS (
         SELECT * FROM sessions WHERE session_id = ? AND isArchived = 0
         UNION
         SELECT parent.* FROM sessions AS parent
         JOIN fork_ancestors AS child
           ON parent.session_id = child.forked_from_session_id
          AND parent.project_path = child.project_path
          AND parent.provider = child.provider
         WHERE parent.isArchived = 0
       )
       SELECT ${SESSION_ROW_COLUMNS} FROM fork_ancestors WHERE session_id <> ?`
    ).all(sessionId, sessionId) as SessionRow[];

    return normalizeSessionRows(rows).map((row) => ({
      id: row.session_id,
      provider: row.provider as SessionForkAncestor['provider'],
      summary: row.custom_name || '',
      lastActivity: row.updated_at ?? row.created_at,
      forkedFromSessionId: row.forked_from_session_id,
    }));
  },

  /**
   * Resolves one session row through the provider-native id.
   *
   * The filesystem watcher only knows provider ids (they come from transcript
   * file names), so it uses this lookup to translate disk artifacts back to
   * the app-facing session row before broadcasting sidebar updates.
   */
  getSessionByProviderSessionId(providerSessionId: string): SessionRow | null {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE provider_session_id = ?
         ORDER BY updated_at DESC
         LIMIT 1`
      )
      .get(providerSessionId) as SessionRow | undefined;

    return normalizeSessionRow(row) ?? null;
  },

  /**
   * Finds the newest app-created session for a project that is still waiting
   * for its provider-native id to be recorded.
   *
   * Primary intention: OpenCode can expose a new session in its shared
   * `opencode.db` before the websocket runtime reports that same provider id
   * back to our app. At that moment the sidebar already has an optimistic
   * app-owned session row, but the watcher only knows the provider-native id.
   *
   * Without this lookup, the synchronizer would insert a second row keyed by
   * the provider id, then `assignProviderSessionId()` would merge it a moment
   * later. That eventually self-heals, but on slow networks the user can still
   * briefly see two sidebar sessions for the same conversation.
   *
   * This helper lets the synchronizer claim the pending app row first, so the
   * provider id is attached before any watcher-created row exists. The result
   * is simpler than frontend dedupe and keeps the race resolved at the source.
   */
  findLatestPendingAppSession(provider: string, projectPath: string): SessionRow | null {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPathForProvider(provider, projectPath);
    const row = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE provider = ?
           AND project_path = ?
           AND provider_session_id IS NULL
           AND isArchived = 0
         ORDER BY datetime(COALESCE(updated_at, created_at)) DESC, session_id DESC
         LIMIT 1`
      )
      .get(provider, normalizedProjectPath) as SessionRow | undefined;

    return normalizeSessionRow(row) ?? null;
  },

  getAllSessions(): SessionRow[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE isArchived = 0`
      )
      .all() as SessionRow[];

    return normalizeSessionRows(rows);
  },

  /**
   * Returns one globally ordered page of visible conversations.
   *
   * Pagination happens after archived sessions and sessions belonging to an
   * archived project have been excluded. This keeps the sidebar feed complete
   * and correctly ordered across projects instead of flattening only the
   * per-project slices already loaded by the client.
   */
  getRecentSessionsPage(limit: number, offset: number): RecentSessionsPage {
    const db = getConnection();
    const visibilityClause = `
      sessions.isArchived = 0
      AND (projects.isArchived IS NULL OR projects.isArchived = 0)
    `;
    const rows = db
      .prepare(
        `SELECT sessions.*
         FROM sessions
         LEFT JOIN projects ON projects.project_path = sessions.project_path
         WHERE ${visibilityClause}
         ORDER BY julianday(COALESCE(sessions.updated_at, sessions.created_at)) DESC,
                  sessions.session_id DESC
         LIMIT ? OFFSET ?`
      )
      .all(limit, offset) as SessionRow[];
    const countRow = db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM sessions
         LEFT JOIN projects ON projects.project_path = sessions.project_path
         WHERE ${visibilityClause}`
      )
      .get() as { count: number } | undefined;

    return {
      sessions: normalizeSessionRows(rows),
      total: Number(countRow?.count ?? 0),
    };
  },

  /**
   * Archived rows are intentionally queried separately so the caller can render
   * them in a dedicated view without reintroducing them into active session lists.
   */
  getArchivedSessions(): SessionRow[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE isArchived = 1
         ORDER BY datetime(COALESCE(updated_at, created_at)) DESC, session_id DESC`
      )
      .all() as SessionRow[];

    return normalizeSessionRows(rows);
  },

  getSessionsByProjectPath(projectPath: string): SessionRow[] {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE project_path = ?
           AND isArchived = 0`
      )
      .all(normalizedProjectPath) as SessionRow[];

    return normalizeSessionRows(rows);
  },

  /**
   * Permanent project deletion must see every session row for the path,
   * including archived ones, so their transcript files can be cleaned up.
   */
  getSessionsByProjectPathIncludingArchived(projectPath: string): SessionRow[] {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE project_path = ?`
      )
      .all(normalizedProjectPath) as SessionRow[];

    return normalizeSessionRows(rows);
  },

  getSessionsByProjectPathPage(projectPath: string, limit: number, offset: number): SessionRow[] {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE project_path = ?
           AND isArchived = 0
         ORDER BY datetime(COALESCE(updated_at, created_at)) DESC, session_id DESC
         LIMIT ? OFFSET ?`
      )
      .all(normalizedProjectPath, limit, offset) as SessionRow[];

    return normalizeSessionRows(rows);
  },

  countSessionsByProjectPath(projectPath: string): number {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    const row = db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM sessions
         WHERE project_path = ?
           AND isArchived = 0`
      )
      .get(normalizedProjectPath) as { count: number } | undefined;

    return Number(row?.count ?? 0);
  },

  /**
   * Counts the conversations started in CloudCLI, forks included, optionally
   * only those created after `since` (an ISO timestamp).
   *
   * A session found on disk carries the provider's id in both columns, and one
   * that never ran has no provider id yet, so neither is counted. Used by the
   * star prompt to tell how much this install is used.
   */
  countAppStartedSessions(since?: string): number {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT COUNT(*) AS count FROM sessions
         WHERE session_id <> provider_session_id
           AND (? IS NULL OR julianday(created_at) > julianday(?))`
      )
      .get(since ?? null, since ?? null) as { count: number };
    return row.count;
  },

  deleteSessionsByProjectPath(projectPath: string): void {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    db.prepare(`DELETE FROM sessions WHERE project_path = ?`).run(normalizedProjectPath);
  },

  getSessionName(sessionId: string, provider: string): string | null {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT custom_name
         FROM sessions
         WHERE session_id = ? AND provider = ?`
      )
      .get(sessionId, provider) as { custom_name: string | null } | undefined;

    return row?.custom_name ?? null;
  },

  /**
   * Soft-delete and restore both use the same flag update so callers keep the
   * row, metadata, and file path intact while toggling visibility.
   */
  updateSessionIsArchived(sessionId: string, isArchived: boolean): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET isArchived = ?
       WHERE session_id = ?`
    ).run(isArchived ? 1 : 0, sessionId);
  },

  deleteSessionById(sessionId: string): boolean {
    const db = getConnection();
    return db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId).changes > 0;
  },

  /** Used by the OpenCode synchronizer to remove indexed child sessions by their native id. */
  deleteSessionByProviderSessionId(providerSessionId: string, provider: string): boolean {
    const db = getConnection();
    return db
      .prepare('DELETE FROM sessions WHERE provider_session_id = ? AND provider = ?')
      .run(providerSessionId, provider).changes > 0;
  },

  /**
   * Lists every indexed session that claims a transcript file on disk.
   *
   * Only rows with a `jsonl_path` are returned, which deliberately excludes
   * app-created sessions still waiting for their first provider write and
   * OpenCode rows (whose transcripts all live inside one shared sqlite file).
   * Used by the session synchronizer to find rows whose transcript has been
   * deleted underneath the index.
   */
  getSessionsWithTranscriptPath(): Array<{ session_id: string; jsonl_path: string }> {
    const db = getConnection();
    return db
      .prepare(
        `SELECT session_id, jsonl_path
         FROM sessions
         WHERE jsonl_path IS NOT NULL AND jsonl_path <> ''`
      )
      .all() as Array<{ session_id: string; jsonl_path: string }>;
  },
};
