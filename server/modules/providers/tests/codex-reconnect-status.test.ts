import assert from 'node:assert/strict';
import test from 'node:test';

import { Codex } from '@openai/codex-sdk';
import type { Thread, ThreadEvent } from '@openai/codex-sdk';

import { codexRuntime } from '@/modules/providers/list/codex/codex-runtime.provider.js';
import type { NormalizedMessage, ProviderRuntimeContext } from '@/shared/index.js';
import { createNormalizedMessage } from '@/shared/index.js';

/**
 * Codex 0.177 retries an overloaded or dropped response stream inside the same
 * turn and reports each attempt as `Reconnecting... N/M (reason)`. Each attempt
 * used to land in the transcript as a red error although the turn was still
 * alive and often recovered. They are now a transient status line that clears
 * once the stream resumes.
 */

const OVERLOADED = 'Our servers are currently overloaded. Please try again later.';
const reconnect = (attempt: number, reason?: string): ThreadEvent => ({
  type: 'error',
  message: `Reconnecting... ${attempt}/5${reason === undefined ? '' : ` (${reason})`}`,
});
const reply: ThreadEvent = { type: 'item.completed', item: { type: 'agent_message', id: 'reply', text: 'Done' } };
const complete: ThreadEvent = { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0, reasoning_output_tokens: 0 } };

async function run(t: test.TestContext, events: ThreadEvent[]) {
  const frames: NormalizedMessage[] = [];
  t.mock.method(Codex.prototype, 'startThread', () => ({
    id: 'native-thread',
    async runStreamed() {
      return { events: (async function* () { yield* events; })() };
    },
  }) as unknown as Thread);
  t.mock.method(console, 'error', () => {});
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => 'test-model',
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
    isProviderInstalled: async () => true,
    normalizeMessage: (raw) => {
      const event = raw as Record<string, unknown>;
      if (event.type === 'error' || event.type === 'turn_failed') {
        const message = event.message ?? (event.error as { message?: string } | undefined)?.message;
        return [createNormalizedMessage({ kind: 'error', provider: 'codex', content: String(message ?? 'Provider failure') })];
      }
      return event.itemType === 'agent_message'
        ? [createNormalizedMessage({ kind: 'text', role: 'assistant', provider: 'codex', content: 'Done' })] : [];
    },
  };
  await codexRuntime.run('prompt', { sessionId: 'app-reconnect', cwd: process.cwd() }, {
    isWebSocketWriter: true, send: (frame) => { frames.push(frame as NormalizedMessage); },
  }, context);
  return { frames };
}

const statuses = (frames: NormalizedMessage[]) => frames.filter((frame) => frame.kind === 'status' && frame.text !== 'token_budget');

test('an overloaded stream retried inside the turn shows each attempt and its cause, then clears', async (t) => {
  const { frames } = await run(t, [
    { type: 'thread.started', thread_id: 'native-thread' },
    { type: 'turn.started' },
    reconnect(2, `stream disconnected before completion: ${OVERLOADED}`),
    reconnect(3, `stream disconnected before completion: ${OVERLOADED}`),
    reply,
    complete,
  ]);

  assert.deepEqual(statuses(frames).map(({ text, statusDetail, clearStatus }) => ({ text, statusDetail, clearStatus })), [
    { text: 'Reconnecting 2/5', statusDetail: OVERLOADED, clearStatus: undefined },
    { text: 'Reconnecting 3/5', statusDetail: OVERLOADED, clearStatus: undefined },
    { text: undefined, statusDetail: undefined, clearStatus: true },
  ]);
  assert.ok(statuses(frames).every((frame) => frame.sessionId === 'native-thread' && frame.provider === 'codex'));
  const clearIndex = frames.findIndex((frame) => frame.clearStatus === true);
  assert.ok(clearIndex < frames.findIndex((frame) => frame.kind === 'text'), 'cleared before the reply streams');
  assert.equal(frames.filter((frame) => frame.kind === 'error').length, 0);
  assert.equal(frames.filter((frame) => frame.kind === 'complete' && frame.exitCode === 0).length, 1);
});

test('a reconnect without a parenthesized cause shows only the attempt', async (t) => {
  const { frames } = await run(t, [{ type: 'turn.started' }, reconnect(1), reply, complete]);
  const [attempt] = statuses(frames);
  assert.equal(attempt.text, 'Reconnecting 1/5');
  assert.equal(attempt.statusDetail, undefined);
});

test('a turn without reconnects sends no status lines', async (t) => {
  const { frames } = await run(t, [{ type: 'turn.started' }, reply, complete]);
  assert.deepEqual(statuses(frames), []);
});

test('a terminal failure after reconnects is still reported once', async (t) => {
  const { frames } = await run(t, [
    { type: 'turn.started' },
    reconnect(5, `stream disconnected before completion: ${OVERLOADED}`),
    { type: 'turn.failed', error: { message: 'Selected model is at capacity. Please try a different model.' } },
  ]);

  const clearIndex = frames.findIndex((frame) => frame.clearStatus === true);
  const errorIndex = frames.findIndex((frame) => frame.kind === 'error');
  assert.ok(clearIndex >= 0 && clearIndex < errorIndex, 'the reconnect line ends before the failure');
  assert.equal(frames.filter((frame) => frame.kind === 'error').length, 1);
  assert.match(frames[errorIndex].content ?? '', /at capacity/);
  assert.equal(frames.filter((frame) => frame.kind === 'complete' && frame.exitCode === 1).length, 1);
});

test('a long provider cause is bounded', async (t) => {
  const { frames } = await run(t, [{ type: 'turn.started' }, reconnect(1, 'x'.repeat(1_000)), reply, complete]);
  assert.equal(statuses(frames)[0].statusDetail?.length, 300);
});

test('the switch to HTTPS after WebSocket attempts run out is a reconnect, not an error card', async (t) => {
  const { frames } = await run(t, [
    { type: 'turn.started' },
    reconnect(5, `stream disconnected before completion: ${OVERLOADED}`),
    { type: 'item.completed', item: { type: 'error', id: 'fallback', message: `Falling back from WebSockets to HTTPS transport. stream disconnected before completion: ${OVERLOADED}` } },
    reconnect(1, 'stream closed before response.completed'),
    reply,
    complete,
  ]);

  assert.deepEqual(statuses(frames).map(({ text, statusDetail }) => [text, statusDetail]), [
    ['Reconnecting 5/5', OVERLOADED],
    ['Reconnecting over HTTPS', OVERLOADED],
    ['Reconnecting 1/5', 'stream closed before response.completed'],
    [undefined, undefined],
  ]);
  assert.equal(frames.filter((frame) => frame.kind === 'error').length, 0);
  assert.equal(frames.filter((frame) => frame.kind === 'complete' && frame.exitCode === 0).length, 1);
});
