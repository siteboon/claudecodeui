import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createSessionHistoryCache } from '@/modules/providers/services/session-history-cache.service.js';
import type { FetchHistoryResult, NormalizedMessage } from '@/shared/types.js';

function historyResult(marker: string): FetchHistoryResult {
  const message = {
    id: marker,
    sessionId: 'session',
    timestamp: '2026-01-01T00:00:00.000Z',
    provider: 'claude',
    kind: 'text',
    role: 'user',
    content: marker,
  } as NormalizedMessage;

  return { messages: [message], total: 1, hasMore: false, offset: 0, limit: null };
}

async function withTranscriptFile(
  runTest: (transcriptPath: string) => Promise<void>,
): Promise<void> {
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'session-history-cache-'));
  const transcriptPath = path.join(tempDirectory, 'session.jsonl');
  await writeFile(transcriptPath, '{"type":"user"}\n', 'utf8');
  try {
    await runTest(transcriptPath);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('an unchanged transcript file is loaded once and then served from cache', async () => {
  await withTranscriptFile(async (transcriptPath) => {
    const cache = createSessionHistoryCache();
    let loads = 0;
    const loadFull = async () => {
      loads += 1;
      return historyResult(`load-${loads}`);
    };

    const first = await cache.getFullHistory({ sessionId: 's1', transcriptPath, loadFull });
    const second = await cache.getFullHistory({ sessionId: 's1', transcriptPath, loadFull });

    assert.equal(loads, 1);
    assert.equal(second, first);
  });
});

test('growing the transcript file invalidates the cached load', async () => {
  await withTranscriptFile(async (transcriptPath) => {
    const cache = createSessionHistoryCache();
    let loads = 0;
    const loadFull = async () => {
      loads += 1;
      return historyResult(`load-${loads}`);
    };

    await cache.getFullHistory({ sessionId: 's1', transcriptPath, loadFull });
    await appendFile(transcriptPath, '{"type":"assistant"}\n', 'utf8');
    const afterAppend = await cache.getFullHistory({ sessionId: 's1', transcriptPath, loadFull });

    assert.equal(loads, 2);
    assert.equal(afterAppend?.messages[0]?.id, 'load-2');
  });
});

test('a missing transcript path or file bypasses the cache', async () => {
  const cache = createSessionHistoryCache();
  let loads = 0;
  const loadFull = async () => {
    loads += 1;
    return historyResult('unused');
  };

  assert.equal(await cache.getFullHistory({ sessionId: 's1', transcriptPath: null, loadFull }), null);
  assert.equal(
    await cache.getFullHistory({
      sessionId: 's1',
      transcriptPath: path.join(os.tmpdir(), 'session-history-cache-does-not-exist.jsonl'),
      loadFull,
    }),
    null,
  );
  assert.equal(loads, 0);
});

test('concurrent misses share a single load', async () => {
  await withTranscriptFile(async (transcriptPath) => {
    const cache = createSessionHistoryCache();
    let loads = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const loadFull = async () => {
      loads += 1;
      await gate;
      return historyResult(`load-${loads}`);
    };

    const firstRequest = cache.getFullHistory({ sessionId: 's1', transcriptPath, loadFull });
    const secondRequest = cache.getFullHistory({ sessionId: 's1', transcriptPath, loadFull });
    release!();
    const [first, second] = await Promise.all([firstRequest, secondRequest]);

    assert.equal(loads, 1);
    assert.equal(second, first);
  });
});

test('the oldest entries are evicted over budget, but the newest survives alone', async () => {
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'session-history-cache-evict-'));
  try {
    const firstPath = path.join(tempDirectory, 'first.jsonl');
    const secondPath = path.join(tempDirectory, 'second.jsonl');
    // Each file is 100 bytes, so a 150-byte budget holds exactly one entry —
    // and the newest entry stays cached even though it exceeds nothing alone.
    await writeFile(firstPath, 'x'.repeat(100), 'utf8');
    await writeFile(secondPath, 'y'.repeat(100), 'utf8');

    const cache = createSessionHistoryCache(150);
    const loadsBySession = new Map<string, number>();
    const loaderFor = (sessionId: string) => async () => {
      loadsBySession.set(sessionId, (loadsBySession.get(sessionId) ?? 0) + 1);
      return historyResult(sessionId);
    };

    await cache.getFullHistory({ sessionId: 's1', transcriptPath: firstPath, loadFull: loaderFor('s1') });
    await cache.getFullHistory({ sessionId: 's2', transcriptPath: secondPath, loadFull: loaderFor('s2') });

    // s2 is still cached; s1 was evicted to fit the budget.
    await cache.getFullHistory({ sessionId: 's2', transcriptPath: secondPath, loadFull: loaderFor('s2') });
    await cache.getFullHistory({ sessionId: 's1', transcriptPath: firstPath, loadFull: loaderFor('s1') });

    assert.equal(loadsBySession.get('s2'), 1);
    assert.equal(loadsBySession.get('s1'), 2);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('invalidating a session re-parses its unchanged transcript on the next read', async () => {
  await withTranscriptFile(async (transcriptPath) => {
    const cache = createSessionHistoryCache();
    let loads = 0;
    const loadFull = async () => {
      loads += 1;
      return historyResult(`load-${loads}`);
    };

    // Claude's history reader decides a background agent's status from whether
    // the session's CLI process is up — nothing the file's stat can reflect —
    // so the runtime drops the entry when that process starts or ends.
    const first = await cache.getFullHistory({ sessionId: 's1', transcriptPath, loadFull });
    cache.invalidate('s1');
    const second = await cache.getFullHistory({ sessionId: 's1', transcriptPath, loadFull });

    assert.equal(loads, 2);
    assert.notEqual(second, first);
    assert.equal(second?.messages[0]?.content, 'load-2');
  });
});

test('a request for the session\'s new transcript does not join the old transcript\'s load', async () => {
  // An edit of the first prompt moves the session row to a new transcript.
  // A read that arrives while the old file is still being parsed must load
  // the file the session points at now, not the one it left.
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'session-history-cache-edit-'));
  const oldPath = path.join(tempDirectory, 'old.jsonl');
  const newPath = path.join(tempDirectory, 'new.jsonl');
  await writeFile(oldPath, '{"type":"user"}\n', 'utf8');
  await writeFile(newPath, '{"type":"assistant"}\n', 'utf8');
  try {
    const cache = createSessionHistoryCache();
    let loads = 0;
    // Each loader starts only once the cache has called it, and finishes only
    // when released. Waiting for the start signal proves the old load is
    // pending when the new request arrives, rather than racing the stat calls.
    const started = new Map<string, Promise<void>>();
    const releaseStarted = new Map<string, () => void>();
    const releaseLoad = new Map<string, () => void>();
    for (const marker of ['old', 'new']) {
      started.set(marker, new Promise<void>((resolve) => { releaseStarted.set(marker, resolve); }));
    }
    const loaderFor = (marker: string) => async () => {
      loads += 1;
      releaseStarted.get(marker)!();
      await new Promise<void>((resolve) => { releaseLoad.set(marker, resolve); });
      return historyResult(marker);
    };
    const waitForLoadStart = async (marker: string): Promise<void> => {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`the ${marker} transcript load never started`)), 2000);
      });
      try {
        await Promise.race([started.get(marker)!, timeout]);
      } finally {
        clearTimeout(timer);
      }
    };

    const oldRequest = cache.getFullHistory({ sessionId: 's1', transcriptPath: oldPath, loadFull: loaderFor('old') });
    await waitForLoadStart('old');
    const newRequest = cache.getFullHistory({ sessionId: 's1', transcriptPath: newPath, loadFull: loaderFor('new') });
    try {
      await waitForLoadStart('new');
    } finally {
      releaseLoad.get('old')!();
      releaseLoad.get('new')?.();
    }
    const [oldResult, newResult] = await Promise.all([oldRequest, newRequest]);

    assert.equal(loads, 2);
    assert.equal(oldResult?.messages[0]?.id, 'old');
    assert.equal(newResult?.messages[0]?.id, 'new');
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});
