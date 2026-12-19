import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';

const SESSION_ID = 'claude-transcript-reading';
const AGENT_ID = 'agent-reading';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'claude-transcript-reading-db-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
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

const row = (value: Record<string, unknown>): string => JSON.stringify(value);

/**
 * The transcript is read as raw bytes and split on newlines, so the cases the
 * line splitter could get wrong are all here: multi-byte UTF-8 next to ASCII
 * rows, CRLF endings, blank lines, a row of another session, request blob
 * rows, and a last row the CLI is still writing (no trailing newline, cut
 * mid-JSON). Synthetic data only.
 */
const mainTranscript = [
  row({
    type: 'user', uuid: 'u1', parentUuid: null, sessionId: SESSION_ID,
    timestamp: '2026-12-19T10:00:00.000Z',
    message: { role: 'user', content: 'Tóm tắt giúp mình — kèm emoji 🚀 nhé' },
  }),
  '',
  row({
    type: 'api-request-blob', sessionId: SESSION_ID, hash: 'blob-1',
    message: { role: 'user', content: [{ type: 'text', text: 'Tóm tắt giúp mình — kèm emoji 🚀 nhé' }] },
  }),
  row({
    type: 'assistant', uuid: 'a1', parentUuid: 'u1', sessionId: SESSION_ID,
    timestamp: '2026-12-19T10:00:01.000Z',
    message: {
      role: 'assistant',
      model: 'claude-sonnet-5-5',
      content: [{ type: 'tool_use', id: 'toolu_agent', name: 'Agent', input: { description: 'đọc tài liệu' } }],
    },
  }),
  row({
    type: 'user', uuid: 'u2', parentUuid: 'a1', sessionId: SESSION_ID,
    timestamp: '2026-12-19T10:00:05.000Z',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_agent', content: 'xong' }] },
    toolUseResult: { agentId: AGENT_ID, status: 'completed' },
  }),
  row({
    type: 'user', uuid: 'other', parentUuid: null, sessionId: 'some-other-session',
    timestamp: '2026-12-19T10:00:06.000Z',
    message: { role: 'user', content: 'belongs to another session' },
  }),
  row({
    type: 'assistant', uuid: 'a2', parentUuid: 'u2', sessionId: SESSION_ID,
    timestamp: '2026-12-19T10:00:07.000Z',
    message: { role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'Xong rồi ✅' }] },
  }),
].join('\r\n') + '\r\n' + '{"type":"assistant","uuid":"a3","parentUuid":"a2","sessionId":"claude-transcript-re';

const subagentTranscript = [
  row({
    type: 'assistant', uuid: 's1', sessionId: SESSION_ID, isSidechain: true,
    timestamp: '2026-12-19T10:00:02.000Z',
    message: { role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'Đang đọc…' }] },
  }),
  row({
    type: 'api-request-blob', sessionId: SESSION_ID, hash: 'blob-sub',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Đang đọc…' }] },
  }),
  '',
].join('\n');

test('transcript rows survive byte-level line splitting', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-transcript-reading-'));

  try {
    const transcriptPath = path.join(tempRoot, `${SESSION_ID}.jsonl`);
    await writeFile(transcriptPath, mainTranscript, 'utf8');
    const subagentDirectory = path.join(tempRoot, SESSION_ID, 'subagents');
    await mkdir(subagentDirectory, { recursive: true });
    await writeFile(path.join(subagentDirectory, `agent-${AGENT_ID}.jsonl`), subagentTranscript, 'utf8');

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(SESSION_ID, 'claude', tempRoot, 'Transcript reading', now, now, transcriptPath);

      const history = await new ClaudeSessionsProvider().fetchHistory(SESSION_ID, {
        providerSessionId: SESSION_ID,
      });
      const drawn = history.messages.map((message) =>
        message.kind === 'tool_use' ? `${message.kind}:${message.toolName}` : `${message.kind}:${message.content}`);

      // The half-written row, the other session's row and the request blobs
      // are absent; multi-byte text decodes intact across CRLF endings.
      assert.deepEqual(drawn, [
        'text:Tóm tắt giúp mình — kèm emoji 🚀 nhé',
        'tool_use:Agent',
        'text:Xong rồi ✅',
      ]);

      const agentCall = history.messages.find((message) => message.kind === 'tool_use');
      assert.deepEqual(
        agentCall?.subagentTools?.map((activity) => activity.content),
        ['Đang đọc…'],
      );
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
