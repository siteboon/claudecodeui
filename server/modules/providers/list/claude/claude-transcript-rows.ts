import fs from 'node:fs';
import fsp from 'node:fs/promises';

import type { AnyRecord } from '@/shared/types.js';
import { isClaudeNonTurnMessageRow, readObjectRecord } from '@/shared/utils.js';

/**
 * The rows of Claude transcripts, kept between reads.
 *
 * A transcript is only ever appended to, and a long one is hundreds of
 * megabytes. Reading it whole each time it changed made every history request
 * of a session that is being written to cost seconds of parsing, for a page of
 * twenty rows. So the rows of a transcript are kept after it is read, and the
 * next read parses only what was added since.
 *
 * Every conversation row names its predecessor in `parentUuid`, so a
 * conversation is a path through the file and not the whole of it: editing a
 * sent message makes a second path appear beside the first. The rows are
 * returned in file order for the reader to follow that path.
 *
 * Only what the history reader uses is kept: see `readHistoryRow`.
 */

/** Row types the history reader acts on by their type alone. */
const HISTORY_ROW_TYPES = new Set([
  'user',
  'assistant',
  'attachment',
  'system',
  'progress',
  'last-prompt',
  'queue-operation',
  // Shapes of older transcripts and of the live stream.
  'thinking',
  'tool_use',
  'tool_result',
  'content_block_delta',
  'content_block_stop',
]);

/** The type of a row whose first key is `type`, which is how the CLI writes its bookkeeping rows. */
const LEADING_ROW_TYPE = /^\{"type":"([^"\\]*)"/;

/** How much of a line's start is looked at for its type. No type the CLI writes is near as long. */
const LEADING_ROW_TYPE_BYTES = 96;

/**
 * True for a line that holds no row the history reader would keep, told from
 * its bytes: it is neither decoded nor parsed.
 *
 * Two in five bytes of a long transcript are the CLI's own bookkeeping: a
 * record of each API request, file snapshots, cost and mode stamps. Such a row
 * is kept by `readHistoryRow` only when it has a `uuid` or a `toolUseResult`,
 * so a line that names such a type first and holds neither word anywhere is
 * dropped whatever else is in it.
 */
function isBookkeepingLine(line: Buffer): boolean {
  const type = LEADING_ROW_TYPE.exec(line.toString('latin1', 0, LEADING_ROW_TYPE_BYTES))?.[1];
  return type !== undefined
    && !HISTORY_ROW_TYPES.has(type)
    && !line.includes('"uuid"')
    && !line.includes('"toolUseResult"');
}

/**
 * Returns what the history reader needs of one parsed transcript row, or null
 * when it needs nothing of it.
 *
 * The reader uses a row in four ways: as a turn to show (a `message`, an
 * attachment that is a steered message, a compaction), as a link of the
 * conversation graph (any row with a `uuid`, and the `last-prompt` stamps), as
 * the outcome of background work (`toolUseResult`, and a task notification in
 * a `queue-operation`), and for its token usage (an assistant turn). A row
 * that is none of those changes nothing in the history, and is not kept.
 *
 * An attachment row is a link of the graph whatever it holds, but only a
 * `queued_command` is ever read. The others (instructions, skill listings,
 * hook output) keep their type and lose their payload, which is a tenth of a
 * long transcript.
 */
function readHistoryRow(row: AnyRecord, providerSessionId: string): AnyRecord | null {
  if (row.sessionId !== providerSessionId || isClaudeNonTurnMessageRow(row)) {
    return null;
  }

  if (row.type === 'attachment') {
    const attachment = readObjectRecord(row.attachment);
    return attachment && attachment.type !== 'queued_command'
      ? { ...row, attachment: { type: attachment.type } }
      : row;
  }

  if (row.message != null || typeof row.uuid === 'string' || row.toolUseResult !== undefined) {
    return row;
  }

  if (row.type === 'queue-operation') {
    return typeof row.content === 'string' && row.content.trimStart().startsWith('<task-notification>')
      ? row
      : null;
  }

  return typeof row.type === 'string' && !HISTORY_ROW_TYPES.has(row.type) ? null : row;
}

/** Reads the bytes of one line of a transcript into the row kept of it, if any. */
function readHistoryLine(line: Buffer, providerSessionId: string): AnyRecord | null {
  if (isBookkeepingLine(line)) {
    return null;
  }

  // A blank line, and the `\r` of a line that ends in `\r\n`, are white space
  // to the parser.
  try {
    return readHistoryRow(JSON.parse(line.toString('utf8')) as AnyRecord, providerSessionId);
  } catch {
    // A row can be half-written while the CLI is streaming into the file.
    return null;
  }
}

type RetainedTranscript = {
  /** Which file the rows were read from: a replaced file is read from its start. */
  dev: number;
  ino: number;
  /** Size and modification time when it was last read. Unchanged means nothing new. */
  size: number;
  mtimeMs: number;
  /** Where the next read starts: the byte after the last whole line that was read. */
  parsedBytes: number;
  /**
   * The bytes before `parsedBytes`, to tell an append from a rewrite. They are
   * the ones the rows were read from, not the file's as it was a moment later.
   */
  endBytes: Buffer;
  rows: AnyRecord[];
  /**
   * The row of a last line that has no newline yet. It is part of what is
   * returned, but the line is read again next time: it may be half of a row
   * that is still being written.
   */
  unfinishedRow: AnyRecord | null;
  /** Bytes of the lines whose rows are kept: what the entry costs against the budget. */
  retainedBytes: number;
};

/** How many bytes before the read position are compared to tell an append from a rewrite. */
const END_CHECK_BYTES = 4096;

const READ_CHUNK_BYTES = 256 * 1024;

/** What a kept attachment row costs once its payload is gone. */
const SLIMMED_ROW_BYTES = 512;

/**
 * How much transcript is kept, counted in bytes of the lines whose rows are
 * kept, which is close to what they take in memory. A transcript of 250 MB
 * keeps about half of that, so this holds one such and several ordinary ones.
 * The newest transcript is kept even when it is larger than this by itself:
 * dropping it would only make the next request read the same file again.
 */
const MAX_RETAINED_BYTES = 192 * 1024 * 1024;
const MAX_RETAINED_TRANSCRIPTS = 8;

const retainedTranscripts = new Map<string, RetainedTranscript>();
const readsInProgress = new Map<string, Promise<AnyRecord[]>>();

function dropTranscriptsOverBudget(): void {
  let totalBytes = 0;
  for (const transcript of retainedTranscripts.values()) {
    totalBytes += transcript.retainedBytes;
  }

  // Oldest first: the map is kept in order of last use.
  for (const [key, transcript] of retainedTranscripts) {
    if (
      retainedTranscripts.size <= 1
      || (totalBytes <= MAX_RETAINED_BYTES && retainedTranscripts.size <= MAX_RETAINED_TRANSCRIPTS)
    ) {
      break;
    }
    totalBytes -= transcript.retainedBytes;
    retainedTranscripts.delete(key);
  }
}

/** Reads `length` bytes of a file that end at `end`. */
async function readBytesBefore(filePath: string, end: number, length: number): Promise<Buffer> {
  const handle = await fsp.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, end - length);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * Whether the file still holds, just before the point it was read to, the
 * bytes that were read there. The CLI only appends, so they are there unless
 * the file was written anew, and then its rows must all be read again.
 */
async function endsAsWhenRead(filePath: string, transcript: RetainedTranscript): Promise<boolean> {
  try {
    const current = await readBytesBefore(filePath, transcript.parsedBytes, transcript.endBytes.length);
    return current.equals(transcript.endBytes);
  } catch {
    return false;
  }
}

/**
 * The last `END_CHECK_BYTES` of `before` followed by `added`, in a buffer of
 * their own: `added` is part of a chunk hundreds of times as large, which must
 * not be kept for them.
 */
function endBytesOf(before: Buffer, added: Buffer): Buffer {
  if (added.length >= END_CHECK_BYTES) {
    return Buffer.from(added.subarray(added.length - END_CHECK_BYTES));
  }

  const keptOfBefore = Math.min(before.length, END_CHECK_BYTES - added.length);
  return Buffer.concat([before.subarray(before.length - keptOfBefore), added]);
}

/**
 * Reads the file from `transcript.parsedBytes` to its end, adding the rows of
 * every whole line to the transcript.
 *
 * Lines are cut on the bytes, before they are decoded: a newline byte is never
 * part of another character in UTF-8, and the byte each line ends at is what
 * the next read starts from. A line ends at `\n` (or `\r\n`) and nowhere else,
 * as in `readNewlineDelimitedLines`.
 */
async function readAppendedRows(
  filePath: string,
  providerSessionId: string,
  transcript: RetainedTranscript,
): Promise<void> {
  const stream = fs.createReadStream(filePath, {
    start: transcript.parsedBytes,
    highWaterMark: READ_CHUNK_BYTES,
  });

  // The parts of the line being read, one per chunk it has arrived in so far.
  let pieces: Buffer[] = [];
  // Where in the file the chunk being read starts, and the bytes before it.
  let chunkStart = transcript.parsedBytes;
  let endBeforeChunk = transcript.endBytes;

  const keepRowOf = (line: Buffer): void => {
    const row = readHistoryLine(line, providerSessionId);
    if (row) {
      transcript.rows.push(row);
      transcript.retainedBytes += row.type === 'attachment' && row.attachment?.type !== 'queued_command'
        ? SLIMMED_ROW_BYTES
        : line.length;
    }
  };

  for await (const chunk of stream as AsyncIterable<Buffer>) {
    let lineStart = 0;
    let lineEnd = chunk.indexOf(0x0a);
    while (lineEnd !== -1) {
      if (pieces.length === 0) {
        keepRowOf(chunk.subarray(lineStart, lineEnd));
      } else {
        pieces.push(chunk.subarray(lineStart, lineEnd));
        keepRowOf(Buffer.concat(pieces));
        pieces = [];
      }
      lineStart = lineEnd + 1;
      transcript.parsedBytes = chunkStart + lineStart;
      lineEnd = chunk.indexOf(0x0a, lineStart);
    }
    if (lineStart < chunk.length) {
      pieces.push(lineStart === 0 ? chunk : chunk.subarray(lineStart));
    }
    if (lineStart > 0) {
      // Lines ended in this chunk, so `parsedBytes` moved on. The bytes before
      // it are taken from what was read: read from the file afterwards, they
      // could be those of a file written anew since, and the rows kept here
      // would pass for rows of that file.
      transcript.endBytes = endBytesOf(endBeforeChunk, chunk.subarray(0, lineStart));
    }
    endBeforeChunk = endBytesOf(endBeforeChunk, chunk);
    chunkStart += chunk.length;
  }

  // A last line needs no newline to be a row, as before. It is not counted as
  // read, so that the rest of it is not mistaken for a line of its own.
  transcript.unfinishedRow = pieces.length > 0
    ? readHistoryLine(Buffer.concat(pieces), providerSessionId)
    : null;
}

async function readRows(key: string, filePath: string, providerSessionId: string): Promise<AnyRecord[]> {
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch (error) {
    retainedTranscripts.delete(key);
    throw error;
  }

  let transcript = retainedTranscripts.get(key);
  const isUnchanged = transcript !== undefined
    && transcript.dev === stat.dev
    && transcript.ino === stat.ino
    && transcript.size === stat.size
    && transcript.mtimeMs === stat.mtimeMs;

  if (!transcript || !isUnchanged) {
    // Rows are only added to what is kept when the file can only have grown:
    // it is the same file, it is larger than when it was read, and it still
    // ends, where it was read to, as it did then. A file written anew, or
    // changed without growing, is read from its start.
    const wasAppendedTo = transcript !== undefined
      && transcript.dev === stat.dev
      && transcript.ino === stat.ino
      && stat.size > transcript.size
      && stat.size >= transcript.parsedBytes
      && await endsAsWhenRead(filePath, transcript);

    if (!transcript || !wasAppendedTo) {
      transcript = {
        dev: stat.dev,
        ino: stat.ino,
        size: 0,
        mtimeMs: 0,
        parsedBytes: 0,
        endBytes: Buffer.alloc(0),
        rows: [],
        unfinishedRow: null,
        retainedBytes: 0,
      };
    }

    // Out of the map while it is read: a read that fails must not leave rows
    // of half a file behind.
    retainedTranscripts.delete(key);
    await readAppendedRows(filePath, providerSessionId, transcript);
    // The size and time from before the read. Rows added while it ran change
    // them, so the next read looks again, and finds those rows already read.
    transcript.size = stat.size;
    transcript.mtimeMs = stat.mtimeMs;
  }

  // Last in the map is the most recently used.
  retainedTranscripts.delete(key);
  retainedTranscripts.set(key, transcript);
  dropTranscriptsOverBudget();

  return transcript.unfinishedRow ? [...transcript.rows, transcript.unfinishedRow] : transcript.rows.slice();
}

/**
 * Reads the rows of a Claude transcript that the history reader uses, in file
 * order. Only rows of `providerSessionId` are returned, as the file can hold
 * rows of the session it was forked or resumed from.
 *
 * The array is the caller's own, but the rows in it are shared with every
 * later read of the same transcript: they must not be changed. A missing or
 * unreadable file throws.
 *
 * Used by the Claude sessions provider, to build a session's history and to
 * find the row an edited message resumes from.
 */
export async function readClaudeTranscriptRows(filePath: string, providerSessionId: string): Promise<AnyRecord[]> {
  const key = `${providerSessionId}\u0000${filePath}`;

  // Readers that arrive while the file is being read share that read, and so
  // never add the same rows twice.
  let read = readsInProgress.get(key);
  if (!read) {
    read = readRows(key, filePath, providerSessionId).finally(() => {
      readsInProgress.delete(key);
    });
    readsInProgress.set(key, read);
  }

  return [...await read];
}
