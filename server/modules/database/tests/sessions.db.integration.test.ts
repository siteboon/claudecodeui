import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { projectsDb } from '@/modules/database/repositories/projects.db.js';
import { sessionsDb } from '@/modules/database/repositories/sessions.db.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'sessions-db-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('session archive queries hide archived rows from active project views', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('session-active', 'claude', '/workspace/demo-project', 'Active Session');
    sessionsDb.createSession('session-archived', 'claude', '/workspace/demo-project', 'Archived Session');
    sessionsDb.updateSessionIsArchived('session-archived', true);

    const activeSessions = sessionsDb.getAllSessions();
    const archivedSessions = sessionsDb.getArchivedSessions();
    const activeProjectSessions = sessionsDb.getSessionsByProjectPath('/workspace/demo-project');
    const allProjectSessions = sessionsDb.getSessionsByProjectPathIncludingArchived('/workspace/demo-project');

    assert.deepEqual(activeSessions.map((session) => session.session_id), ['session-active']);
    assert.deepEqual(archivedSessions.map((session) => session.session_id), ['session-archived']);
    assert.deepEqual(activeProjectSessions.map((session) => session.session_id), ['session-active']);
    assert.deepEqual(
      allProjectSessions.map((session) => session.session_id).sort(),
      ['session-active', 'session-archived'],
    );
    assert.equal(sessionsDb.countSessionsByProjectPath('/workspace/demo-project'), 1);
  });
});

test('createSession reactivates archived rows when the session becomes active again', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('session-reused', 'claude', '/workspace/demo-project', 'First Name');
    sessionsDb.updateSessionIsArchived('session-reused', true);

    sessionsDb.createSession('session-reused', 'claude', '/workspace/demo-project', 'Updated Name');

    const activeSessions = sessionsDb.getAllSessions();
    const archivedSessions = sessionsDb.getArchivedSessions();
    const restoredSession = sessionsDb.getSessionById('session-reused');

    assert.equal(activeSessions.length, 1);
    assert.equal(activeSessions[0]?.session_id, 'session-reused');
    assert.equal(activeSessions[0]?.custom_name, 'Updated Name');
    assert.equal(archivedSessions.length, 0);
    assert.equal(restoredSession?.isArchived, 0);
  });
});

test("createSession leaves an archived row archived when the transcript has not changed", async () => {
  await withIsolatedDatabase(() => {
    const createdAt = "2026-07-18T09:00:00.000Z";
    const updatedAt = "2026-07-18T10:00:00.000Z";
    const jsonlPath = "/transcripts/session-untouched.jsonl";

    sessionsDb.createSession("session-untouched", "claude", "/workspace/demo-project", "A Name", createdAt, updatedAt, jsonlPath);
    sessionsDb.updateSessionIsArchived("session-untouched", true);

    // A full rescan re-indexes every transcript created since the last scan,
    // changed or not, and hands over the timestamps the file still carries.
    sessionsDb.createSession("session-untouched", "claude", "/workspace/demo-project", "A Name", createdAt, updatedAt, jsonlPath);

    assert.equal(sessionsDb.getSessionById("session-untouched")?.isArchived, 1);
    assert.equal(sessionsDb.getArchivedSessions().length, 1);
    assert.equal(sessionsDb.getAllSessions().length, 0);

    // Actually writing to the session again still brings it back.
    sessionsDb.createSession("session-untouched", "claude", "/workspace/demo-project", "A Name", createdAt, "2026-07-18T11:00:00.000Z", jsonlPath);

    assert.equal(sessionsDb.getSessionById("session-untouched")?.isArchived, 0);
  });
});

test("the upsert path counts an omitted timestamp as activity", async () => {
  await withIsolatedDatabase(() => {
    // An app-created row carries no provider id, so indexing it takes the
    // INSERT ... ON CONFLICT branch rather than the UPDATE above. Its
    // updated_at is CURRENT_TIMESTAMP, which resolves to whole seconds, so a
    // call in the same second is not *newer* -- the omitted timestamp itself
    // has to be what reactivates the row.
    sessionsDb.createAppSession("session-legacy", "claude", "/workspace/demo-project");
    sessionsDb.updateSessionIsArchived("session-legacy", true);

    sessionsDb.createSession("session-legacy", "claude", "/workspace/demo-project", "Indexed Name");

    assert.equal(sessionsDb.getSessionById("session-legacy")?.isArchived, 0);
  });
});

test("the upsert path leaves an archived row alone for a transcript older than it", async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession("session-stale", "claude", "/workspace/demo-project");
    sessionsDb.updateSessionIsArchived("session-stale", true);

    sessionsDb.createSession("session-stale", "claude", "/workspace/demo-project", "Indexed Name", "2026-07-18T09:00:00.000Z", "2026-07-18T10:00:00.000Z", "/transcripts/session-stale.jsonl");

    assert.equal(sessionsDb.getSessionById("session-stale")?.isArchived, 1);
  });
});


test('repository reads normalize SQLite UTC timestamps to ISO strings', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('session-timezone', 'claude', '/workspace/demo-project');

    const row = sessionsDb.getSessionById('session-timezone');
    assert.ok(row?.created_at.endsWith('Z'));
    assert.ok(row?.updated_at.endsWith('Z'));
    assert.match(row?.created_at ?? '', /^\d{4}-\d{2}-\d{2}T/);
    assert.match(row?.updated_at ?? '', /^\d{4}-\d{2}-\d{2}T/);
  });
});

test('recent sessions are globally ordered, paginated, and limited to visible conversations', async () => {
  await withIsolatedDatabase(() => {
    const fixtures: Array<Parameters<typeof sessionsDb.createSession>> = [
      ['session-oldest', 'claude', '/workspace/project-a', 'Oldest', '2026-07-18T09:00:00.000Z', '2026-07-18T10:00:00.000Z'],
      ['session-newest', 'codex', '/workspace/project-b', 'Newest', '2026-07-18T11:00:00.000Z', '2026-07-18T12:00:00.900Z'],
      ['session-same-second', 'claude', '/workspace/project-a', 'Same second, slightly older', '2026-07-18T12:00:00.000Z', '2026-07-18T12:00:00.100Z'],
      ['session-middle', 'claude', '/workspace/project-a', 'Middle', '2026-07-18T10:00:00.000Z', '2026-07-18T11:00:00.000Z'],
      ['session-archived', 'claude', '/workspace/project-a', 'Archived session', '2026-07-18T13:00:00.000Z', '2026-07-18T13:00:00.000Z'],
      ['session-hidden-project', 'claude', '/workspace/project-hidden', 'Archived project session', '2026-07-18T14:00:00.000Z', '2026-07-18T14:00:00.000Z'],
    ];
    fixtures.forEach((fixture) => sessionsDb.createSession(...fixture));

    sessionsDb.updateSessionIsArchived('session-archived', true);
    projectsDb.updateProjectIsArchived('/workspace/project-hidden', true);

    const firstPage = sessionsDb.getRecentSessionsPage(2, 0);
    const secondPage = sessionsDb.getRecentSessionsPage(2, 2);

    assert.equal(firstPage.total, 4);
    assert.deepEqual(
      firstPage.sessions.map((session) => session.session_id),
      ['session-newest', 'session-same-second'],
    );
    assert.equal(secondPage.total, 4);
    assert.deepEqual(
      secondPage.sessions.map((session) => session.session_id),
      ['session-middle', 'session-oldest'],
    );
  });
});

test('recent feed revision follows committed membership and order changes', async () => {
  await withIsolatedDatabase(() => {
    const firstProject = '/workspace/first-project';
    const secondProject = '/workspace/second-project';
    const firstTime = '2026-09-22T09:00:00.000Z';
    const secondTime = '2026-09-22T10:00:00.000Z';
    sessionsDb.createSession('older', 'claude', firstProject, 'Older', firstTime, firstTime);
    sessionsDb.createSession('newer', 'codex', secondProject, 'Newer', secondTime, secondTime);

    const before = sessionsDb.getRecentSessionsPage(1, 0);
    const beforeTail = sessionsDb.getRecentSessionsPage(1, 1);
    assert.equal(before.revision, beforeTail.revision);
    assert.equal(before.sessions[0]?.session_id, 'newer');

    sessionsDb.createSession('newer', 'codex', secondProject, 'Newer', secondTime, secondTime);
    sessionsDb.setSessionModel('newer', 'model');
    assert.equal(sessionsDb.getRecentSessionsPage(1, 0).revision, before.revision);

    sessionsDb.updateSessionIsArchived('newer', true);
    sessionsDb.createSession('replacement', 'codex', secondProject, 'Replacement', secondTime, secondTime);
    const replaced = sessionsDb.getRecentSessionsPage(1, 0);
    assert.equal(replaced.total, before.total);
    assert.equal(replaced.sessions[0]?.session_id, 'replacement');
    assert.ok(replaced.revision > before.revision);

    sessionsDb.createSession('older', 'claude', firstProject, 'Older', firstTime, '2026-09-22T11:00:00.000Z');
    const reordered = sessionsDb.getRecentSessionsPage(1, 0);
    assert.equal(reordered.sessions[0]?.session_id, 'older');
    assert.ok(reordered.revision > replaced.revision);

    projectsDb.updateProjectIsArchived(firstProject, true);
    const hidden = sessionsDb.getRecentSessionsPage(1, 0);
    assert.equal(hidden.total, 1);
    assert.equal(hidden.sessions[0]?.session_id, 'replacement');
    assert.ok(hidden.revision > reordered.revision);

    assert.throws(getConnection().transaction(() => {
      projectsDb.updateProjectIsArchived(firstProject, false);
      assert.ok(sessionsDb.getRecentSessionsPage(1, 0).revision > hidden.revision);
      throw new Error('rollback project restore');
    }), /rollback project restore/);
    assert.deepEqual(sessionsDb.getRecentSessionsPage(1, 0), hidden);
  });
});

test('getLatestProjectSelection reads the newest session of that provider in the project', async () => {
  await withIsolatedDatabase(() => {
    const project = '/workspace/demo-project';
    sessionsDb.createSession('session-old', 'claude', project, 'Old', '2026-07-18T09:00:00.000Z', '2026-07-18T09:00:00.000Z');
    sessionsDb.createSession('session-new', 'claude', project, 'New', '2026-07-18T10:00:00.000Z', '2026-07-18T10:00:00.000Z');
    sessionsDb.createSession('session-codex', 'codex', project, 'Codex', '2026-07-18T11:00:00.000Z', '2026-07-18T11:00:00.000Z');
    sessionsDb.createSession('session-other', 'claude', '/workspace/other', 'Other', '2026-07-18T12:00:00.000Z', '2026-07-18T12:00:00.000Z');
    sessionsDb.setSessionModel('session-old', 'sonnet');
    sessionsDb.setSessionModel('session-new', 'opus');
    sessionsDb.setSessionEffort('session-new', 'high');
    sessionsDb.setSessionPermissionMode('session-new', 'acceptEdits');
    sessionsDb.setSessionModel('session-codex', 'gpt-5.4');
    sessionsDb.setSessionModel('session-other', 'haiku');

    assert.deepEqual({ ...sessionsDb.getLatestProjectSelection(project, 'claude') }, {
      model: 'opus',
      effort: 'high',
      permission_mode: 'acceptEdits',
    });
    assert.equal(sessionsDb.getLatestProjectSelection(project, 'cursor'), null);

    sessionsDb.updateSessionIsArchived('session-new', true);
    assert.equal(sessionsDb.getLatestProjectSelection(project, 'claude')?.model, 'sonnet');
  });
});

test('a fork keeps the permission mode of the session it was branched from', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createForkedSession({
      sessionId: 'fork', provider: 'claude', projectPath: '/workspace/demo-project', customName: 'Fork',
      providerSessionId: 'native-fork', jsonlPath: '/transcripts/fork.jsonl', forkedFromSessionId: 'source',
      model: 'opus', effort: 'high', permissionMode: 'plan',
    });
    assert.equal(sessionsDb.getSessionById('fork')?.permission_mode, 'plan');
  });
});

test('a title read from a transcript the chat has since left is not adopted', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-cleared', 'claude', '/workspace/demo-project', 'Look into the most', true);
    sessionsDb.assignProviderSessionId('app-cleared', 'claude-before-clear');
    // The chat is cleared while its old transcript is being read.
    sessionsDb.detachProviderSession('app-cleared');

    assert.equal(sessionsDb.adoptProviderSessionTitle('app-cleared', 'claude-before-clear', 'The old topic'), false);

    // The next run's own title still gets its chance.
    sessionsDb.assignProviderSessionId('app-cleared', 'claude-after-clear');
    assert.equal(sessionsDb.adoptProviderSessionTitle('app-cleared', 'claude-after-clear', 'The new topic'), true);
    assert.equal(sessionsDb.getSessionById('app-cleared')?.custom_name, 'The new topic');
  });
});

test('a placeholder name gives way to the provider title once, a chosen name never does', async () => {
  await withIsolatedDatabase(() => {
    // Named after the first words of the first message, as the sessions service does.
    sessionsDb.createAppSession('app-placeholder', 'claude', '/workspace/demo-project', 'Look into the most', true);
    sessionsDb.createAppSession('app-named', 'claude', '/workspace/demo-project', 'Release checklist');
    sessionsDb.createAppSession('app-renamed', 'claude', '/workspace/demo-project', 'Can we make it', true);
    sessionsDb.updateSessionCustomName('app-renamed', 'Billing page redesign');
    for (const id of ['app-placeholder', 'app-named', 'app-renamed']) {
      sessionsDb.assignProviderSessionId(id, `claude-${id}`);
    }

    assert.equal(sessionsDb.getSessionById('app-placeholder')?.name_is_provisional, 1);
    assert.equal(sessionsDb.getSessionById('app-named')?.name_is_provisional, 0);
    // A name somebody typed is final.
    assert.equal(sessionsDb.getSessionById('app-renamed')?.name_is_provisional, 0);

    assert.equal(sessionsDb.adoptProviderSessionTitle('app-placeholder', 'claude-app-placeholder', 'Triage open GitHub issues'), true);
    assert.equal(sessionsDb.adoptProviderSessionTitle('app-named', 'claude-app-named', 'Some AI title'), false);
    assert.equal(sessionsDb.adoptProviderSessionTitle('app-renamed', 'claude-app-renamed', 'Some AI title'), false);

    assert.equal(sessionsDb.getSessionById('app-placeholder')?.custom_name, 'Triage open GitHub issues');
    assert.equal(sessionsDb.getSessionById('app-named')?.custom_name, 'Release checklist');
    assert.equal(sessionsDb.getSessionById('app-renamed')?.custom_name, 'Billing page redesign');

    // Adopted once: a later title does not move the name again.
    assert.equal(sessionsDb.adoptProviderSessionTitle('app-placeholder', 'claude-app-placeholder', 'A different title'), false);
    assert.equal(sessionsDb.getSessionById('app-placeholder')?.custom_name, 'Triage open GitHub issues');
  });
});

test('countAppStartedSessions counts conversations started here, not ones found on disk or never run', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('found-on-disk', 'claude', '/workspace/demo-project', 'From the CLI');
    sessionsDb.createAppSession('never-ran', 'claude', '/workspace/demo-project');
    assert.equal(sessionsDb.countAppStartedSessions(), 0);

    sessionsDb.createAppSession('app-session', 'claude', '/workspace/demo-project');
    sessionsDb.assignProviderSessionId('app-session', 'provider-session');
    assert.equal(sessionsDb.countAppStartedSessions(), 1);

    // The stored time has no zone while `since` is ISO, so both must be read as UTC.
    assert.equal(sessionsDb.countAppStartedSessions(new Date(Date.now() - 60_000).toISOString()), 1);
    assert.equal(sessionsDb.countAppStartedSessions(new Date(Date.now() + 60_000).toISOString()), 0);
  });
});
