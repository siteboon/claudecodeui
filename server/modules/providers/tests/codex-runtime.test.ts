import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { Codex } from '@openai/codex-sdk';
import type { Thread, ThreadOptions } from '@openai/codex-sdk';

import { codexRuntime } from '@/modules/providers/list/codex/codex-runtime.provider.js';
import type { ProviderRuntimeContext } from '@/shared/index.js';

for (const resumed of [false, true]) {
  for (const permissionMode of [undefined, 'default', 'unknown', 'acceptEdits', 'bypassPermissions']) {
    test(`Codex ${resumed ? 'resumes' : 'starts'} with supported permissions (${permissionMode ?? 'omitted'})`, async (t) => {
      let capturedOptions: ThreadOptions | undefined;
      let capturedPrompt: unknown;
      const messages: unknown[] = [];
      const thread = {
        id: 'native-thread',
        async runStreamed(prompt: unknown) {
          capturedPrompt = prompt;
          return { events: (async function* () {
            yield { type: 'thread.started', thread_id: 'native-thread' };
          })() };
        },
      } as unknown as Thread;

      const start = t.mock.method(Codex.prototype, 'startThread', (options?: ThreadOptions) => {
        capturedOptions = options;
        return thread;
      });
      const resume = t.mock.method(Codex.prototype, 'resumeThread', (id: string, options?: ThreadOptions) => {
        assert.equal(id, 'native-thread');
        capturedOptions = options;
        return thread;
      });
      const context: ProviderRuntimeContext = {
        resolveProviderSessionId: () => resumed ? 'native-thread' : null,
        resolveResumeModel: async () => 'test-model',
        getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
        normalizeMessage: () => [],
        isProviderInstalled: async () => true,
      };

      await codexRuntime.run('hey there', {
        sessionId: resumed ? 'app-session' : undefined,
        permissionMode,
        cwd: process.cwd(),
      }, { isWebSocketWriter: true, send: (message) => messages.push(message) }, context);

      assert.equal(start.mock.callCount(), resumed ? 0 : 1);
      assert.equal(resume.mock.callCount(), resumed ? 1 : 0);
      assert.equal(capturedPrompt, 'hey there');
      assert.equal(capturedOptions?.sandboxMode, permissionMode === 'bypassPermissions' ? 'danger-full-access' : 'workspace-write');
      assert.equal(capturedOptions?.approvalPolicy, permissionMode === 'acceptEdits' || permissionMode === 'bypassPermissions' ? 'never' : 'on-request');
      assert.ok(messages.some((message: any) => message.kind === 'complete' && message.exitCode === 0));
      assert.ok(!messages.some((message: any) => message.kind === 'error'));
    });
  }
}

for (const command of ['', '  \n\t']) {
  test(`Codex supplies a prompt for an image-only turn (${JSON.stringify(command)})`, async (t) => {
    let capturedPrompt: unknown;
    const imagePath = path.join(process.cwd(), 'public', 'favicon.png');
    const thread = {
      id: 'native-thread',
      async runStreamed(prompt: unknown) {
        capturedPrompt = prompt;
        return { events: (async function* () {
          yield { type: 'thread.started', thread_id: 'native-thread' };
        })() };
      },
    } as unknown as Thread;

    t.mock.method(Codex.prototype, 'startThread', () => thread);
    const context: ProviderRuntimeContext = {
      resolveProviderSessionId: () => null,
      resolveResumeModel: async () => 'test-model',
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
      normalizeMessage: () => [],
      isProviderInstalled: async () => true,
    };

    await codexRuntime.run(command, {
      cwd: process.cwd(),
      images: [{ path: imagePath, mimeType: 'image/png' }],
    }, { isWebSocketWriter: true, send: () => {} }, context);

    assert.deepEqual(capturedPrompt, [
      { type: 'text', text: 'Please analyze the attached image(s).' },
      { type: 'local_image', path: imagePath },
    ]);
  });
}

test('Codex steers the active SDK turn, echoes only observed user items, and releases it on completion', async (t) => {
  let markReady!: () => void;
  let end!: () => void;
  const ready = new Promise<void>((resolve) => { markReady = resolve; });
  const finish = new Promise<void>((resolve) => { end = resolve; });
  const inputs: unknown[] = [];
  const messages: any[] = [];
  let callbacks: any;
  let closed = false;
  const thread = {
    id: 'native-steer',
    async runStreamed(_input: unknown, options: unknown) {
      callbacks = options;
      return { events: (async function* () {
        yield { type: 'thread.started', thread_id: 'native-steer' };
        callbacks.onTurnStarted({
          threadId: 'native-steer', turnId: 'turn-1',
          steer: async (input: unknown) => { inputs.push(input); },
        });
        callbacks.onNotification({
          method: 'item/completed',
          params: { threadId: 'native-steer', turnId: 'turn-1', item: { id: 'first', type: 'userMessage', content: [{ type: 'text', text: 'initial' }] } },
        });
        markReady();
        await finish;
        callbacks.onNotification({ method: 'turn/completed', params: { turn: { id: 'turn-1' } } });
        yield { type: 'turn.completed', usage: {} };
      })() };
    },
    close: async () => { closed = true; },
  } as unknown as Thread;
  t.mock.method(Codex.prototype, 'startThread', () => thread);
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => 'test-model',
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
  };
  const writer = { isWebSocketWriter: true, send: (msg: unknown) => messages.push(msg) };
  assert.equal(await codexRuntime.steer('steer-test', 'before', { messageId: 'before' }), false);
  const running = codexRuntime.run('initial', { sessionId: 'steer-test' }, writer, context);
  await ready;
  try {
    assert.equal(await codexRuntime.steer('another-session', 'wrong', { messageId: 'wrong' }), false);
    assert.equal(await codexRuntime.steer('steer-test', 'correction', { messageId: 'correction-id' }), true);
    assert.equal(await codexRuntime.steer('steer-test', 'correction', { messageId: 'correction-id' }), true);
    assert.deepEqual(inputs, ['correction']);
    assert.equal(messages.filter((msg) => msg.role === 'user').length, 0);
    const observed = { method: 'item/completed', params: { threadId: 'native-steer', turnId: 'turn-1', item: { id: 'observed', type: 'userMessage', content: [{ type: 'text', text: 'correction' }] } } };
    callbacks.onNotification({ ...observed, params: { ...observed.params, turnId: 'another-turn', item: { ...observed.params.item, id: 'other' } } });
    callbacks.onNotification(observed);
    callbacks.onNotification(observed);
    assert.deepEqual(messages.filter((msg) => msg.role === 'user').map((msg) => [msg.id, msg.content]), [['correction-id', 'correction']]);
  } finally {
    end();
    await running;
  }
  assert.equal(closed, true);
  assert.equal(await codexRuntime.steer('steer-test', 'after', { messageId: 'after' }), false);
});
