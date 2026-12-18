import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import { mapCliOptionsToSDK, queryClaudeSDK } from '@/modules/providers/list/claude/claude-runtime.provider.js';
import type { NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

/**
 * Claude replies stream: the SDK's partial-message events (`stream_event`)
 * reach the client as `stream_delta`, and the streamed row is closed with
 * `stream_end` before the complete `text` row the client folds into it.
 * These drive `queryClaudeSDK` with a scripted SDK stream (see
 * claude-runtime-hold.test.ts for the seam).
 */

const SESSION_ID = 'app-stream-session';
const NATIVE_ID = 'native-stream-session';

type Scripted = {
  emit: (message: Record<string, unknown>) => void;
  end: () => void;
  released: () => boolean;
  stopped: string[];
  /** When set, stop_task is recorded but never answered. */
  stopHangs: boolean;
};

/** A stand-in for the SDK query: yields what the test emits, and reads the held prompt to notice its release. */
function createScriptedQuery(): { createQuery: NonNullable<ProviderRuntimeContext['createQuery']>; script: Scripted } {
  const queue: Array<Record<string, unknown> | null> = [];
  let wake: (() => void) | null = null;
  let released = false;
  const stopped: string[] = [];

  const script: Scripted = {
    emit: (message) => { queue.push(message); wake?.(); },
    end: () => { queue.push(null); wake?.(); },
    released: () => released,
    stopped,
    stopHangs: false,
  };

  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt }) => {
    void (async () => {
      for await (const _message of prompt) { /* the CLI reads its stdin */ }
      released = true;
    })();

    const iterator = (async function* () {
      for (;;) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => { wake = resolve; });
          wake = null;
          continue;
        }
        const next = queue.shift();
        if (next === null || next === undefined) {
          return;
        }
        yield next;
      }
    })();

    return Object.assign(iterator, {
      interrupt: async () => {},
      stopTask: async (taskId: string) => {
        stopped.push(taskId);
        if (script.stopHangs) await new Promise(() => {});
      },
    });
  };

  return { createQuery, script };
}

async function withRun(
  runTest: (context: { script: Scripted; sent: NormalizedMessage[]; done: Promise<unknown> }) => Promise<void>,
): Promise<void> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-stream-deltas-'));
  const { createQuery, script } = createScriptedQuery();
  const sent: NormalizedMessage[] = [];
  const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null };
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    createQuery,
  };

  try {
    const done = queryClaudeSDK('hello', { sessionId: SESSION_ID, cwd }, writer as never, context);
    await runTest({ script, sent, done });
    script.end();
    await done;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 25); });

// A fixed settle can be too short on a loaded machine; the supersede tests
// wait for the run to have actually processed its turn instead.
async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) {
    await settle();
  }
  assert.ok(condition(), 'condition never became true');
}

const init = () => ({ type: 'system', subtype: 'init', session_id: NATIVE_ID });
const streamEvent = (event: Record<string, unknown>, parentToolUseId: string | null = null) => ({
  type: 'stream_event', session_id: NATIVE_ID, parent_tool_use_id: parentToolUseId, uuid: `se-${Math.random()}`, event,
});
const textDelta = (text: string, parentToolUseId: string | null = null) => streamEvent(
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }, parentToolUseId,
);
const assistantText = (text: string) => ({
  type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null, uuid: `a-${text}`,
  message: { role: 'assistant', content: [{ type: 'text', text }] },
});
const toolUse = (id: string) => ({
  type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'date' } }] },
});
const toolResult = (id: string) => ({
  type: 'user', session_id: NATIVE_ID, parent_tool_use_id: null,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: '2026' }] },
});
const result = () => ({ type: 'result', subtype: 'success', session_id: NATIVE_ID, result: 'ok', duration_ms: 1, num_turns: 1 });

/** The frames that matter here, in order: deltas by their text, the rest by kind. */
const trace = (sent: NormalizedMessage[]) => sent
  .filter((message) => ['stream_delta', 'stream_end', 'text', 'tool_use', 'tool_result', 'complete'].includes(message.kind))
  .map((message) => (message.kind === 'stream_delta' ? `delta:${message.content}` : message.kind === 'text' ? `text:${message.content}` : message.kind));

test('the SDK is asked for partial messages', () => {
  assert.equal(mapCliOptionsToSDK({}).includePartialMessages, true);
});

test('text deltas stream, and the streamed row closes before its complete text', async () => {
  await withRun(async ({ script, sent }) => {
    script.emit(init());
    script.emit(streamEvent({ type: 'message_start', message: {} }));
    script.emit(streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
    script.emit(textDelta('Hel'));
    script.emit(textDelta('lo'));
    // The CLI emits the complete message before the block's content_block_stop.
    script.emit(assistantText('Hello'));
    script.emit(streamEvent({ type: 'content_block_stop', index: 0 }));
    script.emit(streamEvent({ type: 'message_stop' }));
    script.emit(result());
    await waitFor(() => sent.some((message) => message.kind === 'complete'));

    assert.deepEqual(trace(sent), ['delta:Hel', 'delta:lo', 'stream_end', 'text:Hello', 'complete']);
    assert.ok(sent.filter((message) => message.kind === 'stream_delta').every((message) => message.sessionId === NATIVE_ID));
  });
});

test('subagent and thinking deltas are not streamed', async () => {
  await withRun(async ({ script, sent }) => {
    script.emit(init());
    script.emit(streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } }));
    script.emit(textDelta('from a subagent', 'toolu_agent'));
    script.emit(streamEvent({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"a"' } }));
    script.emit(result());
    await waitFor(() => sent.some((message) => message.kind === 'complete'));

    assert.equal(sent.filter((message) => message.kind === 'stream_delta' || message.kind === 'stream_end').length, 0);
  });
});

test('text on both sides of a tool call streams as two rows', async () => {
  await withRun(async ({ script, sent }) => {
    script.emit(init());
    script.emit(textDelta('Checking.'));
    script.emit(assistantText('Checking.'));
    script.emit(streamEvent({ type: 'content_block_stop', index: 0 }));
    script.emit(toolUse('toolu_date'));
    script.emit(toolResult('toolu_date'));
    script.emit(textDelta('It is '));
    script.emit(textDelta('2026.'));
    script.emit(assistantText('It is 2026.'));
    script.emit(streamEvent({ type: 'content_block_stop', index: 0 }));
    script.emit(result());
    await waitFor(() => sent.some((message) => message.kind === 'complete'));

    assert.deepEqual(trace(sent), [
      'delta:Checking.', 'stream_end', 'text:Checking.',
      'tool_use', 'tool_result',
      'delta:It is ', 'delta:2026.', 'stream_end', 'text:It is 2026.',
      'complete',
    ]);
  });
});
