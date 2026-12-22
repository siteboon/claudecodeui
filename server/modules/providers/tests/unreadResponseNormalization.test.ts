import assert from 'node:assert/strict';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { CodexSessionsProvider } from '@/modules/providers/list/codex/codex-sessions.provider.js';
import { CursorSessionsProvider } from '@/modules/providers/list/cursor/cursor-sessions.provider.js';

test('Codex live answers retain their phase while only stored answers carry a durable identity', () => {
  const sessions = new CodexSessionsProvider();
  for (const phase of ['commentary', 'final_answer', undefined]) {
    const message = { role: 'assistant', content: 'Inspect the output' };
    const [live] = sessions.normalizeMessage({ type: 'item', itemType: 'agent_message', itemId: 'native',
      responsePhase: phase, message }, 'session');
    const [stored] = sessions.normalizeMessage({ type: 'assistant', uuid: 'native', responsePhase: phase, message }, 'session');
    for (const row of [live, stored]) {
      assert.equal(row.kind, 'text');
      assert.equal(row.responsePhase, phase);
    }
    assert.equal(live.id, 'native');
    assert.equal(live.responseId, undefined);
    assert.equal(stored.responseId, 'native');
  }
  const [reasoning] = sessions.normalizeMessage({ type: 'item', itemType: 'reasoning', itemId: 'thinking',
    message: { role: 'assistant', content: 'Consider two approaches' } }, 'session');
  assert.equal(reasoning.kind, 'thinking');
});

test('Claude text that leads to a tool call is commentary, the terminal response is an answer', () => {
  const sessions = new ClaudeSessionsProvider();
  const base = { type: 'assistant', uuid: 'native' };
  const text = { type: 'text', text: 'Inspect the output' };
  const ask = { type: 'tool_use', name: 'AskUserQuestion', id: 'ask-1', input: { questions: [] } };
  const [progress, question] = sessions.normalizeMessage({ ...base,
    message: { role: 'assistant', content: [text, ask], stop_reason: null } }, 'session');
  assert.equal(progress.responsePhase, 'commentary');
  assert.equal(question.toolName, 'AskUserQuestion');
  assert.equal(question.toolId, 'ask-1');
  const [answer] = sessions.normalizeMessage({ ...base,
    message: { role: 'assistant', content: [text], stop_reason: 'end_turn' } }, 'session');
  assert.equal(answer.responsePhase, 'final_answer');
  assert.equal(answer.responseId, answer.id);
});

test('a live Codex proposed plan is a completed tool card', () => {
  const sessions = new CodexSessionsProvider();
  const [plan, result] = sessions.normalizeMessage({
    type: 'item', itemType: 'agent_message', itemId: 'item_1',
    message: { role: 'assistant', content: '<proposed_plan>Verify the output</proposed_plan>' },
  }, 'session');
  assert.equal(plan.kind, 'tool_use');
  assert.equal(plan.toolName, 'ExitPlanMode');
  assert.deepEqual(plan.toolInput, { plan: 'Verify the output' });
  assert.equal(result.kind, 'tool_result');
  assert.equal(result.toolId, plan.toolId);
  assert.equal(result.content, '');
});

test('Claude preserves the steer marker on stored prompt attachments', () => {
  const sessions = new ClaudeSessionsProvider();
  const [steer] = sessions.normalizeMessage({ type: 'attachment', uuid: 'attachment', attachment: {
    type: 'queued_command', commandMode: 'prompt', source_uuid: 'steer', prompt: 'Check the other folder too.',
  } }, 'session');
  const [prompt] = sessions.normalizeMessage({ type: 'user', uuid: 'prompt',
    message: { role: 'user', content: 'A new turn' } }, 'session');
  assert.equal(steer.role, 'user');
  assert.equal(steer.isSteeredMessage, true);
  assert.equal(steer.transcriptAnchorId, undefined);
  assert.equal(prompt.isSteeredMessage, undefined);
  assert.equal(prompt.transcriptAnchorId, 'prompt');
});

test('Cursor groups distinct text rows from the same assistant blob', () => {
  const sessions = new CursorSessionsProvider();
  const blobs = [
    { id: 'assistant', sequence: 1, rowid: 1, content: { role: 'assistant', content: [
      { type: 'text', text: 'First block' },
      { type: 'text', text: 'Second block' },
    ] } },
    { id: 'user', sequence: 2, rowid: 2, content: { role: 'user', content: [
      { type: 'text', text: 'Next prompt' },
    ] } },
  ];
  const [first, second, prompt] = sessions.normalizeCursorBlobs(blobs, 'session');
  assert.equal(first.responseGroupId, 'assistant');
  assert.equal(second.responseGroupId, first.responseGroupId);
  assert.notEqual(second.responseId, first.responseId);
  assert.equal(prompt.responseGroupId, undefined);
});
