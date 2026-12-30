import type { Database } from 'better-sqlite3';

import {
  APP_CONFIG_TABLE_SCHEMA_SQL,
  LAST_SCANNED_AT_SQL,
  NOTIFICATION_CHANNEL_ENDPOINTS_TABLE_SCHEMA_SQL,
  PROJECTS_TABLE_SCHEMA_SQL,
  PROVIDER_MODELS_TABLE_SCHEMA_SQL,
  PUSH_SUBSCRIPTIONS_TABLE_SCHEMA_SQL,
  RECEIVED_PROMPTS_TABLE_SCHEMA_SQL,
  SESSION_DRAFTS_TABLE_SCHEMA_SQL,
  SUPERSEDED_PROVIDER_SESSIONS_TABLE_SCHEMA_SQL,
  SCHEDULED_MESSAGES_TABLE_SCHEMA_SQL,
  SESSIONS_TABLE_SCHEMA_SQL,
  SESSION_PINS_TABLE_SCHEMA_SQL,
  USER_PREFERENCES_TABLE_SCHEMA_SQL,
  USER_NOTIFICATION_PREFERENCES_TABLE_SCHEMA_SQL,
  VAPID_KEYS_TABLE_SCHEMA_SQL,
} from '@/modules/database/schema.js';

const SQLITE_UUID_SQL = `
lower(hex(randomblob(4))) || '-' ||
lower(hex(randomblob(2))) || '-' ||
lower(hex(randomblob(2))) || '-' ||
lower(hex(randomblob(2))) || '-' ||
lower(hex(randomblob(6)))
`;

type TableInfoRow = {
  name: string;
  pk: number;
};

const addColumnToTableIfNotExists = (
  db: Database,
  tableName: string,
  columnNames: string[],
  columnName: string,
  columnType: string
) => {
  if (!columnNames.includes(columnName)) {
    console.log(`Running migration: Adding ${columnName} column to ${tableName} table`);
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnType}`);
  }
};

const tableExists = (db: Database, tableName: string): boolean =>
  Boolean(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName)
  );

const getTableInfo = (db: Database, tableName: string): TableInfoRow[] =>
  db.prepare(`PRAGMA table_info(${tableName})`).all() as TableInfoRow[];

const migrateLegacySessionNames = (db: Database): void => {
  const hasLegacySessionNamesTable = tableExists(db, 'session_names');
  const hasSessionsTable = tableExists(db, 'sessions');

  if (!hasLegacySessionNamesTable) {
    return;
  }

  if (hasSessionsTable) {
    console.log('Running migration: Merging session_names into sessions');
    db.exec(`
      INSERT INTO sessions (session_id, provider, custom_name, created_at, updated_at)
      SELECT
        session_id,
        COALESCE(provider, 'claude'),
        custom_name,
        COALESCE(created_at, CURRENT_TIMESTAMP),
        COALESCE(updated_at, CURRENT_TIMESTAMP)
      FROM session_names
      WHERE true
      ON CONFLICT(session_id) DO UPDATE SET
        provider = excluded.provider,
        custom_name = COALESCE(excluded.custom_name, sessions.custom_name),
        created_at = COALESCE(sessions.created_at, excluded.created_at),
        updated_at = COALESCE(excluded.updated_at, sessions.updated_at)
    `);
    db.exec('DROP TABLE session_names');
    return;
  }

  console.log('Running migration: Renaming session_names table to sessions');
  db.exec('ALTER TABLE session_names RENAME TO sessions');
};

const migrateLegacyWorkspaceTableIntoProjects = (db: Database): void => {
  db.exec(PROJECTS_TABLE_SCHEMA_SQL);

  if (!tableExists(db, 'workspace_original_paths')) {
    return;
  }

  console.log('Running migration: Migrating workspace_original_paths data into projects');
  db.exec(`
    INSERT INTO projects (project_id, project_path, custom_project_name, isStarred, isArchived)
    SELECT
      CASE
        WHEN workspace_id IS NULL OR trim(workspace_id) = ''
        THEN ${SQLITE_UUID_SQL}
        ELSE workspace_id
      END,
      workspace_path,
      custom_workspace_name,
      COALESCE(isStarred, 0),
      0
    FROM workspace_original_paths
    WHERE workspace_path IS NOT NULL AND trim(workspace_path) <> ''
    ON CONFLICT(project_path) DO UPDATE SET
      custom_project_name = COALESCE(projects.custom_project_name, excluded.custom_project_name),
      isStarred = COALESCE(projects.isStarred, excluded.isStarred)
  `);
};

const rebuildProjectsTableWithPrimaryKeySchema = (db: Database): void => {
  const hasProjectsTable = tableExists(db, 'projects');
  if (!hasProjectsTable) {
    db.exec(PROJECTS_TABLE_SCHEMA_SQL);
    return;
  }

  const projectsTableInfo = getTableInfo(db, 'projects');
  const columnNames = projectsTableInfo.map((column) => column.name);
  const hasProjectIdPrimaryKey = projectsTableInfo.some(
    (column) => column.name === 'project_id' && column.pk === 1,
  );

  if (hasProjectIdPrimaryKey) {
    addColumnToTableIfNotExists(db, 'projects', columnNames, 'custom_project_name', 'TEXT DEFAULT NULL');
    addColumnToTableIfNotExists(db, 'projects', columnNames, 'isStarred', 'BOOLEAN DEFAULT 0');
    addColumnToTableIfNotExists(db, 'projects', columnNames, 'isArchived', 'BOOLEAN DEFAULT 0');
    db.exec(`
      UPDATE projects
      SET project_id = ${SQLITE_UUID_SQL}
      WHERE project_id IS NULL OR trim(project_id) = ''
    `);
    return;
  }

  console.log('Running migration: Rebuilding projects table to enforce project_id primary key');

  const projectPathExpression = columnNames.includes('project_path')
    ? 'project_path'
    : columnNames.includes('workspace_path')
      ? 'workspace_path'
      : 'NULL';

  const customProjectNameExpression = columnNames.includes('custom_project_name')
    ? 'custom_project_name'
    : columnNames.includes('custom_workspace_name')
      ? 'custom_workspace_name'
      : 'NULL';

  const isStarredExpression = columnNames.includes('isStarred') ? 'COALESCE(isStarred, 0)' : '0';

  const isArchivedExpression = columnNames.includes('isArchived') ? 'COALESCE(isArchived, 0)' : '0';

  const projectIdExpression = columnNames.includes('project_id')
    ? `CASE
         WHEN project_id IS NULL OR trim(project_id) = ''
         THEN ${SQLITE_UUID_SQL}
         ELSE project_id
       END`
    : SQLITE_UUID_SQL;

  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN TRANSACTION');
    db.exec('DROP TABLE IF EXISTS projects__new');
    db.exec(`
      CREATE TABLE projects__new (
        project_id TEXT PRIMARY KEY NOT NULL,
        project_path TEXT NOT NULL UNIQUE,
        custom_project_name TEXT DEFAULT NULL,
        isStarred BOOLEAN DEFAULT 0,
        isArchived BOOLEAN DEFAULT 0
      )
    `);
    db.exec(`
      WITH source_rows AS (
        SELECT
          ${projectPathExpression} AS project_path,
          ${customProjectNameExpression} AS custom_project_name,
          ${isStarredExpression} AS isStarred,
          ${isArchivedExpression} AS isArchived,
          ${projectIdExpression} AS candidate_project_id,
          rowid AS source_rowid
        FROM projects
        WHERE ${projectPathExpression} IS NOT NULL AND trim(${projectPathExpression}) <> ''
      ),
      deduped_paths AS (
        SELECT
          project_path,
          custom_project_name,
          isStarred,
          isArchived,
          candidate_project_id,
          source_rowid,
          ROW_NUMBER() OVER (PARTITION BY project_path ORDER BY source_rowid) AS project_path_rank
        FROM source_rows
      ),
      prepared_rows AS (
        SELECT
          CASE
            WHEN ROW_NUMBER() OVER (PARTITION BY candidate_project_id ORDER BY source_rowid) = 1
            THEN candidate_project_id
            ELSE ${SQLITE_UUID_SQL}
          END AS project_id,
          project_path,
          custom_project_name,
          isStarred,
          isArchived
        FROM deduped_paths
        WHERE project_path_rank = 1
      )
      INSERT INTO projects__new (
        project_id,
        project_path,
        custom_project_name,
        isStarred,
        isArchived
      )
      SELECT
        project_id,
        project_path,
        custom_project_name,
        isStarred,
        isArchived
      FROM prepared_rows
    `);
    db.exec('DROP TABLE projects');
    db.exec('ALTER TABLE projects__new RENAME TO projects');
    db.exec('COMMIT');
  } catch (migrationError) {
    db.exec('ROLLBACK');
    throw migrationError;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
};

const rebuildSessionsTableWithProjectSchema = (db: Database): void => {
  const hasSessions = tableExists(db, 'sessions');
  if (!hasSessions) {
    db.exec(SESSIONS_TABLE_SCHEMA_SQL);
    return;
  }

  const sessionsTableInfo = getTableInfo(db, 'sessions');
  const columnNames = sessionsTableInfo.map((column) => column.name);
  const primaryKeyColumns = sessionsTableInfo
    .filter((column) => column.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((column) => column.name);

  const shouldRebuild =
    !columnNames.includes('project_path') ||
    primaryKeyColumns.length !== 1 ||
    primaryKeyColumns[0] !== 'session_id' ||
    !columnNames.includes('provider');

  if (!shouldRebuild) {
    addColumnToTableIfNotExists(db, 'sessions', columnNames, 'jsonl_path', 'TEXT');
    addColumnToTableIfNotExists(db, 'sessions', columnNames, 'isArchived', 'BOOLEAN DEFAULT 0');
    addColumnToTableIfNotExists(db, 'sessions', columnNames, 'created_at', 'DATETIME');
    addColumnToTableIfNotExists(db, 'sessions', columnNames, 'updated_at', 'DATETIME');
    db.exec('UPDATE sessions SET isArchived = COALESCE(isArchived, 0)');
    db.exec('UPDATE sessions SET created_at = COALESCE(created_at, CURRENT_TIMESTAMP)');
    db.exec('UPDATE sessions SET updated_at = COALESCE(updated_at, CURRENT_TIMESTAMP)');
    return;
  }

  console.log('Running migration: Rebuilding sessions table to project-based schema');

  const projectPathExpression = columnNames.includes('project_path')
    ? 'project_path'
    : columnNames.includes('workspace_path')
      ? 'workspace_path'
      : 'NULL';

  const providerExpression = columnNames.includes('provider')
    ? "COALESCE(provider, 'claude')"
    : "'claude'";

  const customNameExpression = columnNames.includes('custom_name')
    ? 'custom_name'
    : 'NULL';

  const jsonlPathExpression = columnNames.includes('jsonl_path')
    ? 'jsonl_path'
    : 'NULL';

  const isArchivedExpression = columnNames.includes('isArchived')
    ? 'COALESCE(isArchived, 0)'
    : '0';

  const createdAtExpression = columnNames.includes('created_at')
    ? 'COALESCE(created_at, CURRENT_TIMESTAMP)'
    : 'CURRENT_TIMESTAMP';

  const updatedAtExpression = columnNames.includes('updated_at')
    ? 'COALESCE(updated_at, CURRENT_TIMESTAMP)'
    : 'CURRENT_TIMESTAMP';

  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN TRANSACTION');
    db.exec('DROP TABLE IF EXISTS sessions__new');
    db.exec(`
      CREATE TABLE sessions__new (
        session_id TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'claude',
        custom_name TEXT,
        project_path TEXT,
        jsonl_path TEXT,
        isArchived BOOLEAN DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (session_id),
        FOREIGN KEY (project_path) REFERENCES projects(project_path)
        ON DELETE SET NULL
        ON UPDATE CASCADE
      )
    `);
    db.exec(`
      WITH source_rows AS (
        SELECT
          session_id,
          ${providerExpression} AS provider,
          ${customNameExpression} AS custom_name,
          ${projectPathExpression} AS project_path,
          ${jsonlPathExpression} AS jsonl_path,
          ${isArchivedExpression} AS isArchived,
          ${createdAtExpression} AS created_at,
          ${updatedAtExpression} AS updated_at,
          rowid AS source_rowid
        FROM sessions
        WHERE session_id IS NOT NULL AND trim(session_id) <> ''
      ),
      ranked_rows AS (
        SELECT
          session_id,
          provider,
          custom_name,
          project_path,
          jsonl_path,
          isArchived,
          created_at,
          updated_at,
          ROW_NUMBER() OVER (
            PARTITION BY session_id
            ORDER BY datetime(COALESCE(updated_at, created_at)) DESC, source_rowid DESC
          ) AS session_rank
        FROM source_rows
      )
      INSERT INTO sessions__new (
        session_id,
        provider,
        custom_name,
        project_path,
        jsonl_path,
        isArchived,
        created_at,
        updated_at
      )
      SELECT
        session_id,
        provider,
        custom_name,
        project_path,
        jsonl_path,
        isArchived,
        created_at,
        updated_at
      FROM ranked_rows
      WHERE session_rank = 1
    `);
    db.exec('DROP TABLE sessions');
    db.exec('ALTER TABLE sessions__new RENAME TO sessions');
    db.exec('COMMIT');
  } catch (migrationError) {
    db.exec('ROLLBACK');
    throw migrationError;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
};

/**
 * Adds the `provider_session_id` mapping column used by the session gateway.
 *
 * Rows that existed before this migration were always keyed directly by the
 * provider-native session id, so backfilling `provider_session_id` with
 * `session_id` keeps every legacy row resolvable through the new mapping.
 */
const addProviderSessionIdMapping = (db: Database): void => {
  const sessionsTableInfo = getTableInfo(db, 'sessions');
  const columnNames = sessionsTableInfo.map((column) => column.name);

  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'provider_session_id', 'TEXT');
  db.exec(`
    UPDATE sessions
    SET provider_session_id = session_id
    WHERE provider_session_id IS NULL
  `);
};

/**
 * Adds the `forked_from_session_id` column recording where a branched session
 * came from.
 *
 * Nothing is backfilled: a session that predates forking was not forked.
 */
/**
 * Adds the transcript path to the superseded-session record.
 *
 * Only rows written before this column existed lack it, and there is nothing
 * to backfill from — the session stopped pointing at that file when the row
 * was created — so they keep a NULL and the delete path skips them.
 */
const addSupersededTranscriptPathColumn = (db: Database): void => {
  const columnNames = getTableInfo(db, 'superseded_provider_sessions').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'superseded_provider_sessions', columnNames, 'jsonl_path', 'TEXT');
};

/**
 * Adds the reason a session left a provider session behind.
 *
 * Every row written before clearing context existed came from an edit, which
 * is what the column defaults to.
 */
const addSupersededReasonColumn = (db: Database): void => {
  const columnNames = getTableInfo(db, 'superseded_provider_sessions').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'superseded_provider_sessions', columnNames, 'reason', "TEXT NOT NULL DEFAULT 'edit'");
};

const addForkedFromSessionIdColumn = (db: Database): void => {
  const columnNames = getTableInfo(db, 'sessions').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'forked_from_session_id', 'TEXT');
};

/**
 * Adds the `model` column that records which model each session runs with.
 *
 * Left NULL for pre-existing rows on purpose: the model resolver falls back to
 * the provider-native lookup for sessions the app has never sent on, so a
 * backfilled guess would only mask the real value.
 */
const addSessionModelColumn = (db: Database): void => {
  const sessionsTableInfo = getTableInfo(db, 'sessions');
  const columnNames = sessionsTableInfo.map((column) => column.name);

  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'model', 'TEXT');
};

/**
 * Adds the `effort` column that records a session's reasoning-effort choice.
 *
 * Existing rows stay NULL so clients can continue falling back to their
 * per-provider preference until the user selects an effort or sends a turn.
 */
const addSessionEffortColumn = (db: Database): void => {
  const sessionsTableInfo = getTableInfo(db, 'sessions');
  const columnNames = sessionsTableInfo.map((column) => column.name);

  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'effort', 'TEXT');
};

/**
 * Lets the provider-model table hold Antigravity's custom models.
 *
 * SQLite cannot change a CHECK constraint, so a table created before Antigravity
 * is rebuilt once from the current schema. Rows keep their ids, and ids of
 * deleted rows stay reserved, also when the table is empty.
 */
const ensureAntigravityProviderModelsConstraint = (db: Database): void => {
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'provider_models'")
    .get() as { sql: string } | undefined;
  if (!table || table.sql.includes("'antigravity'")) {
    return;
  }

  console.log('Running migration: Adding Antigravity provider model support');
  const columns = getTableInfo(db, 'provider_models').map((column) => column.name).join(', ');
  db.transaction(() => {
    const sequence = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'provider_models'")
      .get() as { seq: number } | undefined;
    db.exec('ALTER TABLE provider_models RENAME TO provider_models__old');
    db.exec(PROVIDER_MODELS_TABLE_SCHEMA_SQL);
    db.exec(`INSERT INTO provider_models (${columns}) SELECT ${columns} FROM provider_models__old`);
    db.exec('DROP TABLE provider_models__old');
    if (sequence) {
      db.prepare("DELETE FROM sqlite_sequence WHERE name = 'provider_models'").run();
      db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('provider_models', ?)").run(sequence.seq);
    }
  })();
};

/**
 * Adds the `permission_mode` column that records a session's permission mode.
 *
 * Existing rows stay NULL; the composer then falls back to the mode it kept in
 * browser storage for that session before this column existed.
 */
const addSessionPermissionModeColumn = (db: Database): void => {
  const sessionsTableInfo = getTableInfo(db, 'sessions');
  const columnNames = sessionsTableInfo.map((column) => column.name);

  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'permission_mode', 'TEXT');
};

/**
 * Adds the `name_is_provisional` column that marks a session name as the
 * placeholder made from the first message.
 *
 * Existing rows get 0, so sessions named before this column existed keep the
 * name they have.
 */
const addSessionNameIsProvisionalColumn = (db: Database): void => {
  const sessionsTableInfo = getTableInfo(db, 'sessions');
  const columnNames = sessionsTableInfo.map((column) => column.name);

  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'name_is_provisional', 'BOOLEAN DEFAULT 0');
};

/**
 * Adds the `cli_title` column that holds the last title a session was given
 * with the provider CLI's /rename.
 *
 * Existing rows get NULL: nobody has looked for that title yet, so the first
 * one found may be older than the name the session has now.
 */
const addSessionCliTitleColumn = (db: Database): void => {
  const sessionsTableInfo = getTableInfo(db, 'sessions');
  const columnNames = sessionsTableInfo.map((column) => column.name);

  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'cli_title', 'TEXT');
};

/**
 * Adds the reasoning-effort metadata columns to the custom-model library.
 *
 * Existing rows stay NULL on purpose: no effort levels were ever declared for
 * them, and a guessed list could offer levels the model rejects. Those models
 * keep hiding the composer's Reasoning section until the user declares levels.
 */
const addProviderModelEffortColumns = (db: Database): void => {
  const columnNames = getTableInfo(db, 'provider_models').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'provider_models', columnNames, 'effort_values', 'TEXT DEFAULT NULL');
  addColumnToTableIfNotExists(db, 'provider_models', columnNames, 'effort_default', 'TEXT DEFAULT NULL');
};

const ensureProjectsForSessionPaths = (db: Database): void => {
  if (!tableExists(db, 'sessions')) {
    return;
  }

  db.exec(`
    INSERT INTO projects (project_id, project_path, custom_project_name, isStarred, isArchived)
    SELECT
      ${SQLITE_UUID_SQL},
      project_path,
      NULL,
      0,
      0
    FROM sessions
    WHERE project_path IS NOT NULL AND trim(project_path) <> ''
    ON CONFLICT(project_path) DO NOTHING
  `);
};

/**
 * Folds projects that differ only in the case of their Windows drive letter.
 *
 * `a:\work` and `A:\work` are the same directory on Windows, but `projects`
 * keys on the raw string, so both spellings produced two rows. The second one
 * looked like a brand-new, empty project sitting next to the real one, and its
 * sessions were split across the pair. `normalizeProjectPath` now uppercases
 * the drive letter, which stops new duplicates; this migration merges the ones
 * already on disk.
 *
 * Order matters, and it is chosen to hold whether or not `PRAGMA foreign_keys`
 * is on. `sessions.project_path` references `projects.project_path` with
 * `ON DELETE SET NULL` and `ON UPDATE CASCADE`:
 *
 * - merging into an existing row: move the sessions first, then delete the
 *   lowercase row. Deleting first would null out the very sessions to be kept.
 * - renaming a row with no counterpart: rename the project first, so the
 *   sessions never point at a parent that does not exist yet.
 */
const mergeProjectsDifferingOnlyByDriveLetterCase = (db: Database): void => {
  if (!tableExists(db, 'projects')) {
    return;
  }

  // GLOB is case-sensitive in SQLite, unlike LIKE - only lowercase drive
  // letters are candidates, and an already-uppercase path is left untouched.
  const lowercaseDriveProjects = db
    .prepare("SELECT project_id, project_path FROM projects WHERE project_path GLOB '[a-z]:*'")
    .all() as { project_id: string; project_path: string }[];

  if (lowercaseDriveProjects.length === 0) {
    return;
  }

  const findProjectByPath = db.prepare('SELECT project_id FROM projects WHERE project_path = ?');
  const inheritStar = db.prepare(
    'UPDATE projects SET isStarred = 1 WHERE project_path = ? AND isStarred = 0',
  );
  const inheritName = db.prepare(`
    UPDATE projects
    SET custom_project_name = ?
    WHERE project_path = ? AND (custom_project_name IS NULL OR trim(custom_project_name) = '')
  `);
  const inheritActive = db.prepare(
    'UPDATE projects SET isArchived = 0 WHERE project_path = ? AND isArchived = 1',
  );
  // Prepared lazily: better-sqlite3 resolves table names at prepare time, so
  // preparing this against a database without a sessions table would throw
  // before the guard below could skip it.
  const moveSessions = tableExists(db, 'sessions')
    ? db.prepare('UPDATE sessions SET project_path = ? WHERE project_path = ?')
    : null;
  const renameProject = db.prepare(
    'UPDATE projects SET project_path = ? WHERE project_id = ?',
  );
  const dropProject = db.prepare('DELETE FROM projects WHERE project_id = ?');
  const readProject = db.prepare(
    'SELECT custom_project_name, isStarred, isArchived FROM projects WHERE project_id = ?',
  );

  const merge = db.transaction(() => {
    for (const duplicate of lowercaseDriveProjects) {
      const uppercasePath = `${duplicate.project_path[0].toUpperCase()}${duplicate.project_path.slice(1)}`;
      const counterpart = findProjectByPath.get(uppercasePath) as { project_id: string } | undefined;

      if (!counterpart) {
        renameProject.run(uppercasePath, duplicate.project_id);
        moveSessions?.run(uppercasePath, duplicate.project_path);
        continue;
      }

      const losing = readProject.get(duplicate.project_id) as
        | { custom_project_name: string | null; isStarred: number; isArchived: number }
        | undefined;

      moveSessions?.run(uppercasePath, duplicate.project_path);

      // A star or a custom name set on the duplicate would otherwise be lost.
      if (losing?.isStarred) {
        inheritStar.run(uppercasePath);
      }
      if (losing?.custom_project_name && losing.custom_project_name.trim() !== '') {
        inheritName.run(losing.custom_project_name, uppercasePath);
      }
      // Being archived must not survive the merge when the duplicate was the
      // one in use: the surviving row keeps every session, and archiving it
      // would take a project the user works in out of the list.
      if (losing && !losing.isArchived) {
        inheritActive.run(uppercasePath);
      }

      dropProject.run(duplicate.project_id);
    }
  });

  console.log(
    `Running migration: Normalizing ${lowercaseDriveProjects.length} project path(s) with a lowercase drive letter`,
  );

  // The order above holds as long as `sessions.project_path` cascades on
  // update. A database from an older schema may reference `projects` without
  // `ON UPDATE CASCADE`, and there SQLite refuses the rename outright while
  // foreign keys are on - the sessions would be left pointing at a parent that
  // no longer exists. Rebuilding that table here would be a heavier operation
  // than the migration itself, so the constraint is lifted for the length of
  // the merge, which moves the sessions over by hand anyway.
  //
  // The pragma has to be set outside the transaction: inside one it is a
  // no-op, and the merge below is a transaction.
  const cascades = !tableExists(db, 'sessions') || sessionsCascadeOnUpdate(db);
  const foreignKeysWereOn = Boolean(db.pragma('foreign_keys', { simple: true }));
  const mustLift = !cascades && foreignKeysWereOn;

  if (mustLift) {
    console.log('  (legacy sessions schema without ON UPDATE CASCADE - foreign keys lifted for the merge)');
    db.exec('PRAGMA foreign_keys = OFF');
  }

  try {
    merge();
  } finally {
    if (mustLift) {
      db.exec('PRAGMA foreign_keys = ON');
    }
  }
};

/**
 * Whether `sessions.project_path` follows a renamed project on its own.
 *
 * `PRAGMA foreign_key_list` reports one row per foreign key, with the action
 * SQLite takes when the referenced key changes. Anything other than `CASCADE`
 * means a rename of `projects.project_path` is refused rather than followed.
 */
const sessionsCascadeOnUpdate = (db: Database): boolean => {
  try {
    const keys = db.prepare('PRAGMA foreign_key_list(sessions)').all() as {
      table: string;
      to: string | null;
      on_update: string;
    }[];

    const toProjects = keys.filter((key) => key.table === 'projects');
    if (toProjects.length === 0) {
      // No constraint at all: nothing can refuse the rename.
      return true;
    }

    return toProjects.every((key) => String(key.on_update).toUpperCase() === 'CASCADE');
  } catch {
    // An unreadable pragma is not a reason to skip the migration; the merge
    // moves the sessions itself either way.
    return true;
  }
};

export const runMigrations = (db: Database) => {
  try {
    const usersTableInfo = db.prepare('PRAGMA table_info(users)').all() as { name: string }[];
    const userColumnNames = usersTableInfo.map((column) => column.name);

    addColumnToTableIfNotExists(db, 'users', userColumnNames, 'git_name', 'TEXT');
    addColumnToTableIfNotExists(db, 'users', userColumnNames, 'git_email', 'TEXT');
    addColumnToTableIfNotExists(
      db,
      'users',
      userColumnNames,
      'has_completed_onboarding',
      'BOOLEAN DEFAULT 0'
    );

    db.exec(APP_CONFIG_TABLE_SCHEMA_SQL);
    db.exec(USER_NOTIFICATION_PREFERENCES_TABLE_SCHEMA_SQL);
    db.exec(VAPID_KEYS_TABLE_SCHEMA_SQL);
    db.exec(PUSH_SUBSCRIPTIONS_TABLE_SCHEMA_SQL);
    db.exec('CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user_id ON push_subscriptions(user_id)');
    db.exec(NOTIFICATION_CHANNEL_ENDPOINTS_TABLE_SCHEMA_SQL);
    db.exec('CREATE INDEX IF NOT EXISTS idx_notification_channel_endpoints_user_channel ON notification_channel_endpoints(user_id, channel)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_notification_channel_endpoints_enabled ON notification_channel_endpoints(enabled)');
    db.exec(PROVIDER_MODELS_TABLE_SCHEMA_SQL);
    // Before the rebuild, which copies the columns the old table has.
    addProviderModelEffortColumns(db);
    ensureAntigravityProviderModelsConstraint(db);
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_provider_models_provider_order
      ON provider_models(provider, sort_order, id)
    `);
    db.exec(USER_PREFERENCES_TABLE_SCHEMA_SQL);
    db.exec(SESSION_DRAFTS_TABLE_SCHEMA_SQL);
    db.exec(SUPERSEDED_PROVIDER_SESSIONS_TABLE_SCHEMA_SQL);
    db.exec(RECEIVED_PROMPTS_TABLE_SCHEMA_SQL);
    addSupersededTranscriptPathColumn(db);
    addSupersededReasonColumn(db);

    db.exec(PROJECTS_TABLE_SCHEMA_SQL);
    rebuildProjectsTableWithPrimaryKeySchema(db);

    migrateLegacyWorkspaceTableIntoProjects(db);
    rebuildSessionsTableWithProjectSchema(db);
    migrateLegacySessionNames(db);
    addProviderSessionIdMapping(db);
    addSessionModelColumn(db);
    addSessionEffortColumn(db);
    addSessionPermissionModeColumn(db);
    addSessionNameIsProvisionalColumn(db);
    addSessionCliTitleColumn(db);
    addForkedFromSessionIdColumn(db);
    // Create after legacy session-table repairs so the foreign key names the canonical app id.
    db.exec(SESSION_PINS_TABLE_SCHEMA_SQL);
    ensureProjectsForSessionPaths(db);
    mergeProjectsDifferingOnlyByDriveLetterCase(db);
    db.exec(SCHEDULED_MESSAGES_TABLE_SCHEMA_SQL);

    db.exec('CREATE INDEX IF NOT EXISTS idx_session_ids_lookup ON sessions(session_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_provider_session_id ON sessions(provider_session_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_project_path ON sessions(project_path)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_forked_from ON sessions(forked_from_session_id)');
    // The due-message poll runs on a timer; without this it table-scans.
    db.exec('CREATE INDEX IF NOT EXISTS idx_scheduled_messages_due ON scheduled_messages(status, scheduled_for)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_scheduled_messages_session ON scheduled_messages(session_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_is_archived ON sessions(isArchived)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_projects_is_starred ON projects(isStarred)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_projects_is_archived ON projects(isArchived)');

    db.exec('DROP INDEX IF EXISTS idx_session_names_lookup');
    db.exec('DROP INDEX IF EXISTS idx_sessions_workspace_path');
    db.exec('DROP INDEX IF EXISTS idx_workspace_original_paths_is_starred');
    db.exec('DROP INDEX IF EXISTS idx_workspace_original_paths_workspace_id');

    if (tableExists(db, 'workspace_original_paths')) {
      console.log('Running migration: Dropping legacy workspace_original_paths table');
      db.exec('DROP TABLE workspace_original_paths');
    }

    db.exec(LAST_SCANNED_AT_SQL);
    console.log('Database migrations completed successfully');
  } catch (error: any) {
    console.error('Error running migrations:', error.message);
    throw error;
  }
};
