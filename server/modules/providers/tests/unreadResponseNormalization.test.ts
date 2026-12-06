import assert from 'node:assert/strict';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { CodexSessionsProvider } from '@/modules/providers/list/codex/codex-sessions.provider.js';

test('Codex live and stored answers preserve their phase and native identity', () => {
  const sessions = new CodexSessionsProvider();
  for (const phase of ['commentary', 'final_answer', undefined]) {
    const message = { role: 'assistant', content: 'Inspect the output' };
    const [live] = sessions.normalizeMessage({ type: 'item', itemType: 'agent_message', itemId: 'native',
      responsePhase: phase, message }, 'session');
    const [stored] = sessions.normalizeMessage({ type: 'assistant', uuid: 'native', responsePhase: phase, message }, 'session');
    for (const row of [live, stored]) {
      assert.equal(row.kind, 'text');
      assert.equal(row.responseId, 'native');
      assert.equal(row.responsePhase, phase);
    }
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
