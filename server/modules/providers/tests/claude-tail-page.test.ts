import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';

const SESSION_ID = 'claude-tail-page';
const PAGE = 100;

async function withTranscript(
  rows: string[],
  runTest: (provider: ClaudeSessionsProvider) => Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-tail-page-'));
  const transcriptPath = path.join(tempRoot, `${SESSION_ID}.jsonl`);
  await writeFile(transcriptPath, `${rows.join('\n')}\n`, 'utf8');

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempRoot, 'auth.db');
  await initializeDatabase();

  try {
    const now = new Date().toISOString();
    sessionsDb.createSession(SESSION_ID, 'claude', tempRoot, 'Tail page', now, now, transcriptPath);
    await runTest(new ClaudeSessionsProvider());
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempRoot, { recursive: true, force: true });
  }
}

type TurnOptions = {
  /** Replaces the Bash call of this turn with a task-tracker call. */
  task?: { name: string; input: Record<string, unknown> };
  /** Parent of the prompt; defaults to the previous turn's last row. */
  promptParent?: string | null;
  /** Runs this turn's Bash call in the background (the result is a launch acknowledgement). */
  background?: boolean;
  /** Before this turn's prompt, the task notification of that earlier turn's background call arrives. */
  notifyFor?: number;
};

/**
 * A synthetic session: each turn is a prompt, a tool call, a large tool
 * result (to make the file big with few rows) and a reply. Rows chain by
 * `parentUuid` like the CLI writes them.
 */
function buildSession(turns: number, special: Map<number, TurnOptions> = new Map()): string[] {
  const rows: string[] = [];
  const filler = 'lorem ipsum dolor sit amet — dữ liệu giả '.repeat(500);
  let parent: string | null = null;
  const start = Date.parse('2026-12-01T00:00:00.000Z');
  const at = (turn: number, step: number) => new Date(start + turn * 60_000 + step * 1000).toISOString();

  for (let turn = 0; turn < turns; turn += 1) {
    const options = special.get(turn) ?? {};
    if (options.notifyFor !== undefined) {
      rows.push(JSON.stringify({
        type: 'user', uuid: `n${turn}`, parentUuid: parent, sessionId: SESSION_ID, timestamp: at(turn, 0),
        message: {
          role: 'user',
          content: `<task-notification><tool-use-id>toolu_${options.notifyFor}</tool-use-id><status>completed</status><summary>job ${options.notifyFor} done</summary></task-notification>`,
        },
      }));
      parent = `n${turn}`;
    }
    const promptParent = options.promptParent === undefined ? parent : options.promptParent;
    const toolName = options.task?.name ?? 'Bash';
    const toolInput = options.task?.input ?? { command: `echo ${turn}` };

    rows.push(JSON.stringify({
      type: 'user', uuid: `u${turn}`, parentUuid: promptParent, sessionId: SESSION_ID, timestamp: at(turn, 0),
      message: { role: 'user', content: `prompt ${turn}` },
    }));
    rows.push(JSON.stringify({
      type: 'assistant', uuid: `c${turn}`, parentUuid: `u${turn}`, sessionId: SESSION_ID, timestamp: at(turn, 1),
      message: {
        id: `msg_c${turn}`, role: 'assistant', model: 'claude-sonnet-5-5',
        content: [{ type: 'tool_use', id: `toolu_${turn}`, name: toolName, input: toolInput }],
        usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 1000 + turn },
      },
    }));
    rows.push(JSON.stringify({
      type: 'user', uuid: `r${turn}`, parentUuid: `c${turn}`, sessionId: SESSION_ID, timestamp: at(turn, 2),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${turn}`, content: `${turn} ${filler}` }] },
      ...(options.background ? { toolUseResult: { backgroundTaskId: `bg-${turn}` } } : {}),
    }));
    rows.push(JSON.stringify({
      type: 'assistant', uuid: `a${turn}`, parentUuid: `r${turn}`, sessionId: SESSION_ID, timestamp: at(turn, 3),
      message: {
        id: `msg_a${turn}`, role: 'assistant', model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: `reply ${turn}` }],
        usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 1000 + turn },
      },
    }));
    parent = `a${turn}`;
  }
  return rows;
}

// ~21 KB per turn: 450 turns is ~9.5 MB, over the 8 MB tail-read threshold.
const TURNS = 450;

/** A task created at turn 30 and completed in the last turns: the page's checklist needs the create. */
const taskSession = (turns = TURNS) => new Map<number, TurnOptions>([
  [30, { task: { name: 'TaskCreate', input: { subject: 'Ship the tail read', activeForm: 'Shipping' } } }],
  [turns - 2, { task: { name: 'TaskUpdate', input: { taskId: 'toolu_30', status: 'completed' } } }],
]);

test('tail page equals the full-read page and flags an estimated total', { concurrency: false }, async () => {
  await withTranscript(buildSession(TURNS), async (provider) => {
    const full = await provider.fetchHistory(SESSION_ID, { providerSessionId: SESSION_ID, limit: PAGE, offset: 0 });
    const tail = await provider.fetchLatestPageFromTail(SESSION_ID, { providerSessionId: SESSION_ID, limit: PAGE, offset: 0 });

    assert.ok(tail, 'a large linear transcript is served from its end');
    assert.deepEqual(tail.messages, full.messages);
    assert.deepEqual(tail.tokenUsage, full.tokenUsage);
    assert.equal(tail.hasMore, true);
    assert.equal(tail.totalIsEstimate, true);
    assert.equal(full.totalIsEstimate, undefined);
    // The guess is in the right range (rows per byte are uniform here).
    assert.ok(Math.abs(tail.total - full.total) / full.total < 0.1, `estimate ${tail.total} vs ${full.total}`);
  });
});

test('tail read declines what only the full read can answer', { concurrency: false }, async (t) => {
  await t.test('older pages and small files', async () => {
    await withTranscript(buildSession(TURNS), async (provider) => {
      assert.equal(await provider.fetchLatestPageFromTail(SESSION_ID, { providerSessionId: SESSION_ID, limit: PAGE, offset: PAGE }), null);
    });
    await withTranscript(buildSession(50), async (provider) => {
      assert.equal(await provider.fetchLatestPageFromTail(SESSION_ID, { providerSessionId: SESSION_ID, limit: PAGE, offset: 0 }), null);
    });
  });

  await t.test('an edited prompt inside the window', async () => {
    // Turn TURNS-2 re-sends a prompt from the same parent as turn TURNS-3.
    const special = new Map<number, TurnOptions>([[TURNS - 2, { promptParent: `a${TURNS - 4}` }]]);
    await withTranscript(buildSession(TURNS, special), async (provider) => {
      assert.equal(await provider.fetchLatestPageFromTail(SESSION_ID, { providerSessionId: SESSION_ID, limit: PAGE, offset: 0 }), null);
    });
  });
});

test('an edit before the window still gives the full-read page', { concurrency: false }, async () => {
  // An old fork is resolved the same way by both reads, since the tail page
  // only holds rows after it.
  const special = new Map<number, TurnOptions>([[10, { promptParent: `a8` }]]);
  await withTranscript(buildSession(TURNS, special), async (provider) => {
    const full = await provider.fetchHistory(SESSION_ID, { providerSessionId: SESSION_ID, limit: PAGE, offset: 0 });
    const tail = await provider.fetchLatestPageFromTail(SESSION_ID, { providerSessionId: SESSION_ID, limit: PAGE, offset: 0 });
    assert.ok(tail);
    assert.deepEqual(tail.messages, full.messages);
  });
});

test('a background job launched before the window', { concurrency: false }, async (t) => {
  await t.test('notifying before the page: the tail page is the full read\'s', async () => {
    const special = new Map<number, TurnOptions>([[2, { background: true }], [TURNS - 60, { notifyFor: 2 }]]);
    await withTranscript(buildSession(TURNS, special), async (provider) => {
      const full = await provider.fetchHistory(SESSION_ID, { providerSessionId: SESSION_ID, limit: PAGE, offset: 0 });
      const tail = await provider.fetchLatestPageFromTail(SESSION_ID, { providerSessionId: SESSION_ID, limit: PAGE, offset: 0 });
      assert.ok(tail, 'the stray notification lies before the page');
      assert.deepEqual(tail.messages, full.messages);
    });
  });

  await t.test('notifying inside the page: only the full read can fold it', async () => {
    const special = new Map<number, TurnOptions>([[2, { background: true }], [TURNS - 3, { notifyFor: 2 }]]);
    await withTranscript(buildSession(TURNS, special), async (provider) => {
      assert.equal(await provider.fetchLatestPageFromTail(SESSION_ID, { providerSessionId: SESSION_ID, limit: PAGE, offset: 0 }), null);
    });
  });
});

test('a task-tracker call far back widens the window to it', { concurrency: false }, async () => {
  // The checklist replays every task call from the first one, so the window
  // must start at that row; the page then equals the full read's.
  await withTranscript(buildSession(TURNS, taskSession()), async (provider) => {
    const full = await provider.fetchHistory(SESSION_ID, { providerSessionId: SESSION_ID, limit: PAGE, offset: 0 });
    const tail = await provider.fetchLatestPageFromTail(SESSION_ID, { providerSessionId: SESSION_ID, limit: PAGE, offset: 0 });
    assert.ok(tail);
    assert.deepEqual(tail.messages, full.messages);
  });
});

test('a transcript rewritten shorter is scanned for task calls again', { concurrency: false }, async () => {
  await withTranscript(buildSession(TURNS), async (provider) => {
    // First open: no task call anywhere; the scan result is kept for the file.
    assert.ok(await provider.fetchLatestPageFromTail(SESSION_ID, { providerSessionId: SESSION_ID, limit: PAGE, offset: 0 }));

    const session = sessionsDb.getSessionById(SESSION_ID);
    assert.ok(session?.jsonl_path);
    const rewritten = buildSession(TURNS - 10, taskSession(TURNS - 10));
    await writeFile(session.jsonl_path, `${rewritten.join('\n')}\n`, 'utf8');

    const full = await provider.fetchHistory(SESSION_ID, { providerSessionId: SESSION_ID, limit: PAGE, offset: 0 });
    const tail = await provider.fetchLatestPageFromTail(SESSION_ID, { providerSessionId: SESSION_ID, limit: PAGE, offset: 0 });
    assert.ok(tail);
    assert.deepEqual(tail.messages, full.messages);
  });
});
