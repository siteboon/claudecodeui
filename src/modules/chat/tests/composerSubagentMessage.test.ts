import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import type { SubagentSendResult } from '@/modules/chat/utils/subagentRelay';
import { resetChatDrafts } from '@/shared/chatDrafts';
import type { PermissionMode, Project, ProjectSession, SessionActivityMap } from '@/shared/types';

/**
 * A message from the subagent window goes to the main agent without passing
 * through the composer, and without replacing the process the subagent runs in.
 */

const PROJECT: Project = { projectId: 'project-1', displayName: 'Project One', fullPath: '/tmp/project-one' };
const SESSION: ProjectSession = { id: 'session-1' };
const TARGET = { id: 'a1b2c3', label: 'Explore' };

type Stored = { content: string; options?: Record<string, unknown>; attachments?: unknown[] };
let queued: Stored[];
/** What the server lists as running; null makes that request fail. */
let runningSessions: Array<{ sessionId: string; background?: boolean }> | null;
/** Runs while the server is asked what is running. */
let whileAsked: (() => void) | null;
/** Answers a queue request instead of storing the message. */
let queueFailure: (() => Response) | null;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  queued = [];
  runningSessions = [];
  whileAsked = null;
  queueFailure = null;
  resetChatDrafts();
  localStorage.clear();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    if (path.endsWith('/api/providers/sessions/running')) {
      whileAsked?.();
      return runningSessions ? json({ success: true, data: { sessions: runningSessions } }) : json({}, 502);
    }
    if (path.endsWith('/api/user/drafts/queued-message') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { queuedMessage: Stored; refuseIfWaiting?: boolean };
      if (queueFailure) {
        return queueFailure();
      }
      if (body.refuseIfWaiting && queued.length > 0) {
        return json({ error: { code: 'QUEUED_MESSAGE_WAITING', message: 'Another message is already queued.' } }, 409);
      }
      queued.push(body.queuedMessage);
      return json({ success: true, queuedMessage: { attachments: [], ...body.queuedMessage }, appended: false });
    }
    return json({ success: true, drafts: [] });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Args = { isLoading?: boolean; isConnected?: boolean; activity?: SessionActivityMap };

const render = (initialProps: Args = {}) => {
  const sent: Array<Record<string, unknown>> = [];
  const shown: Array<{ type?: string }> = [];
  const view = renderHook(({ isLoading = false, isConnected = true, activity }: Args) => useChatComposerState({
    selectedProject: PROJECT,
    selectedSession: SESSION,
    currentSessionId: SESSION.id ?? null,
    provider: 'claude',
    permissionMode: 'default',
    cyclePermissionMode: () => undefined,
    resolvePermissionModeForProvider: () => 'default' as PermissionMode,
    currentProviderModel: 'model-1',
    currentProviderEffort: 'medium',
    isLoading,
    isConnected,
    canAbortSession: true,
    tokenBudget: null,
    processingSessions: activity,
    sendMessage: (message) => { sent.push(message as Record<string, unknown>); },
    supportsSteering: true,
    scrollToBottom: () => undefined,
    addMessage: (message) => { shown.push(message); },
    setIsUserScrolledUp: () => undefined,
    setPendingPermissionRequests: () => undefined,
  }), { initialProps });
  act(() => { view.result.current.setInput('my unfinished draft'); });
  return { view, sent, shown };
};

/** Sends from the window and collects everything it is told about the message. */
const send = async (view: ReturnType<typeof render>['view']) => {
  const results: SubagentSendResult[] = [];
  await act(async () => { await view.result.current.sendToSubagent(TARGET, 'status?', (result) => results.push(result)); });
  return results;
};

const holding = new Map([['session-1', { statusText: null, canInterrupt: true, background: true, tasks: [] }]]) as unknown as SessionActivityMap;

test('an idle session takes it as a turn and the composer draft stays', async () => {
  const { view, sent } = render();

  assert.deepEqual(await send(view), ['sent']);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'chat.send');
  assert.match(String(sent[0].content), /SendMessage \(to: "a1b2c3"\)/);
  assert.equal(view.result.current.input, 'my unfinished draft');
});

test('a running turn is steered', async () => {
  const { view, sent } = render({ isLoading: true });

  assert.deepEqual(await send(view), ['sent']);
  assert.equal(sent[0].type, 'chat.steer');
  assert.equal(view.result.current.input, 'my unfinished draft');
});

test('a steer leaves the composer alone even when it holds the very same text', async () => {
  const { view, sent } = render({ isLoading: true });
  await send(view);
  const relay = String(sent[0].content);
  act(() => { view.result.current.setInput(relay); });

  await send(view);
  assert.equal(sent[1].content, relay);
  assert.equal(view.result.current.input, relay);
  assert.equal(localStorage.getItem('chat-input-history'), null, 'ArrowUp does not bring it back either');
});

test('while only background work runs it is queued to join that work, not sent over it', async () => {
  runningSessions = [{ sessionId: 'session-1', background: true }];
  const { view, sent } = render({ activity: holding });

  assert.deepEqual(await send(view), ['queued']);
  assert.equal(sent.filter((frame) => frame.type === 'chat.send').length, 0);
  assert.equal(queued[0].options?.joinHeldWork, true);
  assert.equal(view.result.current.input, 'my unfinished draft');
});

test('background work this tab has not heard of yet is not sent over either', async () => {
  runningSessions = [{ sessionId: 'session-1', background: true }];
  const { view, sent } = render();

  assert.deepEqual(await send(view), ['queued']);
  assert.deepEqual(sent, []);
});

test('background work that shows up while the server is asked is not sent over', async () => {
  const activity: SessionActivityMap = new Map();
  const { view, sent } = render({ activity });
  whileAsked = () => holding.forEach((entry, id) => (activity as Map<string, typeof entry>).set(id, entry));

  assert.deepEqual(await send(view), ['queued']);
  assert.deepEqual(sent, []);
  assert.equal(queued[0].options?.joinHeldWork, true);
});

test('it is refused when the server does not say what the session is doing', async () => {
  runningSessions = null;
  const { view, sent } = render();

  assert.deepEqual(await send(view), ['refused']);
  assert.deepEqual(sent, []);
});

test('it is not appended to a message the user already queued', async () => {
  runningSessions = [{ sessionId: 'session-1', background: true }];
  // Queued in another tab: this one has no card for it.
  queued.push({ content: 'my own next message' });
  const { view, shown } = render({ activity: holding });

  assert.deepEqual(await send(view), ['refused']);
  assert.equal(queued.length, 1);
  assert.equal(view.result.current.input, 'my unfinished draft');
  assert.deepEqual(shown, []);
});

test('without a connection an idle session does not take it', async () => {
  const { view, sent, shown } = render({ isConnected: false });

  assert.deepEqual(await send(view), ['refused']);
  assert.deepEqual(sent, []);
  assert.deepEqual(shown, []);
});

test('without a connection a running turn gets it through the queue', async () => {
  const { view, sent } = render({ isLoading: true, isConnected: false });

  assert.deepEqual(await send(view), ['queued']);
  assert.deepEqual(sent, []);
  assert.equal(queued.length, 1);
});

test('a failed queue request is reported to the window and leaves the composer alone', async () => {
  runningSessions = [{ sessionId: 'session-1', background: true }];
  queueFailure = () => json({ error: { message: 'disk full' } }, 500);
  const { view, shown } = render({ activity: holding });

  assert.deepEqual(await send(view), ['refused']);
  assert.equal(view.result.current.input, 'my unfinished draft');
  assert.deepEqual(shown, []);
});

test('a turn that ends before reading it gives it back to the window, not to the composer', async () => {
  const { view, sent } = render({ isLoading: true });
  const results: SubagentSendResult[] = [];
  await act(async () => { await view.result.current.sendToSubagent(TARGET, 'status?', (result) => results.push(result)); });
  act(() => { view.result.current.handleSteerOutcome('session-1', String(sent[0].messageId), 'accepted'); });

  await act(async () => { view.rerender({ isLoading: false }); });

  assert.deepEqual(results, ['sent', 'unread']);
  assert.equal(view.result.current.input, 'my unfinished draft');
  assert.equal(view.result.current.pendingSteers.length, 0);
});

test('a steer refused because the turn had ended is queued, or handed back when that fails too', async () => {
  const { view, sent } = render({ isLoading: true });
  const steerAndRefuse = async () => {
    const results: SubagentSendResult[] = [];
    await act(async () => { await view.result.current.sendToSubagent(TARGET, 'status?', (result) => results.push(result)); });
    await act(async () => { view.result.current.handleSteerOutcome('session-1', String(sent.at(-1)?.messageId), 'refused'); });
    await vi.waitFor(() => assert.equal(results.length, 2));
    return results;
  };

  assert.deepEqual(await steerAndRefuse(), ['sent', 'queued']);
  assert.equal(queued[0].options?.joinHeldWork, true);
  assert.deepEqual(await steerAndRefuse(), ['sent', 'refused'], 'the first one still waits');
  assert.equal(queued.length, 1);
  assert.equal(view.result.current.input, 'my unfinished draft');
});
