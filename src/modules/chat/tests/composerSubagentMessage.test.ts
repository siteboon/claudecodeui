import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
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

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  queued = [];
  resetChatDrafts();
  localStorage.clear();
  vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    if (path.endsWith('/api/user/drafts/queued-message') && init?.method === 'POST') {
      const { queuedMessage } = JSON.parse(String(init.body)) as { queuedMessage: Stored };
      queued.push(queuedMessage);
      return json({ success: true, queuedMessage: { attachments: [], ...queuedMessage }, appended: false });
    }
    return json({ success: true, drafts: [] });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const render = ({ isLoading = false, activity }: { isLoading?: boolean; activity?: SessionActivityMap } = {}) => {
  const sent: Array<Record<string, unknown>> = [];
  const view = renderHook(() => useChatComposerState({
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
    canAbortSession: true,
    tokenBudget: null,
    processingSessions: activity,
    sendMessage: (message) => { sent.push(message as Record<string, unknown>); },
    supportsSteering: true,
    scrollToBottom: () => undefined,
    addMessage: () => undefined,
    setIsUserScrolledUp: () => undefined,
    setPendingPermissionRequests: () => undefined,
  }));
  act(() => { view.result.current.setInput('my unfinished draft'); });
  return { view, sent };
};

const send = async (view: ReturnType<typeof render>['view']) => {
  let result: string | undefined;
  await act(async () => { result = view.result.current.sendToSubagent(TARGET, 'status?'); });
  return result;
};

const holding = new Map([['session-1', { statusText: null, canInterrupt: true, background: true, tasks: [] }]]) as unknown as SessionActivityMap;

test('an idle session takes it as a turn and the composer draft stays', async () => {
  const { view, sent } = render();

  assert.equal(await send(view), 'sent');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'chat.send');
  assert.match(String(sent[0].content), /SendMessage \(to: "a1b2c3"\)/);
  assert.equal(view.result.current.input, 'my unfinished draft');
});

test('a running turn is steered', async () => {
  const { view, sent } = render({ isLoading: true });

  assert.equal(await send(view), 'sent');
  assert.equal(sent[0].type, 'chat.steer');
  assert.equal(view.result.current.input, 'my unfinished draft');
});

test('while only background work runs it is queued to join that work, not sent over it', async () => {
  const { view, sent } = render({ activity: holding });

  assert.equal(await send(view), 'queued');
  assert.equal(sent.filter((frame) => frame.type === 'chat.send').length, 0);
  assert.equal(queued[0].options?.joinHeldWork, true);
  assert.equal(view.result.current.input, 'my unfinished draft');
});

test('it is not appended to a message the user already queued', async () => {
  const { view } = render({ activity: holding });

  assert.equal(await send(view), 'queued');
  assert.equal(await send(view), 'refused');
  assert.equal(queued.length, 1);
});
