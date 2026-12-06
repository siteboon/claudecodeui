import assert from 'node:assert/strict';

import { test } from 'vitest';

import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import type { NormalizedMessage } from '@/shared/types';

function row(id: string, fields: Partial<NormalizedMessage>): NormalizedMessage {
  return { id, sessionId: 's', timestamp: '2026-07-07T10:00:00Z', kind: 'text', role: 'assistant',
    content: id, provider: 'codex', ...fields };
}

test('only substantive answers and tools asking the user for input can begin unread content', () => {
  const messages = [
    row('progress', { responsePhase: 'commentary' }),
    row('thinking', { kind: 'thinking' }),
    row('tool', { kind: 'tool_use', toolName: 'Read', toolId: 'read-id' }),
    row('ask', { kind: 'tool_use', toolName: 'AskUserQuestion', toolId: 'ask-id' }),
    row('answer', { responsePhase: 'final_answer', responseId: 'final-id' }),
    row('progress at end', { responsePhase: 'commentary' }),
  ];
  const responses = normalizedToChatMessages(messages, true).filter(msg => msg.responseKind);
  assert.deepEqual(responses.map(m => [m.responseKind, m.responseId]), [['question', 'ask-id'], ['answer', 'final-id']]);
});

test('unphased prose is eligible after its turn ends and cached progress never becomes an extra answer', () => {
  const tool = row('tool', { kind: 'tool_use', toolName: 'Read' });
  const request = row('continue?', { responseId: 'question-in-prose' });
  const answer = row('answer', { responseId: 'terminal-id' });
  const first = [row('progress', {}), tool, request];
  const responseIds = (messages: NormalizedMessage[], complete: boolean) =>
    normalizedToChatMessages(messages, complete).filter(m => m.responseKind).map(m => m.responseId);
  assert.deepEqual(responseIds(first, false), []);
  assert.deepEqual(responseIds(first, true), ['question-in-prose']);
  const next = [...first, row('go ahead', { role: 'user' }), answer];
  assert.deepEqual(responseIds(next, false), ['question-in-prose']);
  assert.deepEqual(responseIds(next, true), ['question-in-prose', 'terminal-id']);
  assert.deepEqual(responseIds([row('progress', {}), tool], true), []);
});

test('restored input prompts qualify once, including form-only elicitation, without marking URL or tool approvals', () => {
  const input = { questions: [{ question: 'Which dataset?' }] };
  const receivedAt = new Date('2026-07-07T10:00:01Z');
  const ask = { toolName: 'AskUserQuestion', requestId: 'ask-1', input, receivedAt };
  const form = { toolName: 'McpElicitation', requestId: 'form-1', input: { mode: 'form', message: 'Which region?' }, receivedAt };
  const login = { ...form, requestId: 'url', input: { mode: 'url', message: 'Sign in' } };
  const approval = { ...ask, toolName: 'Bash', requestId: 'approval' };
  const pending = [ask, form, login, approval];
  const questions = (messages: NormalizedMessage[]) =>
    normalizedToChatMessages(messages, false, pending).filter(msg => msg.responseKind === 'question');
  assert.deepEqual(questions([]).map(msg => msg.content), ['Which dataset?', 'Which region?']);
  const transcript = [row('ask', { kind: 'tool_use', toolName: 'AskUserQuestion', toolId: 'native-1', toolInput: input })];
  assert.deepEqual(questions(transcript).map(msg => msg.responseId), ['native-1', 'form-1']);
});
