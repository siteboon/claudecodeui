import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';

const SESSION_ID = 'claude-tool-use-result-compaction';
const FILE_BODY = 'const answer = 42;\n'.repeat(200);

let ordinal = 0;
/** Each turn hangs off the previous one, starting at the prompt row below. */
let parent = 'prompt';

/** One tool call and its result, chained like the CLI writes them. Synthetic data only. */
function toolTurn(name: string, input: Record<string, unknown>, resultText: string, toolUseResult: unknown): string[] {
  ordinal += 1;
  const callUuid = `call-${ordinal}`;
  const resultUuid = `result-${ordinal}`;
  const timestamp = (step: number) => new Date(Date.UTC(2026, 11, 19, 10, 0, ordinal * 2 + step)).toISOString();
  const rows = [
    JSON.stringify({
      type: 'assistant', uuid: callUuid, parentUuid: parent, sessionId: SESSION_ID, timestamp: timestamp(0),
      message: { role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${ordinal}`, name, input }] },
    }),
    JSON.stringify({
      type: 'user', uuid: resultUuid, parentUuid: callUuid, sessionId: SESSION_ID, timestamp: timestamp(1),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${ordinal}`, content: resultText }] },
      toolUseResult,
    }),
  ];
  parent = resultUuid;
  return rows;
}

const bashEditDiff = { filePath: '/repo/a.ts', hunks: [{ oldStart: 1, lines: ['-a', '+b'] }] };

const transcript = [
  JSON.stringify({
    type: 'user', uuid: 'prompt', parentUuid: null, sessionId: SESSION_ID, timestamp: '2026-12-19T10:00:00.000Z',
    message: { role: 'user', content: 'go' },
  }),
  ...toolTurn('Read', { file_path: '/repo/a.ts' }, FILE_BODY, {
    type: 'text', file: { filePath: '/repo/a.ts', content: FILE_BODY, numLines: 200, startLine: 1, totalLines: 200 },
  }),
  ...toolTurn('Read', { file_path: '/repo/shot.png' }, '[image]', {
    type: 'image', file: { base64: 'iVBORw0KGgo'.repeat(100), type: 'image/png', originalSize: 1100 },
  }),
  ...toolTurn('Bash', { command: 'sed -i s/a/b/ a.ts' }, 'done', {
    stdout: 'done', stderr: '', interrupted: false, isImage: false, backgroundTaskId: 'bg-1', bashEditDiff,
  }),
  ...toolTurn('Edit', { file_path: '/repo/a.ts', old_string: 'a', new_string: 'b' }, 'ok', {
    filePath: '/repo/a.ts', oldString: 'a', newString: 'b', originalFile: FILE_BODY, structuredPatch: [{ lines: ['-a', '+b'] }], replaceAll: false,
  }),
  ...toolTurn('Write', { file_path: '/repo/b.ts', content: FILE_BODY }, 'written', {
    type: 'create', filePath: '/repo/b.ts', content: FILE_BODY, originalFile: null, structuredPatch: [],
  }),
  ...toolTurn('Grep', { pattern: 'answer' }, 'Found 2 files', {
    mode: 'files_with_matches', filenames: ['/repo/a.ts', '/repo/b.ts'], numFiles: 2,
  }),
].join('\n');

test('history tool results drop the structured fields that repeat other data', { concurrency: false }, async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-tool-use-result-'));
  const transcriptPath = path.join(tempRoot, `${SESSION_ID}.jsonl`);
  await writeFile(transcriptPath, `${transcript}\n`, 'utf8');

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempRoot, 'auth.db');
  await initializeDatabase();

  try {
    const now = new Date().toISOString();
    sessionsDb.createSession(SESSION_ID, 'claude', tempRoot, 'Tool results', now, now, transcriptPath);
    const history = await new ClaudeSessionsProvider().fetchHistory(SESSION_ID, { providerSessionId: SESSION_ID });

    const results = history.messages
      .filter((message) => message.kind === 'tool_use')
      .map((message) => [message.toolName, message.toolResult?.toolUseResult, message.toolResult?.content]);

    assert.deepEqual(results, [
      // The file's text and the image bytes are what the tool result returned.
      ['Read', { type: 'text', file: { filePath: '/repo/a.ts', numLines: 200, startLine: 1, totalLines: 200 } }, FILE_BODY],
      ['Read', { type: 'image', file: { type: 'image/png', originalSize: 1100 } }, '[image]'],
      // stdout/stderr are the result text; the diff the card draws stays.
      ['Bash', { interrupted: false, isImage: false, backgroundTaskId: 'bg-1', bashEditDiff }, 'done'],
      ['Edit', { filePath: '/repo/a.ts', structuredPatch: [{ lines: ['-a', '+b'] }], replaceAll: false }, 'ok'],
      ['Write', { type: 'create', filePath: '/repo/b.ts', structuredPatch: [] }, 'written'],
      // A tool without redundant fields is untouched.
      ['Grep', { mode: 'files_with_matches', filenames: ['/repo/a.ts', '/repo/b.ts'], numFiles: 2 }, 'Found 2 files'],
    ]);
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempRoot, { recursive: true, force: true });
  }
});
