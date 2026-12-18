import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { AntigravityForkProvider } from '@/modules/providers/list/antigravity/antigravity-fork.provider.js';
import {
  antigravityBrainTranscriptPathFor,
  antigravityConversationDbPathFor,
  readTranscript,
} from '@/modules/providers/list/antigravity/antigravity-store.js';
import { providerCapabilitiesService } from '@/modules/providers/services/provider-capabilities.service.js';
import { readAntigravityContextTokenUsage } from '@/modules/providers/services/provider-token-usage.service.js';
import { AppError } from '@/shared/utils.js';

test('AntigravityForkProvider clones the native SQLite conversation, rewrites trajectory_meta, and copies transcripts', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-fork-test-'));
  const appDataDir = path.join(tmpDir, 'agy-data');
  const transcriptsDir = path.join(tmpDir, 'cloudcli-transcripts');
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevTranscripts = process.env.ANTIGRAVITY_TRANSCRIPTS_DIR;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.ANTIGRAVITY_TRANSCRIPTS_DIR = transcriptsDir;

  const sourceId = '11111111-1111-4111-8111-111111111111';
  const sourceTrajId = '22222222-2222-4222-8222-222222222222';
  const sourceDbPath = antigravityConversationDbPathFor(sourceId);
  const sourceJsonlPath = path.join(transcriptsDir, `${sourceId}.jsonl`);
  const sourceBrainLogPath = antigravityBrainTranscriptPathFor(sourceId);

  try {
    await fs.mkdir(path.dirname(sourceDbPath), { recursive: true });
    await fs.mkdir(transcriptsDir, { recursive: true });
    await fs.mkdir(path.dirname(sourceBrainLogPath), { recursive: true });

    const db = new Database(sourceDbPath);
    db.exec(`
      CREATE TABLE trajectory_meta (
        trajectory_id TEXT PRIMARY KEY,
        cascade_id TEXT,
        trajectory_type INTEGER,
        source INTEGER
      );
      CREATE TABLE steps (
        idx INTEGER PRIMARY KEY,
        step_type INTEGER NOT NULL DEFAULT 0,
        status INTEGER NOT NULL DEFAULT 0
      );
    `);
    db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 17)').run(sourceTrajId, sourceId);
    db.prepare('INSERT INTO steps VALUES (0, 14, 3), (1, 15, 3)').run();
    db.close();

    await fs.writeFile(sourceJsonlPath, [
      JSON.stringify({
        type: 'meta',
        sessionId: sourceId,
        projectPath: '/workspace/demo',
        title: 'Original title',
        model: 'gemini-4-neon-high',
        createdAt: '2026-12-07T04:00:00.000Z',
      }),
      JSON.stringify({
        type: 'message',
        message: {
          id: 'u-1',
          kind: 'text',
          role: 'user',
          content: 'Hello',
          sessionId: 'app-src',
          provider: 'antigravity',
          timestamp: '2026-12-07T04:00:01.000Z',
        },
      }),
      JSON.stringify({
        type: 'usage',
        usage: {
          inputTokens: 900,
          outputTokens: 100,
          thinkingTokens: 0,
          cacheReadTokens: 0,
          totalTokens: 1_000,
        },
        model: 'gemini-4-neon-high',
        timestamp: '2026-12-07T04:00:02.000Z',
      }),
    ].join('\n') + '\n');

    await fs.writeFile(sourceBrainLogPath, JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      input_tokens: 1_200,
      cache_read_tokens: 8_800,
      output_tokens: 300,
    }) + '\n');

    const forkProvider = new AntigravityForkProvider();
    const forked = await forkProvider.forkSession({
      providerSessionId: sourceId,
      jsonlPath: sourceJsonlPath,
      projectPath: '/workspace/demo',
      title: 'Original title (fork)',
    });

    assert.notEqual(forked.providerSessionId, sourceId);
    assert.equal(forked.jsonlPath, path.join(transcriptsDir, `${forked.providerSessionId}.jsonl`));

    // Verify forked SQLite DB has rewritten trajectory_meta and intact steps
    const forkedDb = new Database(antigravityConversationDbPathFor(forked.providerSessionId), { readonly: true });
    try {
      const meta = forkedDb.prepare('SELECT trajectory_id, cascade_id FROM trajectory_meta').all() as Array<{
        trajectory_id: string;
        cascade_id: string;
      }>;
      assert.equal(meta.length, 1);
      assert.equal(meta[0]?.cascade_id, forked.providerSessionId);
      assert.notEqual(meta[0]?.trajectory_id, sourceTrajId);
      const steps = forkedDb.prepare('SELECT idx, step_type FROM steps ORDER BY idx').all();
      assert.deepEqual(steps, [
        { idx: 0, step_type: 14 },
        { idx: 1, step_type: 15 },
      ]);
    } finally {
      forkedDb.close();
    }

    // Verify source SQLite DB was not mutated
    const origDb = new Database(sourceDbPath, { readonly: true });
    try {
      const origMeta = origDb.prepare('SELECT trajectory_id, cascade_id FROM trajectory_meta').get() as {
        trajectory_id: string;
        cascade_id: string;
      };
      assert.equal(origMeta.cascade_id, sourceId);
      assert.equal(origMeta.trajectory_id, sourceTrajId);
    } finally {
      origDb.close();
    }

    // Verify CloudCLI transcript & brain context token usage are immediately available on the fork
    // without duplicating parent cumulative usage records into Usage totals.
    const forkedTranscript = await readTranscript(forked.providerSessionId);
    assert.equal(forkedTranscript.meta?.sessionId, forked.providerSessionId);
    assert.equal(forkedTranscript.meta?.title, 'Original title (fork)');
    assert.equal(forkedTranscript.messages.length, 1);
    assert.equal(forkedTranscript.messages[0]?.content, 'Hello');
    assert.equal(forkedTranscript.usage.length, 0);

    const forkedContextUsage = await readAntigravityContextTokenUsage(forked.providerSessionId);
    assert.equal(forkedContextUsage?.used, 10_300);

    // Reject fork and roll back when source JSONL transcript is missing
    await fs.unlink(sourceJsonlPath);
    const dbFilesBefore = await fs.readdir(path.dirname(sourceDbPath));
    await assert.rejects(
      () => forkProvider.forkSession({
        providerSessionId: sourceId,
        jsonlPath: sourceJsonlPath,
        projectPath: '/workspace/demo',
      }),
      (error: unknown) => error instanceof AppError && error.code === 'FORK_SOURCE_NOT_READY',
    );
    const dbFilesAfter = await fs.readdir(path.dirname(sourceDbPath));
    assert.deepEqual(dbFilesAfter, dbFilesBefore, 'failed fork must roll back the copied SQLite DB');

    // Reject message-level anchor forks explicitly
    await assert.rejects(
      () => forkProvider.forkSession({
        providerSessionId: sourceId,
        jsonlPath: sourceJsonlPath,
        projectPath: '/workspace/demo',
        upToAnchorId: 'u-1',
      }),
      (error: unknown) => error instanceof AppError && error.code === 'FORK_ANCHOR_UNSUPPORTED',
    );
  } finally {
    if (prevAppData === undefined) {
      delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    } else {
      process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    }
    if (prevTranscripts === undefined) {
      delete process.env.ANTIGRAVITY_TRANSCRIPTS_DIR;
    } else {
      process.env.ANTIGRAVITY_TRANSCRIPTS_DIR = prevTranscripts;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Antigravity capability matrix advertises supportsSessionForking=true while Cursor stays false', () => {
  assert.equal(providerCapabilitiesService.getProviderCapabilities('antigravity').supportsSessionForking, true);
  assert.equal(providerCapabilitiesService.getProviderCapabilities('cursor').supportsSessionForking, false);
});
