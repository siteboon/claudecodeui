import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  antigravityRuntime,
  buildAntigravityPermissionArgs,
} from '@/modules/providers/list/antigravity/antigravity-runtime.provider.js';
import { antigravitySessions } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import type { NormalizedMessage, ProviderRuntimeContext } from '@/shared/index.js';

test('antigravityRuntime emits stream_end before the finalized assistant text message', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-runtime-test-'));
  const fakeAgy = path.join(tmpDir, 'fake-agy.mjs');
  const transcriptsDir = path.join(tmpDir, 'transcripts');

  const script = `#!/usr/bin/env node
const lines = [
  JSON.stringify({ event: 'init', conversation_id: 'conv-test-1', init: {} }),
  JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: '在线，请' } }),
  JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: '直接说你' } }),
  JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: '要处理的事情。\\n' } }),
  JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'conv-test-1', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } }),
];
for (const line of lines) {
  process.stdout.write(line + '\\n');
}
`;

  await fs.writeFile(fakeAgy, script, { mode: 0o755 });

  const prevBin = process.env.AGY_CLI_PATH;
  const prevDir = process.env.ANTIGRAVITY_TRANSCRIPTS_DIR;
  process.env.AGY_CLI_PATH = fakeAgy;
  process.env.ANTIGRAVITY_TRANSCRIPTS_DIR = transcriptsDir;

  try {
    const emitted: NormalizedMessage[] = [];
    const context: ProviderRuntimeContext = {
      resolveProviderSessionId: () => null,
      resolveResumeModel: async () => 'gemini-4-neon-high',
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'gemini-4-neon-high' }),
      normalizeMessage: () => [],
      isProviderInstalled: async () => true,
    };

    await antigravityRuntime.run(
      '1',
      { sessionId: 'app-session-1', cwd: tmpDir, model: 'gemini-4-neon-high' },
      {
        isWebSocketWriter: true,
        send: (msg) => emitted.push(msg as NormalizedMessage),
      },
      context,
    );

    const streamEndIndex = emitted.findIndex((m) => m.kind === 'stream_end');
    const finalTextIndex = emitted.findIndex((m) => m.kind === 'text' && m.role === 'assistant');

    assert.ok(streamEndIndex >= 0, 'expected a stream_end event');
    assert.ok(finalTextIndex >= 0, 'expected a final assistant text event');
    assert.ok(
      streamEndIndex < finalTextIndex,
      `expected stream_end (index ${streamEndIndex}) before final assistant text (index ${finalTextIndex}), got kinds: ${emitted.map((m) => m.kind).join(', ')}`,
    );
    assert.equal(emitted[finalTextIndex]?.content, '在线，请直接说你要处理的事情。\n');

    const history = await antigravitySessions.fetchHistory('app-session-1', {
      providerSessionId: 'conv-test-1',
    });
    assert.deepEqual(history.tokenUsage, {
      used: 15,
      total: 0,
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      cacheTokens: 0,
      breakdown: { input: 10, output: 5 },
    });
  } finally {
    if (prevBin === undefined) {
      delete process.env.AGY_CLI_PATH;
    } else {
      process.env.AGY_CLI_PATH = prevBin;
    }
    if (prevDir === undefined) {
      delete process.env.ANTIGRAVITY_TRANSCRIPTS_DIR;
    } else {
      process.env.ANTIGRAVITY_TRANSCRIPTS_DIR = prevDir;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('buildAntigravityPermissionArgs requires explicit opt-in before passing --dangerously-skip-permissions', () => {
  assert.deepEqual(buildAntigravityPermissionArgs(undefined, false), []);
  assert.deepEqual(buildAntigravityPermissionArgs('default', false), []);
  assert.deepEqual(buildAntigravityPermissionArgs('plan', false), ['--mode', 'plan']);
  assert.deepEqual(buildAntigravityPermissionArgs('plan', true), ['--mode', 'plan']);
  assert.deepEqual(buildAntigravityPermissionArgs('acceptEdits', false), ['--mode', 'accept-edits']);
  assert.deepEqual(buildAntigravityPermissionArgs('acceptEdits', true), ['--dangerously-skip-permissions']);
  assert.deepEqual(buildAntigravityPermissionArgs('bypassPermissions', false), ['--dangerously-skip-permissions']);
  assert.deepEqual(buildAntigravityPermissionArgs('default', true), ['--dangerously-skip-permissions']);
});
