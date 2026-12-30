// Explicit opt-in smoke test using the real bundled Codex CLI and its current
// authentication. This makes a model request and creates a saved Codex thread.
// It is intentionally not part of the deterministic fake-agent CI suite.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { Codex } from '@openai/codex-sdk';

const project = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-codex-steer-'));
const controller = new AbortController();
const timeout = setTimeout(() => controller.abort(), 120_000);
const marker = 'STEERING_SMOKE_OK';
const prompt = 'Run sleep 5, then answer ORIGINAL_ONLY. Do not write files.';
const correction = `Correction: when you finish, respond only with ${marker}.`;
const thread = new Codex().startThread({
  workingDirectory: project,
  skipGitRepoCheck: true,
  sandboxMode: 'read-only',
  approvalPolicy: 'never',
});

let handle;
let initialTurnId;
let steerResult;
let observed = false;
let completed = false;
const responses = [];

function sendCorrection() {
  if (!handle || initialTurnId !== handle.turnId || steerResult) return;
  // Do not await in the notification callback: the stream must keep draining.
  steerResult = handle.steer(correction).then(
    () => ({ accepted: true }),
    (error) => ({ accepted: false, error }),
  );
}

try {
  const { events } = await thread.runStreamed(prompt, {
    signal: controller.signal,
    preserveInputOrder: true,
    onTurnStarted(turn) {
      handle = turn;
      sendCorrection();
    },
    onNotification(notification) {
      if (notification.method !== 'item/completed') return;
      const { item, turnId } = notification.params;
      if (item.type !== 'userMessage') return;
      const text = item.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
      if (text === prompt) {
        initialTurnId = turnId;
        sendCorrection();
      } else if (text === correction && turnId === initialTurnId) {
        observed = true;
      }
    },
  });
  for await (const event of events) {
    if (event.type === 'item.completed' && event.item.type === 'agent_message') responses.push(event.item.text);
    if (event.type === 'turn.completed') completed = true;
  }
  assert.ok(steerResult, 'The initial prompt and active turn were observed');
  assert.equal((await steerResult).accepted, true, 'App Server acknowledged the correction');
  assert.ok(observed, 'The correction appeared as a user message in the same turn');
  assert.ok(completed, 'The turn completed');
  assert.equal(responses.at(-1)?.trim(), marker, 'The model followed the correction');
  await assert.rejects(handle.steer('Too late'), 'A completed turn cannot be steered');
  console.log('PASS: Codex acknowledged and followed the correction in the same completed turn.');
} finally {
  clearTimeout(timeout);
  try {
    await thread.close();
  } finally {
    await rm(project, { recursive: true, force: true });
  }
}
