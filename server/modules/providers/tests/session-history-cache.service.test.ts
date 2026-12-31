import assert from 'node:assert/strict';
import fsp, { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import v8 from 'node:v8';
import vm from 'node:vm';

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

/** Lets go of everything nothing refers to any more, as the engine does when memory runs short. */
async function collectGarbage(): Promise<void> {
  v8.setFlagsFromString('--expose-gc');
  const collect = vm.runInNewContext('gc') as () => void;
  // An object that was looked at through a `WeakRef` is kept until the code
  // that looked has returned to the event loop.
  await new Promise((resolve) => setImmediate(resolve));
  collect();
}

/** Puts a history in the cache and keeps no hold on it but one that does not keep it alive. */
async function cacheHistory(
  cache: ReturnType<typeof createSessionHistoryCache>,
  transcriptPath: string,
  childPath?: string,
): Promise<WeakRef<FetchHistoryResult>> {
  const full = historyResult('as the file was');
  await cache.getFullHistory({
    sessionId: 's1',
    transcriptPath,
    async loadFull(dependencies) {
      if (childPath) await dependencies.watch(childPath);
      return full;
    },
  });
  return new WeakRef(full);
}

test('the history of a file that has changed is let go before its replacement is loaded', async () => {
  await withTranscriptFile(async (transcriptPath) => {
    const cache = createSessionHistoryCache();
    const outdated = await cacheHistory(cache, transcriptPath);
    await collectGarbage();
    assert.ok(outdated.deref() !== undefined, 'the cache holds the history while the file is as it was');

    await appendFile(transcriptPath, '{"type":"assistant"}\n', 'utf8');

    // A long history takes hundreds of megabytes, and so does its replacement.
    let heldWhileLoading: boolean | null = null;
    const reloaded = await cache.getFullHistory({
      sessionId: 's1',
      transcriptPath,
      loadFull: async () => {
        await collectGarbage();
        heldWhileLoading = outdated.deref() !== undefined;
        return historyResult('as the file is');
      },
    });

    assert.equal(reloaded?.messages[0]?.content, 'as the file is');
    assert.equal(heldWhileLoading, false);
  });
});

test('a changed child releases the cached history before the parent is read again', async () => {
  await withTranscriptFile(async (transcriptPath) => {
    const cache = createSessionHistoryCache();
    const childPath = path.join(path.dirname(transcriptPath), 'child.jsonl');
    await writeFile(childPath, 'running');
    const outdated = await cacheHistory(cache, transcriptPath, childPath);
    await collectGarbage();
    assert.ok(outdated.deref());

    await appendFile(childPath, ' completed');
    const reloaded = await cache.getFullHistory({
      sessionId: 's1',
      transcriptPath,
      async loadFull(dependencies) {
        await collectGarbage();
        assert.equal(outdated.deref(), undefined);
        await dependencies.watch(childPath);
        return historyResult(await readFile(childPath, 'utf8'));
      },
    });
    assert.equal(reloaded?.messages[0]?.content, 'running completed');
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

test('Codex subagent status is refreshed when a completed child resumes without a parent write', async () => {
  await withTranscriptFile(async (transcriptPath) => {
    const cache = createSessionHistoryCache();
    let status: 'completed' | 'running' | 'failed' = 'completed';
    let loads = 0;
    const loadFull = async () => {
      loads += 1;
      const full = historyResult(`load-${loads}`);
      full.messages[0] = {
        ...full.messages[0],
        provider: 'codex',
        subagent: { id: 'child', status },
      };
      return full;
    };
    const args = { sessionId: 'parent', transcriptPath, loadFull };
    const completed = await cache.getFullHistory(args);
    status = 'running';
    const running = await cache.getFullHistory(args);
    status = 'failed';
    const failed = await cache.getFullHistory(args);

    assert.equal(completed?.messages[0].subagent?.status, 'completed');
    assert.equal(running?.messages[0].subagent?.status, 'running');
    assert.equal(failed?.messages[0].subagent?.status, 'failed');
    assert.equal(loads, 3);
  });
});

test('a request after a child mutation does not join an outdated pending parse', async () => {
  await withTranscriptFile(async (transcriptPath) => {
    const childPath = path.join(path.dirname(transcriptPath), 'child.jsonl');
    await writeFile(childPath, 'completed');
    const cache = createSessionHistoryCache();
    let markObserved!: () => void;
    let releaseFirst!: () => void;
    const firstObserved = new Promise<void>((resolve) => { markObserved = resolve; });
    const firstRelease = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let loads = 0;
    const first = cache.getFullHistory({
      sessionId: 'parent',
      transcriptPath,
      async loadFull(dependencies) {
        loads += 1;
        await dependencies.watch(childPath);
        const state = await readFile(childPath, 'utf8');
        markObserved();
        await firstRelease;
        return historyResult(state);
      },
    });
    const timeout = new AbortController();
    const deadline = setTimeout(1_500, null, { signal: timeout.signal });
    let second: ReturnType<typeof cache.getFullHistory> | undefined;
    try {
      const observed = await Promise.race([firstObserved.then(() => true), first.then(() => false), deadline]);
      assert.equal(observed, true, 'the first parse observed the child before waiting');
      await writeFile(childPath, 'running');
      second = cache.getFullHistory({
        sessionId: 'parent',
        transcriptPath,
        async loadFull(dependencies) {
          loads += 1;
          await dependencies.watch(childPath);
          return historyResult(await readFile(childPath, 'utf8'));
        },
      });
      const result = await Promise.race([second, deadline]);
      assert.equal(result?.messages[0]?.content, 'running');
      assert.equal(loads, 2);
    } finally {
      timeout.abort();
      releaseFirst();
      await Promise.allSettled([first, second]);
    }
  });
});

test('invalidating a load while another request checks dependencies retires the old result', async (t) => {
  await withTranscriptFile(async (transcriptPath) => {
    const childPath = path.join(path.dirname(transcriptPath), 'child.jsonl');
    await writeFile(childPath, 'child');
    const cache = createSessionHistoryCache();
    let markLoaded!: () => void;
    let releaseLoad!: () => void;
    let markStatStarted!: () => void;
    let releaseStat!: () => void;
    const loaded = new Promise<void>((resolve) => { markLoaded = resolve; });
    const loadGate = new Promise<void>((resolve) => { releaseLoad = resolve; });
    const statStarted = new Promise<void>((resolve) => { markStatStarted = resolve; });
    const statGate = new Promise<void>((resolve) => { releaseStat = resolve; });
    const args = { sessionId: 'parent', transcriptPath };
    const first = cache.getFullHistory({
      ...args,
      async loadFull(dependencies) {
        await dependencies.watch(childPath);
        markLoaded();
        await loadGate;
        return historyResult('retired');
      },
    });
    const timeout = new AbortController();
    const deadline = setTimeout(1_500, false, { signal: timeout.signal });
    let second: ReturnType<typeof cache.getFullHistory> | undefined;
    try {
      assert.equal(await Promise.race([loaded.then(() => true), first.then(() => false), deadline]), true);
      const stat = fsp.stat;
      let delayChildStat = true;
      t.mock.method(fsp, 'stat', async (...options: Parameters<typeof fsp.stat>) => {
        if (delayChildStat && options[0] === childPath) {
          delayChildStat = false;
          markStatStarted();
          await statGate;
        }
        return stat(...options);
      });
      second = cache.getFullHistory({ ...args, loadFull: async () => historyResult('fresh') });
      assert.equal(await Promise.race([statStarted.then(() => true), second.then(() => false), deadline]), true);
      cache.invalidate('parent');
      releaseStat();
      releaseLoad();
      const result = await second;
      assert.equal(result?.messages[0]?.content, 'fresh');
    } finally {
      timeout.abort();
      releaseStat();
      releaseLoad();
      await Promise.allSettled([first, second]);
    }
  });
});

test('a skipped fallback load is replaced even if it skips during dependency validation', async (t) => {
  function createGate() {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => { open = resolve; });
    return { promise, open };
  }

  for (const skipTiming of ['before-request', 'during-validation']) {
    await t.test(skipTiming, async (subtest) => {
      await withTranscriptFile(async (transcriptPath) => {
        const databasePath = path.join(path.dirname(transcriptPath), 'history.sqlite');
        await writeFile(databasePath, 'unchanged dependency');
        const cache = createSessionHistoryCache();
        const args = { sessionId: 'parent', transcriptPath };
        const observed = createGate();
        const checkStarted = createGate();
        const finishCheck = createGate();
        const beginFallback = createGate();
        const skipped = createGate();
        const finishFallback = createGate();
        const timeout = new AbortController();
        const deadline = setTimeout(1_500, null, { signal: timeout.signal });
        const first = cache.getFullHistory({
          ...args,
          async loadFull(dependencies) {
            await dependencies.watch(databasePath);
            observed.open();
            await beginFallback.promise;
            dependencies.skip();
            skipped.open();
            await finishFallback.promise;
            return historyResult('rollout fallback');
          },
        });
        let second: ReturnType<typeof cache.getFullHistory> | undefined;
        try {
          assert.equal(await Promise.race([observed.promise.then(() => true), deadline]), true);
          if (skipTiming === 'during-validation') {
            const stat = fsp.stat;
            subtest.mock.method(fsp, 'stat', async (...options: Parameters<typeof fsp.stat>) => {
              if (options[0] === databasePath) {
                checkStarted.open();
                await finishCheck.promise;
              }
              return stat(...options);
            });
            second = cache.getFullHistory({ ...args, loadFull: async () => historyResult('SQLite recovered') });
            assert.equal(await Promise.race([checkStarted.promise.then(() => true), deadline]), true);
          }
          beginFallback.open();
          assert.equal(await Promise.race([skipped.promise.then(() => true), deadline]), true);
          second ??= cache.getFullHistory({ ...args, loadFull: async () => historyResult('SQLite recovered') });
          finishCheck.open();
          const complete = await Promise.race([second, deadline]);
          assert.equal(complete?.messages[0]?.content, 'SQLite recovered');
          finishFallback.open();
          assert.equal((await first)?.messages[0]?.content, 'rollout fallback');
          assert.equal(await cache.getFullHistory({
            ...args,
            loadFull: async () => assert.fail('the complete replacement should stay cached'),
          }), complete);
        } finally {
          timeout.abort();
          beginFallback.open();
          finishCheck.open();
          finishFallback.open();
          await Promise.allSettled([first, second]);
        }
      });
    });
  }
});

test('retained Codex child activity counts against the history cache budget', async () => {
  await withTranscriptFile(async (transcriptPath) => {
    const childPath = path.join(path.dirname(transcriptPath), 'child.jsonl');
    await writeFile(childPath, 'child');
    const cache = createSessionHistoryCache(512);
    const loads = new Map<string, number>();
    const read = (id: string, bytes: number) => cache.getFullHistory({
      sessionId: id,
      transcriptPath,
      async loadFull(dependencies) {
        loads.set(id, (loads.get(id) ?? 0) + 1);
        await dependencies.watch(childPath);
        const history = historyResult(id);
        const message = history.messages[0];
        message.provider = 'codex';
        message.subagent = { id: 'child', status: 'completed' };
        message.subagentTools = [{ kind: 'text', content: 'x'.repeat(bytes) }];
        return history;
      },
    });
    await read('first', 300);
    await read('second', 300);
    await read('first', 300);
    assert.equal(loads.get('first'), 2);

    const oversized = await read('oversized', 600);
    assert.equal(oversized?.messages[0]?.subagentTools?.[0].content?.length, 600);
    await read('oversized', 600);
    assert.equal(loads.get('oversized'), 2);
    await read('first', 300);
    assert.equal(loads.get('first'), 2, 'an uncached oversized load does not evict other histories');
  });
});

test('an answer from a SQLite-only Codex child counts against the history cache budget', async () => {
  await withTranscriptFile(async (transcriptPath) => {
    const cache = createSessionHistoryCache(512);
    const loads = new Map<string, number>();
    const read = (sessionId: string, content: string) => cache.getFullHistory({
      sessionId,
      transcriptPath,
      async loadFull(dependencies) {
        loads.set(sessionId, (loads.get(sessionId) ?? 0) + 1);
        await dependencies.watch(transcriptPath);
        const history = historyResult(sessionId);
        Object.assign(history.messages[0], {
          provider: 'codex',
          kind: 'tool_use',
          toolName: 'Task',
          subagent: { id: 'child', status: 'completed' },
          subagentTools: [],
          toolResult: { content, isError: false },
        });
        return history;
      },
    });
    const first = await read('small', 'A short answer.');
    const largeAnswer = '한'.repeat(200);
    const oversized = await read('oversized', largeAnswer);
    assert.equal(oversized?.messages[0]?.toolResult?.content, largeAnswer);
    await read('oversized', largeAnswer);
    assert.equal(loads.get('oversized'), 2);
    assert.equal(await read('small', 'A short answer.'), first);
    assert.equal(loads.get('small'), 1);
  });
});

test('checks the parent again after validating a cached SQLite dependency', async (t) => {
  await withTranscriptFile(async (transcriptPath) => {
    const database = path.join(path.dirname(transcriptPath), 'thread_history_1.sqlite');
    const cache = createSessionHistoryCache();
    let loads = 0;
    const args = {
      sessionId: 'parent',
      transcriptPath,
      async loadFull(dependencies: Parameters<Parameters<typeof cache.getFullHistory>[0]['loadFull']>[0]) {
        loads += 1;
        await dependencies.watch(database);
        return historyResult(await readFile(transcriptPath, 'utf8'));
      },
    };

    const before = await cache.getFullHistory(args);
    await writeFile(database, 'new projection');
    const stat = fsp.stat;
    let changed = false;
    t.mock.method(fsp, 'stat', async (...options: Parameters<typeof fsp.stat>) => {
      if (options[0] === database && !changed) {
        changed = true;
        await appendFile(transcriptPath, '{"type":"assistant"}\n');
        await rm(database);
      }
      return stat(...options);
    });
    const after = await cache.getFullHistory(args);
    assert.notEqual(after, before);
    assert.match(after?.messages[0]?.content ?? '', /assistant/);
    assert.equal(await cache.getFullHistory(args), after);
    assert.equal(loads, 2);
  });
});

test('checks cached dependencies in bounded batches and reloads when the final dependency changes', async (t) => {
  await withTranscriptFile(async (transcriptPath) => {
    const deps = Array.from({ length: 12 }, (_, index) => path.join(path.dirname(transcriptPath), `child-${index}`));
    await Promise.all(deps.map((file) => writeFile(file, 'child')));
    const cache = createSessionHistoryCache();
    let loads = 0;
    const args = {
      sessionId: 'parent',
      transcriptPath,
      async loadFull(dependencies: Parameters<Parameters<typeof cache.getFullHistory>[0]['loadFull']>[0]) {
        for (const file of deps) await dependencies.watch(file);
        return historyResult(String(++loads));
      },
    };
    const first = await cache.getFullHistory(args);
    const stat = fsp.stat;
    let active = 0;
    let peak = 0;
    t.mock.method(fsp, 'stat', async (...options: Parameters<typeof fsp.stat>) => {
      if (!deps.some((dep) => dep === options[0])) return stat(...options);
      peak = Math.max(peak, ++active);
      try {
        await setTimeout(0);
        return await stat(...options);
      } finally {
        active -= 1;
      }
    });
    assert.equal(await cache.getFullHistory(args), first);
    assert.ok(peak > 1 && peak < deps.length, `observed ${peak} simultaneous checks`);
    await appendFile(deps.at(-1)!, ' changed');
    assert.equal((await cache.getFullHistory(args))?.messages[0]?.content, '2');
  });
});
