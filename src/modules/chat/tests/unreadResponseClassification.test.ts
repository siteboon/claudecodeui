import assert from 'node:assert/strict';

import { createElement } from 'react';
import { fireEvent, render } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import PermissionContext from '@/modules/chat/context/PermissionContext';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import type { NormalizedMessage } from '@/shared/types';
import { findFirstUnreadResponse, getSessionReadPosition, markResponsesRead, readPositionNeedsOlderMessages } from '@/shared/utils';

const toolRendererPlugin = vi.hoisted(() => vi.fn(() => null));
vi.mock('@/modules/plugins', async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  findToolRendererPlugin: toolRendererPlugin,
  PluginToolRenderer: () => createElement('div', { 'data-testid': 'plugin-tool' }),
}));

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

test('projects an active plan approval once and leaves passive plan cards out of unread tracking', () => {
  const old = row('old', { kind: 'tool_use', toolName: 'ExitPlanMode', toolId: 'old', toolInput: { plan: 'Current plan' } });
  const oldResult = row('old-result', { kind: 'tool_result', toolId: 'old', content: 'Approved' });
  const user = row('try again', { role: 'user' });
  const plan = row('plan', { kind: 'tool_use', toolName: 'ExitPlanMode', toolId: 'current', toolInput: { plan: 'Current plan' } });
  const approval = { toolName: 'ExitPlanMode', requestId: 'approve', input: { plan: 'Current plan' },
    receivedAt: new Date('2026-07-07T10:00:01Z') };
  const active = normalizedToChatMessages([old, oldResult, user, plan], false, [approval]);
  assert.deepEqual(active.filter(msg => msg.responseKind).map(msg => [msg.toolId, msg.responseId]), [['current', 'approve']]);
  const replay = normalizedToChatMessages([old, oldResult, user], false, [approval]);
  assert.deepEqual(replay.filter(msg => msg.responseKind).map(msg => [msg.toolName, msg.responseId]), [['ExitPlanMode', 'approve']]);
  assert.equal(normalizedToChatMessages([old, oldResult, user, plan]).some(msg => msg.responseKind), false);
});

test('background task notifications do not turn interim prose into an unread answer', () => {
  const progress = row('Still working', {});
  const notification = row('<task-notification><status>completed</status><summary>Background task completed</summary></task-notification>',
    { role: 'user' });
  const tool = row('read', { kind: 'tool_use', toolName: 'Read' });
  assert.equal(normalizedToChatMessages([progress, notification, tool]).some((msg) => msg.responseKind), false);
  assert.deepEqual(normalizedToChatMessages([progress, notification], true)
    .filter(msg => msg.responseKind).map(msg => msg.content), ['Still working']);
});

test.each(['ExitPlanMode', 'exit_plan_mode'])('renders %s controls for the exact pending approval ID', (toolName) => {
  const synthetic = toolName === 'exit_plan_mode';
  const input = synthetic ? '' : { plan: 'Current plan' };
  const pending = { requestId: 'permission-1', toolName, input };
  const messages = synthetic ? [] : [row('current', { kind: 'tool_use', toolId: 'tool-1', toolName, toolInput: input })];
  const [message] = normalizedToChatMessages(messages, false, [pending]);
  assert.equal(message.responseKind, 'question');
  assert.equal(message.responseId, 'permission-1');
  if (!synthetic) assert.equal(message.toolId, 'tool-1');
  const competing = { ...pending, requestId: 'different-plan' };
  const handlePermissionDecision = vi.fn();
  const paint = (active: boolean) => createElement(PermissionContext.Provider,
    { value: { pendingPermissionRequests: active ? [competing, pending] : [], handlePermissionDecision } },
    ...normalizedToChatMessages(messages, false, active ? [pending] : []).map((row) =>
      createElement(MessageComponent, { key: row.toolId, message: row, prevMessage: null, createDiff: () => [], provider: 'claude' }),
    ));
  const view = render(paint(false));
  expect(view.queryByRole('button', { name: 'Revise' })).toBeNull();
  view.rerender(paint(true));
  expect(view.getAllByRole('button', { name: 'Revise' })).toHaveLength(1);
  fireEvent.click(view.getByRole('button', { name: /Build/ }));
  expect(handlePermissionDecision).toHaveBeenCalledWith('permission-1', { allow: true });
});

test('a plugin can draw passive plan cards while active plans keep their native approval', () => {
  const input = { plan: 'Use the native approval control' };
  const plan = row('plan', { kind: 'tool_use', toolName: 'ExitPlanMode', toolId: 'tool-1', toolInput: input });
  const pending = { requestId: 'approval', toolName: 'exit_plan_mode', input };
  const handlePermissionDecision = vi.fn();
  const paint = (active: boolean) => createElement(PermissionContext.Provider,
    { value: { pendingPermissionRequests: active ? [pending] : [], handlePermissionDecision } },
    createElement(MessageComponent, { message: normalizedToChatMessages([plan], false, active ? [pending] : [])[0],
      prevMessage: null, createDiff: () => [], provider: 'claude' }));
  toolRendererPlugin.mockReturnValue({ id: 'plan-plugin' } as never);
  try {
    const view = render(paint(false));
    expect(view.getByTestId('plugin-tool')).toBeTruthy();
    view.rerender(paint(true));
    expect(view.queryByTestId('plugin-tool')).toBeNull();
    expect(view.getAllByRole('button', { name: 'Revise' })).toHaveLength(1);
    fireEvent.click(view.getByRole('button', { name: /Build/ }));
    expect(handlePermissionDecision).toHaveBeenCalledWith('approval', { allow: true });
  } finally {
    toolRendererPlugin.mockReturnValue(null);
  }
});

test('fills an unfinished native plan from its request and prefers an exact plan when both are present', () => {
  const other = row('other', { kind: 'tool_use', toolName: 'ExitPlanMode', toolId: 'other', toolInput: { plan: 'Other plan' } });
  const partial = row('partial', { kind: 'tool_use', toolName: 'ExitPlanMode', toolId: 'partial' });
  const complete = row('complete', { kind: 'tool_use', toolName: 'ExitPlanMode', toolId: 'complete',
    toolInput: '{"plan":"Current plan"}' });
  const request = { toolName: 'ExitPlanMode', requestId: 'approve', input: { plan: 'Current plan' } };

  const filled = normalizedToChatMessages([other, partial], false, [request]);
  assert.equal(filled.length, 2);
  assert.equal(filled[0].responseKind, undefined);
  assert.equal(filled[1].toolId, 'partial');
  assert.equal(filled[1].responseId, 'approve');
  assert.deepEqual(JSON.parse(String(filled[1].toolInput)), request.input);

  const matched = normalizedToChatMessages([other, complete, partial], false, [request]);
  assert.equal(matched.length, 3);
  assert.equal(matched[1].toolId, 'complete');
  assert.equal(matched[1].responseId, 'approve');
  assert.equal(matched[2].responseKind, undefined);
});

test('a steered message does not finalize prose within its active turn', () => {
  const narration = row('I will check the file.', {});
  const steer = row('Check the other folder too.', { role: 'user', isSteeredMessage: true });
  const tool = row('read', { kind: 'tool_use', toolName: 'Read' });
  const messages = normalizedToChatMessages([narration, steer, tool]);
  assert.equal(messages[1].isSteeredMessage, true);
  assert.equal(messages.some((message) => message.responseKind), false);

  const nextTurn = row('A new turn', { role: 'user' });
  assert.deepEqual(normalizedToChatMessages([narration, nextTurn, tool])
    .filter(message => message.responseKind).map(message => message.content), [narration.content]);
});

test('ignores invisible trailing assistant text when finalizing an answer', () => {
  const messages = [row('Done', {}), row('blank', { content: ' \n ' })];
  expect(normalizedToChatMessages(messages, true).map(({ content, responseKind }) => [content, responseKind]))
    .toEqual([['Done', 'answer']]);
});

test('restores a repeated pending question after its answered copy in the previous turn', () => {
  const input = { questions: [{ question: 'Which dataset?' }] };
  const messages = [
    row('previous question', { kind: 'tool_use', toolName: 'AskUserQuestion', toolId: 'first', toolInput: input }),
    row('previous result', { kind: 'tool_result', toolId: 'first', content: 'A' }),
    row('new turn', { role: 'user' }),
  ];
  const pending = { toolName: 'AskUserQuestion', requestId: 'second', input, receivedAt: new Date('2026-07-07T10:00:01Z') };
  const projected = normalizedToChatMessages(messages, false, [pending]);
  expect(projected.find(({ toolId }) => toolId === 'first')?.toolResult?.content).toBe('A');
  expect(projected.at(-1)).toMatchObject({ content: 'Which dataset?', responseKind: 'question', responseId: 'second' });
});

test('a live Codex plan stops shimmering when its result arrives before history loads', () => {
  const toolId = 'codex-live:execution:item_1';
  const plan = row(toolId, { kind: 'tool_use', toolName: 'ExitPlanMode', toolId, toolInput: { plan: 'Check the output' } });
  const paintPlan = (rows: NormalizedMessage[]) => {
    const [message] = normalizedToChatMessages(rows, false);
    return createElement(MessageComponent, { message, prevMessage: null, createDiff: () => [], provider: 'codex' });
  };
  const view = render(paintPlan([plan]));
  expect(view.container.querySelector('.animate-shimmer')).toBeTruthy();
  view.rerender(paintPlan([plan, row(`${toolId}_result`, { kind: 'tool_result', toolId, content: '' })]));
  expect(view.container.querySelector('.animate-shimmer')).toBeNull();
  expect(view.getByRole('button', { name: 'Toggle plan' })).toBeTruthy();
});

test('repeating a Codex item number cannot substitute for the saved answer', () => {
  const sessionId = 'repeating-codex-items';
  const firstTurn = [
    row('First prompt', { role: 'user', timestamp: '2026-07-07T10:00:00Z' }),
    row('codex-live:first:item_0', { responsePhase: 'final_answer', content: 'Done', timestamp: '2026-07-07T10:00:01Z' }),
  ];
  const nextTurn = [
    row('Second prompt', { role: 'user', timestamp: '2026-07-07T10:00:02Z' }),
    row('codex-live:second:item_0', { responsePhase: 'final_answer', content: 'Done', timestamp: '2026-07-07T10:00:03Z' }),
  ];
  markResponsesRead(sessionId, normalizedToChatMessages(firstTurn, true), 1);
  const position = getSessionReadPosition(sessionId)!;
  expect(position.responseId).toBeUndefined();
  const suffix = normalizedToChatMessages(nextTurn, true);
  expect(readPositionNeedsOlderMessages(suffix, position)).toBe(true);
  expect(findFirstUnreadResponse(suffix, position)).toBe(1);
  expect(findFirstUnreadResponse(normalizedToChatMessages([...firstTurn, ...nextTurn], true), position)).toBe(3);
});

test('a new approval with the same text leaves the already completed plan passive', () => {
  const input = { plan: 'Check the output' };
  const old = row('old-plan', { kind: 'tool_use', toolName: 'ExitPlanMode', toolId: 'old', toolInput: input });
  const completed = row('old-plan-result', { kind: 'tool_result', toolId: 'old', content: '' });
  const pending = { requestId: 'new-approval', toolName: 'ExitPlanMode', input, receivedAt: new Date('2026-07-07T10:00:01Z') };
  const projected = normalizedToChatMessages([old, completed], false, [pending]);
  expect(projected.find((message) => message.toolId === 'old')?.responseKind).toBeUndefined();
  expect(projected.find((message) => message.toolId === 'new-approval')).toMatchObject({
    responseKind: 'question', responseId: 'new-approval',
  });
});

test('opens a completed multipart Cursor answer at its first text block', () => {
  const messages = [
    { ...row('progress', { provider: 'cursor' }), responseGroupId: 'progress' },
    row('reasoning', { provider: 'cursor', kind: 'thinking' }),
    { ...row('first block', { provider: 'cursor', responseId: 'first' }), responseGroupId: 'blob' },
    { ...row('second block', { provider: 'cursor', responseId: 'second' }), responseGroupId: 'blob' },
  ];
  const projected = normalizedToChatMessages(messages, true);
  const unread = findFirstUnreadResponse(projected, { throughTime: 0 }, true);
  expect(projected[unread]?.content).toBe('first block');
  expect(projected[unread + 1]?.responseId).toBe('second');
  expect(projected.find(message => message.content === 'progress')?.responseKind).toBeUndefined();
});

test.each([false, true])('a visible answer advances after plan approval while protecting an unseen receipt: %s', (otherTab) => {
  const sessionId = `resolved-plan-${otherTab}`;
  const prompt = row('prompt', { provider: 'claude', role: 'user', transcriptAnchorId: 'prompt-id' });
  const plan = row('plan', { provider: 'claude', kind: 'tool_use', toolName: 'ExitPlanMode', toolId: 'native-plan',
    timestamp: '2026-07-07T10:00:01Z', toolInput: { plan: 'Read the file' } });
  const approval = { requestId: 'approval-request', toolName: 'ExitPlanMode', input: { plan: 'Read the file' } };
  const final = row('final', { provider: 'claude', responsePhase: 'final_answer', responseId: 'final-answer',
    timestamp: '2026-07-07T10:00:03Z' });
  const active = normalizedToChatMessages([prompt, plan], false, [approval]);
  markResponsesRead(sessionId, active, 1);
  expect(active[1].responseId).toBe('approval-request');

  if (otherTab) {
    localStorage.setItem(`cloudcli:session-read:v1:${sessionId}`, JSON.stringify({
      responseId: 'unseen-response', turnId: 'prompt-id', throughTime: Date.parse('2026-07-07T10:00:02Z'),
    }));
  }
  const resolved = normalizedToChatMessages([prompt, plan, final], true);
  expect(resolved[1].responseKind).toBeUndefined();
  markResponsesRead(sessionId, resolved, 2, undefined, {
    hasMore: false, visibleIndices: new Set([2]), isCurrent: () => true,
  });
  expect(getSessionReadPosition(sessionId)?.responseId).toBe(otherTab ? 'unseen-response' : 'final-answer');
});

test('a plan approval received before its tool row keeps a native receipt anchor', () => {
  const sessionId = 'replayed-plan-approval';
  const prompt = row('prompt', { provider: 'claude', role: 'user', transcriptAnchorId: 'prompt-id' });
  const toolInput = { plan: 'Read the file' };
  const toolId = 'native-plan';
  const approval = { requestId: 'approval-request', toolName: 'ExitPlanMode', toolId, input: toolInput,
    receivedAt: new Date('2026-07-07T10:00:01Z') };
  const active = normalizedToChatMessages([prompt], false, [approval]);
  markResponsesRead(sessionId, active, 1);
  expect(active[1].responseId).toBe('approval-request');

  const plan = row('plan', { provider: 'claude', kind: 'tool_use', toolName: 'ExitPlanMode', toolId, toolInput,
    timestamp: '2026-07-07T10:00:01Z' });
  const final = row('final', { provider: 'claude', responsePhase: 'final_answer', responseId: 'final-answer',
    timestamp: '2026-07-07T10:00:03Z' });
  const resolved = normalizedToChatMessages([prompt, plan, final], true);
  expect(readPositionNeedsOlderMessages(resolved, getSessionReadPosition(sessionId)!)).toBe(false);
  markResponsesRead(sessionId, resolved, 2, undefined, {
    hasMore: false, visibleIndices: new Set([2]), isCurrent: () => true,
  });
  expect(getSessionReadPosition(sessionId)?.responseId).toBe('final-answer');
});
