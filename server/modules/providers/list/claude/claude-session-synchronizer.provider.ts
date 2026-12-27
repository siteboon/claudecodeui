import os from 'node:os';
import path from 'node:path';
import { open, readFile } from 'node:fs/promises';

import { sessionsDb } from '@/modules/database/index.js';
import {
  buildLookupMap,
  extractFirstValidJsonlData,
  findFilesRecursivelyCreatedAfter,
  normalizeSessionName,
  readFileTimestamps,
  readObjectRecord,
  readOptionalString,
} from '@/shared/index.js';
import type { IProviderSessionSynchronizer, ProviderFileSynchronizationResult, ProviderTranscriptSession } from '@/shared/index.js';

// How much of a transcript's end is searched for Claude's title rows.
const PROVIDER_TITLE_TAIL_BYTES = 2 * 1024 * 1024;

// How much of a transcript's end is searched for the last turn. The search
// stops at the first turn it meets from the end, so this bounds the rare case
// of a long run of rows that are not turns.
const LAST_TURN_TAIL_BYTES = 512 * 1024;

/**
 * Reads the end of a transcript as whole rows, or undefined when the file is
 * missing or unreadable. A transcript shorter than `tailBytes` is read in full.
 */
async function readTranscriptTail(filePath: string, tailBytes: number): Promise<string | undefined> {
  try {
    const handle = await open(filePath, 'r');
    try {
      const { size } = await handle.stat();
      // One byte more than the tail: when that byte is a line break, the tail
      // starts on a whole row, and the cut below keeps it.
      const start = Math.max(0, size - tailBytes - 1);
      const buffer = Buffer.alloc(size - start);
      await handle.read(buffer, 0, buffer.length, start);
      const content = buffer.toString('utf8');
      // Drop what is left of the row the read started in.
      return start > 0 ? content.slice(content.indexOf('\n') + 1) : content;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * Session indexer for Claude transcript artifacts.
 */
export class ClaudeSessionSynchronizer implements IProviderSessionSynchronizer {
  private readonly provider = 'claude' as const;
  private readonly claudeHome = path.join(os.homedir(), '.claude');

  /**
   * Returns true when a JSONL file is a subagent transcript or tool result
   * rather than a top-level session.
   *
   * Claude stores subagent transcripts under a `subagents/` directory and
   * tool results under a `tool-results/` directory, e.g.
   * `~/.claude/projects/<encoded-cwd>/<session-id>/subagents/agent-<id>.jsonl`.
   * Those files repeat the parent session's `sessionId`, so indexing them as
   * standalone sessions overwrites the parent row's `jsonl_path` and corrupts
   * the main session record. The recursive scan in `synchronize()` reaches
   * them, so both entry points must skip them.
   */
  private isSubagentTranscript(filePath: string): boolean {
    const pathParts = path.normalize(filePath).split(path.sep);
    return pathParts.includes('subagents') || pathParts.includes('tool-results');
  }

  /**
   * Scans ~/.claude/projects and upserts discovered sessions into DB.
   */
  async synchronize(since?: Date): Promise<number> {
    const nameMap = await buildLookupMap(path.join(this.claudeHome, 'history.jsonl'), 'sessionId', 'display');
    const files = await findFilesRecursivelyCreatedAfter(
      path.join(this.claudeHome, 'projects'),
      '.jsonl',
      since ?? null
    );

    let processed = 0;
    for (const filePath of files) {
      if (this.isSubagentTranscript(filePath)) {
        continue;
      }

      const parsed = await this.processSessionFile(filePath, nameMap);
      if (!parsed) {
        continue;
      }

      if (await this.indexSession(parsed, filePath)) {
        processed += 1;
      }
    }

    return processed;
  }

  /**
   * Parses and upserts one Claude session JSONL file.
   */
  async synchronizeFile(filePath: string): Promise<string | null> {
    return (await this.synchronizeFileWithRecovery(filePath)).sessionId;
  }

  /** Orchestration publishes recovered metadata while retired transcripts remain excluded. */
  async synchronizeFileWithRecovery(filePath: string): Promise<ProviderFileSynchronizationResult> {
    const recoveredSessionIds: string[] = [];
    if (!filePath.endsWith('.jsonl')) {
      return { sessionId: null, recoveredSessionIds };
    }
    if (this.isSubagentTranscript(filePath)) {
      return { sessionId: null, recoveredSessionIds };
    }

    const nameMap = await buildLookupMap(path.join(this.claudeHome, 'history.jsonl'), 'sessionId', 'display');
    const parsed = await this.processSessionFile(filePath, nameMap, recoveredSessionIds);
    if (!parsed) {
      return { sessionId: null, recoveredSessionIds };
    }

    const sessionId = await this.indexSession(parsed, filePath, recoveredSessionIds);
    return { sessionId, recoveredSessionIds };
  }

  /**
   * Upserts the row of a parsed transcript and returns its session id.
   *
   * The chat may have been cleared while the transcript was being read, so
   * whether it is retired is asked once more, with nothing awaited between the
   * answer and the write. Returns null, writing no session, when it is.
   */
  private async indexSession(
    parsed: ProviderTranscriptSession,
    filePath: string,
    recoveredSessionIds?: string[],
  ): Promise<string | null> {
    const [timestamps, lastTurnAt] = await Promise.all([
      readFileTimestamps(filePath),
      this.readLastTurnTimestamp(filePath),
    ]);
    if (this.skipRetiredTranscript(parsed, filePath, recoveredSessionIds)) {
      return null;
    }

    return sessionsDb.createSession(
      parsed.sessionId,
      this.provider,
      parsed.projectPath,
      parsed.sessionName,
      timestamps.createdAt,
      lastTurnAt ?? timestamps.updatedAt,
      filePath,
      parsed.nativeForkParentId
    );
  }

  /**
   * When the conversation last moved: the time of the last user or assistant
   * row in the transcript, or undefined when its end holds none.
   *
   * The file's modification time is not that. A CLI that still has the session
   * open keeps appending rows that are no part of the conversation (its cost,
   * its permission mode, its owner) for hours after the last turn. Dating the
   * session by the file moved a chat nobody had touched to the top of the
   * sidebar, and could take it out of the archive.
   */
  private async readLastTurnTimestamp(filePath: string): Promise<string | undefined> {
    const content = await readTranscriptTail(filePath, LAST_TURN_TAIL_BYTES);
    if (!content) {
      return undefined;
    }

    let lineEnd = content.length;
    while (lineEnd > 0) {
      const lineStart = content.lastIndexOf('\n', lineEnd - 1) + 1;
      const line = content.slice(lineStart, lineEnd);
      lineEnd = lineStart - 1;

      // Cheap filter: the rows a CLI appends while idle carry no timestamp.
      if (!line.includes('"timestamp"')) {
        continue;
      }

      let data: Record<string, unknown>;
      try {
        data = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if ((data.type !== 'user' && data.type !== 'assistant') || data.isMeta === true) {
        continue;
      }
      if (typeof data.timestamp === 'string' && !Number.isNaN(Date.parse(data.timestamp))) {
        return data.timestamp;
      }
    }

    return undefined;
  }

  /**
   * Whether a session's context was cleared off this transcript.
   *
   * Such a transcript stays on disk as an earlier part of that conversation.
   * Re-indexing it would list it as a session of its own — and for a session
   * discovered from disk, whose app id is that transcript's id, it would hand
   * the row back to the context the user cleared.
   */
  private skipRetiredTranscript(
    parsed: ProviderTranscriptSession,
    filePath: string,
    recoveredSessionIds?: string[],
  ): boolean {
    const { sessionId: providerSessionId, nativeForkParentId } = parsed;
    if (!sessionsDb.isProviderSessionSuperseded(providerSessionId, this.provider)) {
      return false;
    }

    if (nativeForkParentId) {
      const recoveredId = sessionsDb.recordSupersededNativeForkParent(this.provider, providerSessionId, nativeForkParentId);
      if (recoveredId) recoveredSessionIds?.push(recoveredId);
    }

    // Cleared before this file was ever indexed: its path is not on record
    // yet, and the history reader needs it to show that part.
    sessionsDb.recordSupersededTranscriptPath(providerSessionId, this.provider, filePath);
    return true;
  }

  /**
   * Extracts session metadata from one Claude JSONL session file.
   */
  private async processSessionFile(
    filePath: string,
    nameMap: Map<string, string>,
    recoveredSessionIds?: string[],
  ): Promise<ProviderTranscriptSession | null> {
    const parsed = await extractFirstValidJsonlData(filePath, (rawData) => {
      const data = rawData as Record<string, unknown>;
      const sessionId = typeof data.sessionId === 'string' ? data.sessionId : undefined;
      const projectPath = typeof data.cwd === 'string' ? data.cwd : undefined;

      if (!sessionId || !projectPath) {
        return null;
      }

      const fork = readObjectRecord(data.forkedFrom);
      return {
        sessionId,
        projectPath,
        // Claude writes both ids on copied fork messages. parentUuid by
        // itself links messages within a transcript, including regular chats.
        nativeForkParentId: readOptionalString(fork?.messageUuid)
          ? readOptionalString(fork?.sessionId) : undefined,
      };
    });

    if (!parsed) {
      return null;
    }

    if (this.skipRetiredTranscript(parsed, filePath, recoveredSessionIds)) {
      return null;
    }

    // App-created sessions are keyed by an app id, so disk-discovered provider
    // ids must be resolved through the provider-id mapping first.
    const existingSession = sessionsDb.getSessionByProviderSessionId(parsed.sessionId)
      ?? sessionsDb.getSessionById(parsed.sessionId);
    const existingSessionName = existingSession?.custom_name;
    // A session started from CloudCLI is named after the first words of its
    // first message until Claude titles the conversation. That title, or one
    // set with /rename, replaces the placeholder once. A prompt is never a
    // replacement: it would be one placeholder for another.
    if (existingSession?.name_is_provisional) {
      const providerTitle = await this.extractProviderTitle(filePath, parsed.sessionId);
      if (providerTitle) {
        const sessionName = normalizeSessionName(providerTitle, 'Untitled Claude Session');
        sessionsDb.adoptProviderSessionTitle(existingSession.session_id, parsed.sessionId, sessionName);
        return { ...parsed, sessionName };
      }
    }
    if (existingSessionName && existingSessionName !== 'Untitled Claude Session') {
      return {
        ...parsed,
        sessionName: normalizeSessionName(existingSessionName, 'Untitled Claude Session'),
      };
    }

    let sessionName = await this.extractSessionTitle(filePath, parsed.sessionId);
    if (!sessionName) {
      sessionName = nameMap.get(parsed.sessionId);
    }

    return {
      ...parsed,
      sessionName: normalizeSessionName(sessionName, 'Untitled Claude Session'),
    };
  }

  /**
   * Returns the title Claude or the user gave a session, read from the end of
   * its transcript: the last `custom-title` (a manual `/rename`), else the
   * last `ai-title`. Never a prompt.
   *
   * This runs on every change to the transcript of a session whose name is
   * still a placeholder, so it reads a bounded tail instead of the whole file.
   * Claude repeats its title rows as a conversation goes on, and a transcript
   * shorter than the tail is read in full.
   */
  private async extractProviderTitle(filePath: string, sessionId: string): Promise<string | undefined> {
    const content = await readTranscriptTail(filePath, PROVIDER_TITLE_TAIL_BYTES);
    if (content === undefined) {
      // Ignore missing/unreadable files so sync can continue.
      return undefined;
    }

    let customTitle: string | undefined;
    let aiTitle: string | undefined;
    for (const line of content.split(/\r?\n/)) {
      // Cheap filter: almost every row is a message, and those are not parsed.
      if (!line.includes('-title"')) {
        continue;
      }

      let data: Record<string, unknown>;
      try {
        data = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (data.sessionId !== sessionId) {
        continue;
      }

      if (data.type === 'custom-title' && typeof data.customTitle === 'string' && data.customTitle.trim()) {
        customTitle = data.customTitle;
      } else if (data.type === 'ai-title' && typeof data.aiTitle === 'string' && data.aiTitle.trim()) {
        aiTitle = data.aiTitle;
      }
    }

    return customTitle || aiTitle;
  }

  /**
   * Returns the best available title for one session from its transcript.
   *
   * Scans forward keeping the last match of each event type, then prefers
   * `custom-title` (a manual `/rename`) over `ai-title` over `last-prompt`.
   * Claude writes `custom-title` immediately before `ai-title`, so a reverse
   * scan that returns its first hit would always lose the manual rename.
   *
   * Returns undefined on a missing or unreadable file so sync can continue.
   */
  private async extractSessionTitle(
    filePath: string,
    sessionId: string
  ): Promise<string | undefined> {
    try {
      const content = await readFile(filePath, 'utf8');
      const lines = content.split(/\r?\n/);

      let foundCustomTitle: string | undefined;
      let foundAiTitle: string | undefined;
      let foundLastPrompt: string | undefined;

      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index]?.trim();
        if (!line) {
          continue;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }

        const data = parsed as Record<string, unknown>;
        const eventType = typeof data.type === 'string' ? data.type : undefined;
        const eventSessionId = typeof data.sessionId === 'string' ? data.sessionId : undefined;

        if (eventSessionId !== sessionId) {
          continue;
        }

        if (eventType === 'custom-title') {
          const title = typeof data.customTitle === 'string' ? data.customTitle : undefined;
          if (title?.trim()) {
            foundCustomTitle = title;
          }
        } else if (eventType === 'ai-title') {
          const title = typeof data.aiTitle === 'string' ? data.aiTitle : undefined;
          if (title?.trim()) {
            foundAiTitle = title;
          }
        } else if (eventType === 'last-prompt') {
          const prompt = typeof data.lastPrompt === 'string' ? data.lastPrompt : undefined;
          if (prompt?.trim()) {
            foundLastPrompt = prompt;
          }
        }
      }

      return foundCustomTitle || foundAiTitle || foundLastPrompt;
    } catch {
      // Ignore missing/unreadable files so sync can continue.
    }

    return undefined;
  }
}
