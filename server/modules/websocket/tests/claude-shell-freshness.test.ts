import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { isClaudeShellBehind } from '@/modules/websocket/services/claude-shell-freshness.service.js';

const START = Date.parse('2027-01-01T10:00:00Z');
const row = (entrypoint: string, timestamp: string, extra = {}) =>
  JSON.stringify({ type: 'assistant', entrypoint, timestamp, uuid: timestamp, ...extra });

function check(rows: string[], status = 'idle', lastActivityAt = START, transcript = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-freshness-'));
  const transcriptPath = path.join(dir, 't.jsonl');
  const sessionsDirectory = path.join(dir, 'sessions');
  fs.mkdirSync(sessionsDirectory);
  fs.writeFileSync(transcriptPath, `${rows.join('\n')}\n{"type":"mode"}\n`);
  fs.writeFileSync(
    path.join(sessionsDirectory, '1.json'),
    status === 'torn' ? '{"sessionId":"s",' : JSON.stringify({ sessionId: 's', entrypoint: 'cli', status }),
  );
  try {
    return isClaudeShellBehind({
      transcriptPath: transcript ? transcriptPath : null,
      providerSessionId: 's', startedAt: START, lastActivityAt, sessionsDirectory, now: START + 3_600_000,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const shellTurn = row('cli', '2027-01-01T10:01:00Z');
const chatTurn = row('claudecodeui', '2027-01-01T10:02:00Z');

test('a terminal the chat went past is behind', () => assert.equal(check([shellTurn, chatTurn]), true));
test('a terminal that wrote the last turn is current', () => assert.equal(check([chatTurn, row('cli', '2027-01-01T10:03:00Z')]), false));
test('chat turns from before the terminal started were loaded', () =>
  assert.equal(check([row('claudecodeui', '2027-01-01T09:59:00Z')]), false));
test('subagent rows do not count', () =>
  assert.equal(check([shellTurn, row('claudecodeui', '2027-01-01T10:02:00Z', { isSidechain: true })]), false));
test('a working terminal is never replaced', () => assert.equal(check([shellTurn, chatTurn], 'busy'), false));
test('a terminal with fresh output is never replaced', () =>
  assert.equal(check([shellTurn, chatTurn], 'idle', START + 3_599_000), false));
test('without a transcript nothing is replaced', () => assert.equal(check([chatTurn], 'idle', START, false), false));
test('a terminal whose status cannot be read is never replaced', () =>
  assert.equal(check([shellTurn, chatTurn], 'torn'), false));
