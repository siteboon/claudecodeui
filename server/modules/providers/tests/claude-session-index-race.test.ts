import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { sessionsDb } from '@/modules/database/index.js';
import { ClaudeSessionSynchronizer } from '@/modules/providers/list/claude/claude-session-synchronizer.provider.js';

/**
 * A first-prompt edit supersedes the transcript being replaced while the
 * indexer may still be reading that file. Its write must not hand the session
 * row back to the conversation the user left.
 */
test('a transcript superseded while it is being read is not indexed back', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'claude-index-race-'));
  const filePath = path.join(directory, 'native-old.jsonl');
  await writeFile(
    filePath,
    `${JSON.stringify({
      type: 'user',
      sessionId: 'native-old',
      cwd: '/tmp/index-race-project',
      message: { role: 'user', content: 'the prompt that is being edited' },
    })}\n`,
    'utf8',
  );

  let supersessionChecks = 0;
  let writes = 0;
  let recorded: [string, string, string] | null = null;

  // The first check runs inside processSessionFile. The edit commits while the
  // file's timestamps are read, so the check right before the write sees it.
  t.mock.method(sessionsDb, 'isProviderSessionSuperseded', () => {
    supersessionChecks += 1;
    return supersessionChecks > 1;
  });
  t.mock.method(sessionsDb, 'getSessionByProviderSessionId', () => undefined);
  t.mock.method(sessionsDb, 'getSessionById', () => undefined);
  t.mock.method(sessionsDb, 'createSession', () => {
    writes += 1;
    return 'native-old';
  });
  t.mock.method(sessionsDb, 'recordSupersededTranscriptPath', (providerSessionId: string, provider: string, jsonlPath: string) => {
    recorded = [providerSessionId, provider, jsonlPath];
  });

  try {
    const synchronizer = new ClaudeSessionSynchronizer();
    const result = await synchronizer.synchronizeFile(filePath);

    assert.equal(result, null);
    assert.equal(writes, 0);
    assert.equal(supersessionChecks, 2);
    assert.deepEqual(recorded, ['native-old', 'claude', filePath]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
