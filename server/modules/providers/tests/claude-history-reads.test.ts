import assert from 'node:assert/strict';
import nodeFs from 'node:fs';
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import type { AnyRecord, NormalizedMessage } from '@/shared/types.js';

/**
 * What opening a session reads from disk.
 *
 * A session of 250 MB that had spawned 550 agents took most of ten seconds to
 * open, and as long again every time a row was added to it: its transcript
 * and every agent's were read whole for each page of twenty rows. These tests
 * hold the reads to what a page needs.
 */

const PROJECT_PATH = '/tmp/history-reads-project';

/** Runs one test in a scratch folder for its transcripts. */
async function withTranscriptFolder(runTest: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'claude-history-reads-'));
  try {
    await runTest(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Runs one test against a fresh database and a scratch folder for its transcripts. */
async function withIsolatedSessions(runTest: (directory: string) => Promise<void>): Promise<void> {
  await withTranscriptFolder(async (directory) => {
    const previousDatabasePath = process.env.DATABASE_PATH;
    closeConnection();
    process.env.DATABASE_PATH = path.join(directory, 'auth.db');
    await initializeDatabase();

    try {
      await runTest(directory);
    } finally {
      chatRunRegistry.clearAll();
      closeConnection();
      if (previousDatabasePath === undefined) {
        delete process.env.DATABASE_PATH;
      } else {
        process.env.DATABASE_PATH = previousDatabasePath;
      }
    }
  });
}

/**
 * Builds the lines of one Claude transcript, turn by turn. Each conversation
 * row is the child of the one before it, as the CLI writes them, and a turn's
 * ids and times depend only on its number, so two transcripts with the same
 * turns read the same whatever else is written between them.
 */
function createTranscript(directory: string, sessionId: string) {
  const transcriptPath = path.join(directory, `${sessionId}.jsonl`);
  let turn = 0;
  let parentUuid: string | null = null;

  const conversationRow = (uuid: string, second: number, fields: AnyRecord): string => {
    const row = {
      ...fields,
      uuid,
      parentUuid,
      sessionId,
      cwd: PROJECT_PATH,
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString(),
    };
    parentUuid = uuid;
    return JSON.stringify(row);
  };

  return {
    transcriptPath,

    /** A prompt and its answer: two rows of history, `text` and `reply to <text>`. */
    textTurn(text: string): string[] {
      turn += 1;
      return [
        conversationRow(`turn-${turn}-user`, turn * 10, {
          type: 'user',
          message: { role: 'user', content: [{ type: 'text', text }] },
        }),
        conversationRow(`turn-${turn}-assistant`, turn * 10 + 1, {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: `reply to ${text}` }] },
        }),
      ];
    },

    /** A call to an agent that ran to its end in the turn: one row of history, its card. */
    agentTurn(agentId: string): string[] {
      turn += 1;
      return [
        conversationRow(`turn-${turn}-call`, turn * 10, {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: `toolu_${agentId}`, name: 'Agent', input: { description: `Task of ${agentId}` } }],
          },
        }),
        conversationRow(`turn-${turn}-result`, turn * 10 + 1, {
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: `toolu_${agentId}`, content: `Answer of ${agentId}` }],
          },
          toolUseResult: { status: 'completed', agentId, description: `Task of ${agentId}` },
        }),
      ];
    },

    /** A conversation row of any other shape, linked into the conversation like the rest. */
    linkedRow(uuid: string, fields: AnyRecord): string {
      return conversationRow(uuid, turn * 10 + 5, fields);
    },

    async write(lines: string[]): Promise<void> {
      await writeFile(transcriptPath, lines.map((line) => `${line}\n`).join(''), 'utf8');
    },

    async append(lines: string[]): Promise<void> {
      await appendFile(transcriptPath, lines.map((line) => `${line}\n`).join(''), 'utf8');
    },
  };
}

const agentTranscriptPath = (directory: string, sessionId: string, agentId: string): string =>
  path.join(directory, sessionId, 'subagents', `agent-${agentId}.jsonl`);

const agentStep = (sessionId: string, text: string): string => `${JSON.stringify({
  type: 'assistant',
  sessionId,
  timestamp: '2026-01-01T00:00:00.000Z',
  message: { role: 'assistant', model: 'claude-agent-model', content: [{ type: 'text', text }] },
})}\n`;

/** Writes the transcript an agent leaves beside its session's, with one step in it. */
async function writeAgentTranscript(directory: string, sessionId: string, agentId: string): Promise<string> {
  const transcriptPath = agentTranscriptPath(directory, sessionId, agentId);
  await mkdir(path.dirname(transcriptPath), { recursive: true });
  await writeFile(transcriptPath, agentStep(sessionId, `${agentId} step 1`), 'utf8');
  await writeFile(
    transcriptPath.replace(/\.jsonl$/, '.meta.json'),
    JSON.stringify({ agentType: 'Explore', description: `Task of ${agentId}` }),
    'utf8',
  );
  return transcriptPath;
}

type FileRead = { filePath: string; start: number; stream: nodeFs.ReadStream };

/**
 * Notes every file opened for reading while `run` runs: which file, from which
 * byte, and how much of it was read.
 */
async function watchFileReads<T>(run: () => Promise<T>): Promise<{ result: T; reads: FileRead[] }> {
  const reads: FileRead[] = [];
  const createReadStream = nodeFs.createReadStream;
  (nodeFs as { createReadStream: unknown }).createReadStream = (
    filePath: nodeFs.PathLike,
    options?: { start?: number },
  ) => {
    const stream = createReadStream(filePath, options as Parameters<typeof createReadStream>[1]);
    reads.push({ filePath: String(filePath), start: options?.start ?? 0, stream });
    return stream;
  };

  try {
    return { result: await run(), reads };
  } finally {
    nodeFs.createReadStream = createReadStream;
  }
}

const baseNames = (reads: FileRead[]): string[] => reads.map((read) => path.basename(read.filePath)).sort();

const contents = (messages: NormalizedMessage[]): unknown[] =>
  messages.map((message) => (message.kind === 'tool_use' ? `card of ${message.subagent?.id}` : message.content));

const timelineOf = (message: NormalizedMessage | undefined): unknown[] | undefined =>
  message?.subagentTools?.map((step) => step.content);

test('a page of history reads the transcripts of the agents it shows, and no others', async () => {
  await withTranscriptFolder(async (directory) => {
    const sessionId = 'agents-on-a-page';
    const transcript = createTranscript(directory, sessionId);
    await transcript.write([
      ...transcript.agentTurn('agent-a'),
      ...transcript.textTurn('one'),
      ...transcript.agentTurn('agent-b'),
      ...transcript.textTurn('two'),
      ...transcript.agentTurn('agent-c'),
    ]);
    for (const agentId of ['agent-a', 'agent-b', 'agent-c']) {
      await writeAgentTranscript(directory, sessionId, agentId);
    }
    const provider = new ClaudeSessionsProvider();
    const options = { providerSessionId: sessionId, transcriptPath: transcript.transcriptPath };

    const newest = await watchFileReads(() => provider.fetchHistory(sessionId, { ...options, limit: 2, offset: 0 }));

    assert.equal(newest.result.total, 7);
    assert.deepEqual(contents(newest.result.messages), ['reply to two', 'card of agent-c']);
    const card = newest.result.messages[1];
    assert.deepEqual(timelineOf(card), ['agent-c step 1']);
    assert.deepEqual(card.subagent, {
      id: 'agent-c',
      name: 'Explore',
      type: 'Explore',
      description: 'Task of agent-c',
      model: 'claude-agent-model',
      activityCount: 1,
      status: 'completed',
    });
    assert.deepEqual(baseNames(newest.reads), ['agent-agent-c.jsonl', `${sessionId}.jsonl`]);

    // An older page shows another agent, and reads that one.
    const older = await watchFileReads(() => provider.fetchHistory(sessionId, { ...options, limit: 2, offset: 3 }));

    assert.deepEqual(contents(older.result.messages), ['reply to one', 'card of agent-b']);
    assert.deepEqual(timelineOf(older.result.messages[1]), ['agent-b step 1']);
    assert.deepEqual(baseNames(older.reads), ['agent-agent-b.jsonl']);

    // The whole history shows them all.
    const whole = await provider.fetchHistory(sessionId, options);
    assert.deepEqual(
      whole.messages.filter((message) => message.subagent).map(timelineOf),
      [['agent-a step 1'], ['agent-b step 1'], ['agent-c step 1']],
    );
  });
});

test('an agent transcript is read once, and again when the agent has done more', async () => {
  await withTranscriptFolder(async (directory) => {
    const sessionId = 'agent-read-once';
    const transcript = createTranscript(directory, sessionId);
    await transcript.write(transcript.agentTurn('agent-a'));
    const agentPath = await writeAgentTranscript(directory, sessionId, 'agent-a');
    const provider = new ClaudeSessionsProvider();
    const readPage = () => provider.fetchHistory(sessionId, {
      providerSessionId: sessionId,
      transcriptPath: transcript.transcriptPath,
      limit: 20,
      offset: 0,
    });

    const first = await watchFileReads(readPage);
    assert.deepEqual(timelineOf(first.result.messages[0]), ['agent-a step 1']);
    assert.deepEqual(baseNames(first.reads), ['agent-agent-a.jsonl', `${sessionId}.jsonl`]);

    const second = await watchFileReads(readPage);
    assert.deepEqual(timelineOf(second.result.messages[0]), ['agent-a step 1']);
    assert.deepEqual(baseNames(second.reads), [], 'nothing changed, so nothing is read');

    await appendFile(agentPath, agentStep(sessionId, 'agent-a step 2'), 'utf8');

    const third = await watchFileReads(readPage);
    assert.deepEqual(timelineOf(third.result.messages[0]), ['agent-a step 1', 'agent-a step 2']);
    assert.equal(third.result.messages[0].subagent?.activityCount, 2);
    assert.deepEqual(baseNames(third.reads), ['agent-agent-a.jsonl']);
  });
});

test('an agent transcript that could not be read is read again, not remembered as empty', async () => {
  await withTranscriptFolder(async (directory) => {
    const sessionId = 'agent-read-failed';
    const transcript = createTranscript(directory, sessionId);
    await transcript.write(transcript.agentTurn('agent-a'));
    const agentPath = await writeAgentTranscript(directory, sessionId, 'agent-a');
    const provider = new ClaudeSessionsProvider();
    const readPage = () => provider.fetchHistory(sessionId, {
      providerSessionId: sessionId,
      transcriptPath: transcript.transcriptPath,
      limit: 20,
      offset: 0,
    });

    // The disk gives an error for the agent's file, this once.
    const createReadStream = nodeFs.createReadStream;
    (nodeFs as { createReadStream: unknown }).createReadStream = (
      filePath: nodeFs.PathLike,
      options?: Parameters<typeof createReadStream>[1],
    ) => {
      const stream = createReadStream(filePath, options);
      if (String(filePath) === agentPath) {
        stream.destroy(Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' }));
      }
      return stream;
    };
    let failed;
    try {
      failed = await readPage();
    } finally {
      nodeFs.createReadStream = createReadStream;
    }

    // The page still comes, with a card that has no steps to show.
    assert.deepEqual(contents(failed.messages), ['card of agent-a']);
    assert.equal(timelineOf(failed.messages[0]), undefined);

    // The file has not changed, and it is read all the same.
    const retried = await watchFileReads(readPage);
    assert.deepEqual(timelineOf(retried.result.messages[0]), ['agent-a step 1']);
    assert.deepEqual(baseNames(retried.reads), ['agent-agent-a.jsonl']);
  });
});

test('rows added to a transcript are read without reading the rest of it again', async () => {
  await withTranscriptFolder(async (directory) => {
    const sessionId = 'rows-added';
    const transcript = createTranscript(directory, sessionId);
    await transcript.write([...transcript.textTurn('one'), ...transcript.textTurn('two')]);
    const provider = new ClaudeSessionsProvider();
    const options = { providerSessionId: sessionId, transcriptPath: transcript.transcriptPath };

    const before = await provider.fetchHistory(sessionId, options);
    assert.deepEqual(contents(before.messages), ['one', 'reply to one', 'two', 'reply to two']);

    const sizeBefore = (await stat(transcript.transcriptPath)).size;
    await transcript.append(transcript.textTurn('three'));
    const sizeAfter = (await stat(transcript.transcriptPath)).size;

    const after = await watchFileReads(() => provider.fetchHistory(sessionId, options));

    assert.deepEqual(
      contents(after.result.messages),
      ['one', 'reply to one', 'two', 'reply to two', 'three', 'reply to three'],
    );
    assert.equal(after.reads.length, 1);
    assert.equal(after.reads[0].start, sizeBefore, 'the read starts where the last one ended');
    assert.equal(after.reads[0].stream.bytesRead, sizeAfter - sizeBefore);

    // Read in two goes, the history is the one a single read of the file gives.
    const copyDirectory = path.join(directory, 'copy');
    await mkdir(copyDirectory);
    const copyPath = path.join(copyDirectory, `${sessionId}.jsonl`);
    await copyFile(transcript.transcriptPath, copyPath);
    const readWhole = await provider.fetchHistory(sessionId, { providerSessionId: sessionId, transcriptPath: copyPath });
    assert.deepEqual(after.result, readWhole);
  });
});

test('an append and a rewrite are told apart in a transcript that takes several reads', async () => {
  await withTranscriptFolder(async (directory) => {
    // The file is read 256 KB at a time. What tells an append from a rewrite
    // is the last 4 KB before the end of the last whole row, and in this test
    // that row ends a hundred bytes into a read, so the 4 KB lie in two reads.
    const READ_BYTES = 256 * 1024;
    const bytesOf = (lines: string[]): number =>
      lines.reduce((total, line) => total + Buffer.byteLength(line) + 1, 0);

    const sessionId = 'rows-added-across-reads';
    const transcript = createTranscript(directory, sessionId);
    const provider = new ClaudeSessionsProvider();
    const options = { providerSessionId: sessionId, transcriptPath: transcript.transcriptPath };
    const readNewest = () => watchFileReads(() => provider.fetchHistory(sessionId, { ...options, limit: 2, offset: 0 }));
    const sizeNow = async () => (await stat(transcript.transcriptPath)).size;

    // Two rows, the first ending within the first read and the second just
    // after it.
    const emptyTurnBytes = bytesOf(createTranscript(directory, sessionId).textTurn(''));
    await transcript.write(transcript.textTurn('x'.repeat(Math.ceil((READ_BYTES + 100 - emptyTurnBytes) / 2))));
    const firstSize = await sizeNow();
    assert.ok(firstSize >= READ_BYTES + 100 && firstSize <= READ_BYTES + 101, `the file is ${firstSize} bytes`);
    assert.equal((await provider.fetchHistory(sessionId, options)).total, 2);

    // One row is added, as long. The first read of it has no end of a row in
    // it at all.
    const shortRow = transcript.linkedRow('long-row', {
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: 'LONG' }] },
    });
    const longRow = shortRow.replace('LONG', 'y'.repeat(READ_BYTES + 100 - bytesOf([shortRow]) + 4));
    await transcript.append([longRow]);
    const secondSize = await sizeNow();
    assert.equal(secondSize, firstSize + READ_BYTES + 100);

    const afterLongRow = await readNewest();
    assert.equal(afterLongRow.result.total, 3);
    assert.equal(afterLongRow.reads.length, 1);
    assert.equal(afterLongRow.reads[0].start, firstSize, 'the read starts where the first one ended');

    // The file is written anew with one letter changed, 2,000 bytes before
    // the end of the long row and so in the read before the one the row ends
    // in, and with a turn after it. That is not an append.
    const written = await readFile(transcript.transcriptPath);
    written[secondSize - 2000] = 'Y'.charCodeAt(0);
    const turnAfter = transcript.textTurn('one more').map((line) => `${line}\n`).join('');
    await writeFile(transcript.transcriptPath, Buffer.concat([written, Buffer.from(turnAfter)]));

    const afterRewrite = await watchFileReads(() => provider.fetchHistory(sessionId, options));
    assert.deepEqual(contents(afterRewrite.result.messages.slice(-2)), ['one more', 'reply to one more']);
    assert.equal(afterRewrite.result.total, 5);
    assert.ok(String(afterRewrite.result.messages[2].content).includes('Y'), 'the row is the one in the file now');
    assert.deepEqual(afterRewrite.reads.map((read) => read.start), [0]);
  });
});

test('a transcript that was written anew is read from its start', async () => {
  await withTranscriptFolder(async (directory) => {
    const sessionId = 'written-anew';
    const provider = new ClaudeSessionsProvider();
    const transcript = createTranscript(directory, sessionId);
    const options = { providerSessionId: sessionId, transcriptPath: transcript.transcriptPath };
    const readContents = async () => contents((await provider.fetchHistory(sessionId, options)).messages);

    await transcript.write(transcript.textTurn('first draft'));
    assert.deepEqual(await readContents(), ['first draft', 'reply to first draft']);

    // Longer than what was read, and different from its first byte on.
    const longer = createTranscript(directory, sessionId);
    await longer.write([...longer.textTurn('other words'), ...longer.textTurn('and more')]);
    assert.deepEqual(await readContents(), ['other words', 'reply to other words', 'and more', 'reply to and more']);

    // The same size as what was read, with other text in it. Only its time
    // tells the two apart, and a clock can stand still between two writes, so
    // the time is set here.
    const sameSize = createTranscript(directory, sessionId);
    await sameSize.write([...sameSize.textTurn('OTHER WORDS'), ...sameSize.textTurn('AND MORE')]);
    const later = new Date(Date.now() + 60_000);
    await utimes(transcript.transcriptPath, later, later);
    assert.deepEqual(await readContents(), ['OTHER WORDS', 'reply to OTHER WORDS', 'AND MORE', 'reply to AND MORE']);

    // Shorter than what was read.
    const shorter = createTranscript(directory, sessionId);
    await shorter.write(shorter.textTurn('short'));
    assert.deepEqual(await readContents(), ['short', 'reply to short']);
  });
});

test('a transcript written anew just as its read ends is not taken for one that only grew', async () => {
  await withTranscriptFolder(async (directory) => {
    const sessionId = 'written-anew-at-read-end';
    const provider = new ClaudeSessionsProvider();
    const transcript = createTranscript(directory, sessionId);
    const options = { providerSessionId: sessionId, transcriptPath: transcript.transcriptPath };
    const readContents = async () => contents((await provider.fetchHistory(sessionId, options)).messages);
    await transcript.write(transcript.textTurn('old words'));

    // Other text of the same length in the rows that were read, and a turn after them.
    const anew = createTranscript(directory, sessionId);
    const linesAnew = [...anew.textTurn('NEW WORDS'), ...anew.textTurn('added')];

    // The file is written anew when the read has taken its last byte, before
    // the reader has done anything else with the file.
    const createReadStream = nodeFs.createReadStream;
    (nodeFs as { createReadStream: unknown }).createReadStream = (
      filePath: nodeFs.PathLike,
      streamOptions?: Parameters<typeof createReadStream>[1],
    ) => {
      const stream = createReadStream(filePath, streamOptions);
      if (String(filePath) === transcript.transcriptPath) {
        stream.once('end', () => {
          nodeFs.writeFileSync(transcript.transcriptPath, linesAnew.map((line) => `${line}\n`).join(''), 'utf8');
        });
      }
      return stream;
    };
    try {
      assert.deepEqual(await readContents(), ['old words', 'reply to old words']);
    } finally {
      nodeFs.createReadStream = createReadStream;
    }

    assert.deepEqual(await readContents(), ['NEW WORDS', 'reply to NEW WORDS', 'added', 'reply to added']);
  });
});

test('a row that is still being written is shown once, when it is whole', async () => {
  await withTranscriptFolder(async (directory) => {
    const sessionId = 'row-being-written';
    const provider = new ClaudeSessionsProvider();
    const transcript = createTranscript(directory, sessionId);
    const options = { providerSessionId: sessionId, transcriptPath: transcript.transcriptPath };
    const readContents = async () => contents((await provider.fetchHistory(sessionId, options)).messages);

    const [prompt, answer] = transcript.textTurn('one');
    const half = Math.floor(answer.length / 2);
    await writeFile(transcript.transcriptPath, `${prompt}\n${answer.slice(0, half)}`, 'utf8');
    assert.deepEqual(await readContents(), ['one']);

    // The rest of the row arrives, still with no newline after it: a last row
    // needs none to be shown.
    await appendFile(transcript.transcriptPath, answer.slice(half), 'utf8');
    assert.deepEqual(await readContents(), ['one', 'reply to one']);

    await appendFile(transcript.transcriptPath, `\n${transcript.textTurn('two').join('\n')}\n`, 'utf8');
    assert.deepEqual(await readContents(), ['one', 'reply to one', 'two', 'reply to two']);
  });
});

test('a launch gains its outcome on a later read, and what was read before stays as it was', async () => {
  await withTranscriptFolder(async (directory) => {
    const sessionId = 'launch-outcome';
    // No run of the session is up: an agent that has not reported is stopped.
    const provider = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
    const transcript = createTranscript(directory, sessionId);
    const options = { providerSessionId: sessionId, transcriptPath: transcript.transcriptPath };

    await transcript.write([
      transcript.linkedRow('launch-call', {
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_bg', name: 'Agent', input: {} }] },
      }),
      transcript.linkedRow('launch-result', {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_bg', content: 'Async agent launched successfully.' }],
        },
        toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'agent-bg', description: 'Background task' },
      }),
    ]);

    const launched = await provider.fetchHistory(sessionId, options);
    assert.equal(launched.messages.length, 1);
    assert.equal(launched.messages[0].subagent?.status, 'stopped');
    assert.equal(launched.messages[0].toolResult?.content, '');
    const launchedAsRead = structuredClone(launched);

    await transcript.append([
      transcript.linkedRow('launch-report', {
        type: 'user',
        message: {
          role: 'user',
          content: '<task-notification>\n<tool-use-id>toolu_bg</tool-use-id>\n<status>completed</status>\n'
            + '<summary>Finished</summary>\n<result>The answer</result>\n</task-notification>',
        },
      }),
    ]);

    const reported = await provider.fetchHistory(sessionId, options);
    assert.equal(reported.messages.length, 1, 'the report is shown on the card, not as a row of its own');
    assert.equal(reported.messages[0].subagent?.status, 'completed');
    assert.equal(reported.messages[0].toolResult?.content, 'The answer');
    assert.deepEqual(launched, launchedAsRead, 'a history that was handed out is not changed by a later read');

    // Read again with nothing new, the outcome is the same.
    assert.deepEqual(await provider.fetchHistory(sessionId, options), reported);
  });
});

test('rows the history has no use for change nothing in it', async () => {
  await withTranscriptFolder(async (directory) => {
    const sessionId = 'bookkeeping-rows';
    const provider = new ClaudeSessionsProvider();
    const bookkeeping = (type: string, fields: AnyRecord = {}): string => JSON.stringify({ type, sessionId, ...fields });

    const plainDirectory = path.join(directory, 'plain');
    const busyDirectory = path.join(directory, 'busy');
    await mkdir(plainDirectory);
    await mkdir(busyDirectory);

    const steered = {
      type: 'attachment',
      attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'steered in', source_uuid: 'steered-source' },
    };

    const plain = createTranscript(plainDirectory, sessionId);
    await plain.write([
      ...plain.textTurn('one'),
      plain.linkedRow('steered', steered),
      ...plain.textTurn('two'),
    ]);

    // The same conversation as a current CLI writes it: its own records
    // between the turns, and attachments that are no part of what is shown.
    const busy = createTranscript(busyDirectory, sessionId);
    await busy.write([
      bookkeeping('mode', { mode: 'normal' }),
      ...busy.textTurn('one'),
      bookkeeping('api-request', { request: { uuid: 'not a row id', text: 'x'.repeat(2000) } }),
      bookkeeping('data-flow-records', { records: [{ toolUseResult: 'not a tool result' }] }),
      JSON.stringify({ type: 'file-history-snapshot', messageId: 'turn-1-user', snapshot: { files: {} } }),
      bookkeeping('queue-operation', { operation: 'enqueue', content: 'not a task notification' }),
      busy.linkedRow('instructions', { type: 'attachment', attachment: { type: 'instructions', text: 'y'.repeat(2000) } }),
      busy.linkedRow('steered', steered),
      ...busy.textTurn('two'),
      bookkeeping('cost-state', { cost: 1 }),
      '',
    ]);

    const readHistory = (transcriptPath: string) => provider.fetchHistory(sessionId, { providerSessionId: sessionId, transcriptPath });
    const plainHistory = await readHistory(plain.transcriptPath);

    assert.deepEqual(
      contents(plainHistory.messages),
      ['one', 'reply to one', 'steered in', 'two', 'reply to two'],
    );
    assert.deepEqual(await readHistory(busy.transcriptPath), plainHistory);
  });
});

test('the sessions service sends a page with the timelines of its agents, and reads only those', { concurrency: false }, async () => {
  await withIsolatedSessions(async (directory) => {
    const sessionId = 'service-agents-on-a-page';
    const transcript = createTranscript(directory, sessionId);
    await transcript.write([
      ...transcript.agentTurn('agent-a'),
      ...transcript.textTurn('one'),
      ...transcript.agentTurn('agent-b'),
    ]);
    await writeAgentTranscript(directory, sessionId, 'agent-a');
    await writeAgentTranscript(directory, sessionId, 'agent-b');
    sessionsDb.createSession(
      sessionId,
      'claude',
      PROJECT_PATH,
      'Agents on a page',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:01:00.000Z',
      transcript.transcriptPath,
    );

    const newest = await watchFileReads(() => sessionsService.fetchHistory(sessionId, { limit: 2, offset: 0 }));

    assert.equal(newest.result.total, 4);
    assert.deepEqual(contents(newest.result.messages), ['reply to one', 'card of agent-b']);
    assert.deepEqual(timelineOf(newest.result.messages[1]), ['agent-b step 1']);
    assert.equal(newest.result.messages[1].subagent?.type, 'Explore');
    assert.deepEqual(baseNames(newest.reads), ['agent-agent-b.jsonl', `${sessionId}.jsonl`]);

    // The page before it comes from the history that is kept, and its agent
    // is read then.
    const older = await watchFileReads(() => sessionsService.fetchHistory(sessionId, { limit: 2, offset: 2 }));

    assert.deepEqual(contents(older.result.messages), ['card of agent-a', 'one']);
    assert.deepEqual(timelineOf(older.result.messages[0]), ['agent-a step 1']);
    assert.deepEqual(baseNames(older.reads), ['agent-agent-a.jsonl']);

    // With no limit, every card has its timeline.
    const whole = await sessionsService.fetchHistory(sessionId);
    assert.deepEqual(
      whole.messages.filter((message) => message.subagent).map(timelineOf),
      [['agent-a step 1'], ['agent-b step 1']],
    );
  });
});

test('an agent of a part of the conversation whose context was cleared keeps its timeline', { concurrency: false }, async () => {
  await withIsolatedSessions(async (directory) => {
    const sessionId = 'cleared-part-agents';
    const index = (providerSessionId: string, transcriptPath: string) => sessionsDb.createSession(
      providerSessionId,
      'claude',
      PROJECT_PATH,
      'Cleared part',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:01:00.000Z',
      transcriptPath,
    );

    const firstPart = createTranscript(directory, sessionId);
    await firstPart.write([...firstPart.agentTurn('agent-a'), ...firstPart.textTurn('one')]);
    await writeAgentTranscript(directory, sessionId, 'agent-a');
    index(sessionId, firstPart.transcriptPath);

    assert.deepEqual(await sessionsService.clearSessionContext(sessionId), { sessionId, cleared: true });

    // The next run has a provider session, and so a transcript and agents, of its own.
    const secondPart = createTranscript(directory, 'second-context');
    await secondPart.write([...secondPart.textTurn('two'), ...secondPart.agentTurn('agent-b')]);
    await writeAgentTranscript(directory, 'second-context', 'agent-b');
    sessionsDb.assignProviderSessionId(sessionId, 'second-context');
    index('second-context', secondPart.transcriptPath);

    const whole = await sessionsService.fetchHistory(sessionId);
    assert.deepEqual(
      contents(whole.messages),
      ['card of agent-a', 'one', 'reply to one', 'Context cleared', 'two', 'reply to two', 'card of agent-b'],
    );
    assert.deepEqual(timelineOf(whole.messages[0]), ['agent-a step 1']);
    assert.deepEqual(timelineOf(whole.messages[6]), ['agent-b step 1']);

    // A page that holds neither card reads neither agent.
    const middle = await watchFileReads(() => sessionsService.fetchHistory(sessionId, { limit: 3, offset: 2 }));
    assert.deepEqual(contents(middle.result.messages), ['reply to one', 'Context cleared', 'two']);
    assert.deepEqual(baseNames(middle.reads), []);

    const oldest = await sessionsService.fetchHistory(sessionId, { limit: 1, offset: 6 });
    assert.deepEqual(contents(oldest.messages), ['card of agent-a']);
    assert.deepEqual(timelineOf(oldest.messages[0]), ['agent-a step 1']);
  });
});
