import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildLookupMap, extractFirstValidJsonlData, readNewlineDelimitedLines } from '@/shared/utils.js';

// U+2028 and U+2029 are legal unescaped inside a JSON string, and JSON.stringify
// leaves them as they are, so they reach a transcript raw from pasted text.
const LINE_SEPARATOR = '\u2028';
const PARAGRAPH_SEPARATOR = '\u2029';

async function withTempFile(content: string, run: (filePath: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'newline-lines-'));
  try {
    const filePath = path.join(directory, 'rows.jsonl');
    await writeFile(filePath, content, 'utf8');
    await run(filePath);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function collectLines(filePath: string, highWaterMark?: number): Promise<string[]> {
  const lines: string[] = [];
  for await (const line of readNewlineDelimitedLines(createReadStream(filePath, { highWaterMark }))) {
    lines.push(line);
  }
  return lines;
}

test('a row with a Unicode line or paragraph separator stays one line', async () => {
  const first = JSON.stringify({ text: `line one${LINE_SEPARATOR}line two` });
  const second = JSON.stringify({ text: `first${PARAGRAPH_SEPARATOR}second` });

  await withTempFile(`${first}\n${second}\n`, async (filePath) => {
    const lines = await collectLines(filePath);
    assert.deepEqual(lines, [first, second]);
    assert.equal(JSON.parse(lines[0]).text, `line one${LINE_SEPARATOR}line two`);
  });
});

test('lines end at LF or CRLF, blank lines are kept and a last line needs no newline', async () => {
  await withTempFile('{"a":1}\r\n\n{"b":2}\n{"c":3}', async (filePath) => {
    assert.deepEqual(await collectLines(filePath), ['{"a":1}', '', '{"b":2}', '{"c":3}']);
  });
});

test('a row is put back together when the file arrives in small pieces', async () => {
  // Seven-byte reads cut multi-byte characters and the row itself many times.
  const row = JSON.stringify({ text: `é${LINE_SEPARATOR}日本語`.repeat(200) });

  await withTempFile(`${row}\n{"last":true}\n`, async (filePath) => {
    assert.deepEqual(await collectLines(filePath, 7), [row, '{"last":true}']);
  });
});

async function collectFromChunks(chunks: string[]): Promise<string[]> {
  async function* feed() {
    yield* chunks;
  }
  const lines: string[] = [];
  for await (const line of readNewlineDelimitedLines(feed())) {
    lines.push(line);
  }
  return lines;
}

test('a CRLF cut between two chunks still ends one line, and a lone CR at the end is dropped', async () => {
  assert.deepEqual(await collectFromChunks(['{"a":1}\r', '\n{"b":2}\r', '\n', '{"c":3}\r']), ['{"a":1}', '{"b":2}', '{"c":3}']);
  // Nothing after the last newline is not a line; a blank line before it is.
  assert.deepEqual(await collectFromChunks(['one\n', '\n', 'two\n']), ['one', '', 'two']);
  assert.deepEqual(await collectFromChunks([]), []);
});

test('a row of many megabytes that arrives in many chunks comes back whole', async () => {
  // A tool result with an image in it is one row of this size. Each chunk used
  // to be added to one growing string that was then searched, which copied the
  // row again per chunk: 16 MiB took close to a second, against a few
  // milliseconds now.
  const chunk = 'x'.repeat(64 * 1024);
  const chunkCount = 256;

  const lines = await collectFromChunks([...Array.from({ length: chunkCount }, () => chunk), '\n{"last":true}\n']);

  assert.equal(lines.length, 2);
  assert.equal(lines[0].length, chunk.length * chunkCount);
  assert.equal(lines[1], '{"last":true}');
});

test('a missing file is reported to the caller', async () => {
  await assert.rejects(collectLines(path.join(os.tmpdir(), 'no-such-directory', 'rows.jsonl')), { code: 'ENOENT' });
});

test('the session indexer finds the working folder in a row that holds a line separator', async () => {
  const row = JSON.stringify({
    type: 'user',
    sessionId: 'session-1',
    cwd: '/workspace/demo',
    message: { role: 'user', content: `pasted${LINE_SEPARATOR}text` },
  });

  await withTempFile(`${row}\n`, async (filePath) => {
    const found = await extractFirstValidJsonlData(filePath, (parsed) => {
      const record = parsed as { cwd?: string };
      return typeof record.cwd === 'string' ? record.cwd : null;
    });
    assert.equal(found, '/workspace/demo');

    const lookup = await buildLookupMap(filePath, 'sessionId', 'cwd');
    assert.equal(lookup.get('session-1'), '/workspace/demo');
  });
});
