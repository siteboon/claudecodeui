import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CodexSessionsProvider } from '@/modules/providers/list/codex/codex-sessions.provider.js';
import { createCodexFileChangeDiffReader } from '@/modules/providers/list/codex/codex-rollout-diffs.js';

/**
 * Codex's live `file_change` item names the files a patch touched but carries
 * no diff, so the card had neither lines nor +/- counts until a reload. The
 * same change sits in the session rollout with its unified diffs.
 */

const THREAD = '01a29404-d8a7-76f1-976f-a359279351d4';
const diff = '@@ -1,2 +1,3 @@\n keep\n-old line\n+new line\n+added line\n';
const completed = (changes: Record<string, unknown>) => JSON.stringify({
  timestamp: '2026-12-26T10:00:00.000Z',
  type: 'event_msg',
  payload: { type: 'item_completed', thread_id: THREAD, item: { type: 'FileChange', id: 'exec-1', changes } },
});

const update = (text: string) => ({ '/repo/a.ts': { type: 'update', unified_diff: text } });

/** A rollout in the day folder, found by thread id: nothing here reads the machine's own database. */
async function withRollout(
  initial: string,
  run: (context: { file: string; home: string }) => Promise<void>,
): Promise<void> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codex-rollout-diffs-'));
  try {
    const now = new Date();
    const folder = path.join(home, 'sessions', String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'));
    await mkdir(folder, { recursive: true });
    const file = path.join(folder, `rollout-${THREAD}.jsonl`);
    await writeFile(file, initial);
    await run({ file, home });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

const reader = (home: string, threadId: string | null, delays = [0, 60, 120]) => createCodexFileChangeDiffReader({
  threadId, codexHome: home, startedAt: 0, delays, findIndexedRollout: () => null,
});

test('a change is found by its files in a rollout that is not indexed yet', async () => {
  await withRollout(`${completed({ '/repo/b.ts': { type: 'update', unified_diff: 'other' } })}\n${completed(update(diff))}\n`, async ({ home }) => {
    const read = await reader(home, null, [0]);
    assert.equal((await read(THREAD, ['/repo/a.ts']))?.['/repo/a.ts'].unified_diff, diff);
    assert.equal(await read(THREAD, ['/repo/c.ts']), null);
  });
});

test('a file edited twice waits for its second row instead of repeating the first diff', async () => {
  const second = completed(update('new'));
  await withRollout(`${completed(update('old'))}\n${second.slice(0, -3)}`, async ({ file, home }) => {
    const read = await reader(home, null);
    assert.equal((await read(THREAD, ['/repo/a.ts']))?.['/repo/a.ts'].unified_diff, 'old');
    const finishing = new Promise((resolve) => { setTimeout(resolve, 30); }).then(() => appendFile(file, `${second.slice(-3)}\n`));
    assert.equal((await read(THREAD, ['/repo/a.ts']))?.['/repo/a.ts'].unified_diff, 'new');
    await finishing;
    // A third edit whose row never comes shows no lines rather than wrong ones.
    assert.equal(await read(THREAD, ['/repo/a.ts']), null);
  });
});

test('edits of earlier runs and declined patches are not taken for this run', async () => {
  await withRollout(`${completed(update('last run'))}\n`, async ({ file, home }) => {
    const read = await reader(home, THREAD, [0]);
    const declined = completed(update('declined')).replace('"id":"exec-1"', '"id":"exec-1","status":"declined"');
    await appendFile(file, `${declined}\n${completed(update('this run'))}\n`);
    assert.equal((await read(THREAD, ['/repo/a.ts']))?.['/repo/a.ts'].unified_diff, 'this run');
  });
});

test('a live file change with its diff becomes an Edit card with both sides', () => {
  const rows = new CodexSessionsProvider().normalizeMessage({
    type: 'item',
    itemType: 'file_change',
    itemId: 'item_7',
    status: 'completed',
    changes: [{ path: '/repo/a.ts', kind: 'update' }, { path: '/repo/new.ts', kind: 'add' }],
    diffs: {
      '/repo/a.ts': { type: 'update', unified_diff: diff },
      // Codex writes a new file's text, not a diff.
      '/repo/new.ts': { type: 'add', content: 'hello\n' },
    },
  }, 'thread-1');

  assert.equal(rows[0].toolName, 'Edit');
  assert.deepEqual(rows[0].toolInput, { file_path: '/repo/a.ts', old_string: 'keep\nold line', new_string: 'keep\nnew line\nadded line' });
  assert.equal(rows[1].toolName, 'Write');
  assert.deepEqual(rows[1].toolInput, { file_path: '/repo/new.ts', content: 'hello', created: true });
});

test('a rollout that moved is looked for again, before and after it was first read', async () => {
  await withRollout(`${completed(update('first'))}\n`, async ({ file, home }) => {
    let indexed = path.join(home, 'gone.jsonl');
    const read = await createCodexFileChangeDiffReader({
      threadId: null, codexHome: home, startedAt: 0, delays: [0, 10], findIndexedRollout: () => indexed,
    });
    assert.equal((await read(THREAD, ['/repo/a.ts']))?.['/repo/a.ts'].unified_diff, 'first');

    const archive = path.join(home, 'archived_sessions');
    await mkdir(archive);
    indexed = path.join(archive, path.basename(file));
    await rename(file, indexed);
    await appendFile(indexed, `${completed(update('second'))}\n`);
    assert.equal((await read(THREAD, ['/repo/a.ts']))?.['/repo/a.ts'].unified_diff, 'second');
  });
});

test('a long unread part is read in pieces, and an oversized patch is left to the history', async () => {
  const filler = `${JSON.stringify({ type: 'event_msg', payload: { text: 'ы'.repeat(700_000) } })}\n`.repeat(3);
  const oversized = completed(update('x'.repeat(600_000)));
  await withRollout(`${filler}${completed(update('правка'))}\n${oversized}\n${completed(update('third'))}\n`, async ({ home }) => {
    const read = await reader(home, null, [0]);
    assert.equal((await read(THREAD, ['/repo/a.ts']))?.['/repo/a.ts'].unified_diff, 'правка');
    assert.equal(await read(THREAD, ['/repo/a.ts']), null);
    assert.equal((await read(THREAD, ['/repo/a.ts']))?.['/repo/a.ts'].unified_diff, 'third');
  });
});
