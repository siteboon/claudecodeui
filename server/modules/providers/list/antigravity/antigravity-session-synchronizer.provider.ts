import os from 'node:os';
import path from 'node:path';
import { access, readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

import { sessionsDb } from '@/modules/database/index.js';
import { antigravityRunBindings } from '@/modules/providers/services/antigravity-run-bindings.service.js';
import type { IProviderSessionSynchronizer } from '@/shared/index.js';
import {
  findFilesRecursivelyModifiedAfter,
  normalizeSessionName,
  readObjectRecord,
  readOptionalString,
  stripAntigravityTags,
} from '@/shared/index.js';

const PROVIDER = 'antigravity' as const;
const UNTITLED_ANTIGRAVITY_SESSION = 'Untitled Antigravity Session';

type ParsedAntigravitySession = {
  sessionId: string;
  projectPath: string;
  sessionName?: string;
};

/** Decodes file URLs, including percent escapes and Windows drive/UNC paths. */
function readWorkspacePath(value: unknown): string | undefined {
  const workspace = readOptionalString(value);
  if (!workspace?.startsWith('file://')) return workspace;
  try {
    const url = new URL(workspace);
    const windows = /^\/[a-zA-Z]:\//.test(url.pathname) || (url.hostname !== '' && url.hostname !== 'localhost');
    return fileURLToPath(url, { windows });
  } catch {
    return undefined;
  }
}

/** Providers registry and session watcher use this to index Antigravity transcript metadata. */
export class AntigravitySessionSynchronizer implements IProviderSessionSynchronizer {
  private readonly brainDir = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
  private readonly summariesPath = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversation_summaries.db');
  private readonly historyPath = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'history.jsonl');
  private readonly deferredFiles = new Set<string>();
  private hasCompletedStartupScan = false;

  /** Scans changed AGY transcripts using one history snapshot per synchronization. */
  async synchronize(since?: Date): Promise<number> {
    const files = new Set([
      ...this.deferredFiles,
      // Reconstruct deferred work after restart before honoring the durable cursor.
      ...await findFilesRecursivelyModifiedAfter(this.brainDir, 'transcript.jsonl', this.hasCompletedStartupScan ? since ?? null : null),
    ]);
    if (files.size === 0) {
      this.hasCompletedStartupScan = true;
      return 0;
    }
    const history = await this.readHistoryMetadata();
    const workspaces = this.readSummaryWorkspaces();
    let processed = 0;
    for (const filePath of files) {
      if (await this.synchronizeTranscript(filePath, history, workspaces)) processed += 1;
    }
    this.hasCompletedStartupScan = true;
    return processed;
  }

  /** Synchronizes one provider transcript and returns the canonical app session id. */
  async synchronizeFile(filePath: string): Promise<string | null> {
    if (path.basename(filePath) !== 'transcript.jsonl') return null;
    return this.synchronizeTranscript(filePath, await this.readHistoryMetadata());
  }

  private async synchronizeTranscript(
    filePath: string,
    history: Map<string, { projectPath?: string; sessionName?: string }>,
    workspaces?: ReadonlyMap<string, string>,
  ): Promise<string | null> {
    if (path.basename(filePath) !== 'transcript.jsonl') return null;
    const parsed = await this.processTranscriptFile(filePath, history, workspaces);
    if (!parsed) return null;
    const existing = sessionsDb.getSessionByProviderSessionId(parsed.sessionId)
      ?? sessionsDb.getSessionById(parsed.sessionId);
    if (!existing && antigravityRunBindings.hasPendingRun(parsed.projectPath)
      && sessionsDb.findLatestPendingAppSession(PROVIDER, parsed.projectPath)) {
      // The init event binds the exact app row. Guessing the newest pending
      // row can steal a concurrent terminal's conversation, so defer indexing
      // until that mapping arrives. Retry even if the next scan is incremental.
      this.deferredFiles.add(filePath);
      return null;
    }
    let timestamps: { createdAt: string; updatedAt: string };
    try {
      const current = await stat(filePath);
      timestamps = { createdAt: current.birthtime.toISOString(), updatedAt: current.mtime.toISOString() };
    } catch (error) {
      // A delete may win after the transcript read; never resurrect its row.
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) this.deferredFiles.delete(filePath);
      else this.deferredFiles.add(filePath);
      return null;
    }
    // A concurrent edit can retire the original while filesystem reads await.
    if (sessionsDb.isProviderSessionSuperseded(parsed.sessionId, PROVIDER)) {
      this.deferredFiles.delete(filePath);
      return null;
    }
    // Re-read after filesystem I/O: runtime may have bound the app row meanwhile.
    const mapped = sessionsDb.getSessionByProviderSessionId(parsed.sessionId);
    const sessionId = sessionsDb.createSession(
      parsed.sessionId, PROVIDER, mapped?.provider === PROVIDER ? mapped.project_path ?? parsed.projectPath : parsed.projectPath,
      (mapped ?? existing)?.custom_name && (mapped ?? existing)?.custom_name !== UNTITLED_ANTIGRAVITY_SESSION
        ? (mapped ?? existing)!.custom_name! : parsed.sessionName,
      timestamps.createdAt, timestamps.updatedAt, filePath,
    );
    this.deferredFiles.delete(filePath);
    return sessionId;
  }

  private async processTranscriptFile(
    filePath: string,
    history: Map<string, { projectPath?: string; sessionName?: string }>,
    workspaces?: ReadonlyMap<string, string>,
  ): Promise<ParsedAntigravitySession | null> {
    const relative = path.relative(this.brainDir, filePath);
    const parts = relative.split(path.sep);
    if (relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || parts.length !== 4 || parts[1] !== '.system_generated' || parts[2] !== 'logs' || parts[3] !== 'transcript.jsonl') return null;
    const sessionId = parts[0];
    if (sessionsDb.isProviderSessionSuperseded(sessionId, PROVIDER)) {
      this.deferredFiles.delete(filePath);
      return null;
    }
    try {
      await access(path.join(this.brainDir, sessionId, '.cloudcli-side-question'));
      this.deferredFiles.delete(filePath);
      return null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    try {
      await access(path.join(this.brainDir, sessionId, '.cloudcli-fork'));
      // The gateway persists app identity synchronously after snapshot creation.
      // Retain this marker across restart so failed/unpublished forks stay hidden.
      if (!sessionsDb.getSessionByProviderSessionId(sessionId)) {
        this.deferredFiles.add(filePath);
        return null;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const fromHistory = history.get(sessionId);
    let firstUserMessage = fromHistory?.sessionName;
    // The app mapping owns the workspace even if native history still names
    // an older directory. Tool targets must not relocate a conversation.
    const existing = sessionsDb.getSessionByProviderSessionId(sessionId);
    const projectPath = (existing?.provider === PROVIDER ? existing.project_path : null)
      ?? fromHistory?.projectPath
      ?? (workspaces ?? this.readSummaryWorkspaces(sessionId)).get(sessionId);
    let hasCompleteStep = false;
    try {
      const lines = (await readFile(filePath, 'utf8')).split(/\r?\n/);
      for (const line of lines) {
        try {
          const step = readObjectRecord(JSON.parse(line));
          if (!step || !readOptionalString(step.type)) continue;
          hasCompleteStep = true;
          if (step.source === 'USER_EXPLICIT' && step.type === 'USER_INPUT') {
            const content = readOptionalString(step.content);
            const visible = content ? stripAntigravityTags(content).trim() : undefined;
            if (visible) firstUserMessage ??= visible;
          }
          // VIEW_FILE/LIST_DIRECTORY paths describe tool targets, not the workspace.
          if (projectPath && firstUserMessage) break;
        } catch { /* Live transcripts may end in a partial record. */ }
      }
    } catch (error) {
      // A durable scan cursor must not strand a temporarily unreadable file.
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) this.deferredFiles.delete(filePath);
      else this.deferredFiles.add(filePath);
      return null;
    }
    if (!projectPath || !hasCompleteStep) {
      this.deferredFiles.add(filePath);
      return null;
    }
    return {
      sessionId, projectPath,
      sessionName: normalizeSessionName(firstUserMessage, UNTITLED_ANTIGRAVITY_SESSION),
    };
  }

  /** Newer AGY prompt history can omit the ID; its native SQLite index retains it. */
  private readSummaryWorkspaces(sessionId?: string): Map<string, string> {
    const workspaces = new Map<string, string>();
    try {
      const db = new Database(this.summariesPath, { readonly: true, fileMustExist: true, timeout: 0 });
      try {
        const rows = sessionId
          ? db.prepare('SELECT conversation_id, workspace_uris FROM conversation_summaries WHERE conversation_id = ?').all(sessionId)
          : db.prepare('SELECT conversation_id, workspace_uris FROM conversation_summaries').all();
        for (const row of rows) {
          const record = readObjectRecord(row);
          const id = readOptionalString(record?.conversation_id);
          const value = readOptionalString(record?.workspace_uris);
          if (!id || !value) continue;
          try {
            const uris: unknown = JSON.parse(value);
            // CloudCLI sessions belong to one project. Leave multi-root and
            // malformed metadata deferred rather than guessing a project.
            if (!Array.isArray(uris) || uris.length !== 1 || typeof uris[0] !== 'string'
              || !uris[0].startsWith('file://')) continue;
            const workspace = readWorkspacePath(uris[0]);
            if (workspace) workspaces.set(id, workspace);
          } catch { /* Ignore an invalid row and keep other conversations. */ }
        }
      } finally {
        db.close();
      }
    } catch {
      // Older stores may lack this table. A busy or absent DB is retried
      // through the existing deferred transcript scan.
    }
    return workspaces;
  }

  private async readHistoryMetadata(): Promise<Map<string, { projectPath?: string; sessionName?: string }>> {
    const history = new Map<string, { projectPath?: string; sessionName?: string }>();
    let contents: string;
    try { contents = await readFile(this.historyPath, 'utf8'); }
    catch { return history; }
    for (const line of contents.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const entry = readObjectRecord(JSON.parse(line));
        const sessionId = readOptionalString(entry?.conversationId);
        if (!sessionId) continue;
        const previous = history.get(sessionId);
        history.set(sessionId, {
          projectPath: readWorkspacePath(entry?.workspace) ?? previous?.projectPath,
          sessionName: readOptionalString(entry?.display) ?? previous?.sessionName,
        });
      } catch { /* Skip malformed records without losing valid earlier entries. */ }
    }
    return history;
  }
}
