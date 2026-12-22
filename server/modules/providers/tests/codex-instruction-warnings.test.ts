import assert from 'node:assert/strict';
import test from 'node:test';

import { Thread } from '@openai/codex-sdk';
import type { ThreadEvent } from '@openai/codex-sdk';

import { codexRuntime } from '@/modules/providers/list/codex/codex-runtime.provider.js';
import { CodexSessionsProvider } from '@/modules/providers/list/codex/codex-sessions.provider.js';
import type { NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

const warning = 'Combined user instructions use 41525 bytes, above the 32768-byte `project_doc_max_bytes` setting. The total includes global and thread instructions. The limit applies only to project files.';

for (const outcome of ['new turn', 'resumed turn', 'failed turn', 'SDK failure'] as const) {
  test(`Codex delivers the instruction warning separately (${outcome})`, async (t) => {
    const sessions = new CodexSessionsProvider();
    const resumed = outcome === 'resumed turn';
    const failed = outcome === 'failed turn' || outcome === 'SDK failure';
    const failureMessage = 'Connection closed unexpectedly';
    const messages: NormalizedMessage[] = [];
    const context: ProviderRuntimeContext = {
      resolveProviderSessionId: () => resumed ? 'native-thread' : null,
      resolveResumeModel: async () => 'gpt-5.4',
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'gpt-5.4' }),
      normalizeMessage: sessions.normalizeMessage.bind(sessions),
      isProviderInstalled: async () => true,
    };

    t.mock.method(Thread.prototype, 'runStreamed', async () => ({
      events: (async function* (): AsyncGenerator<ThreadEvent> {
        yield { type: 'thread.started', thread_id: 'native-thread' };
        yield { type: 'item.completed', item: { id: 'item_0', type: 'error', message: warning } };
        if (outcome === 'SDK failure') {
          throw new Error(failureMessage);
        }
        if (outcome === 'failed turn') {
          yield { type: 'turn.failed', error: { message: failureMessage } };
          return;
        }
        yield { type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'The reply completed.' } };
        yield {
          type: 'turn.completed',
          usage: { input_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 },
        };
      })(),
    }));

    await codexRuntime.run('Reply briefly', {
      sessionId: resumed ? 'app-session' : undefined,
      cwd: process.cwd(),
    }, { isWebSocketWriter: true, send: (message) => messages.push(message as NormalizedMessage) }, context);

    const diagnostics = messages.filter(({ kind }) => kind === 'warning' || kind === 'error');
    assert.deepEqual(diagnostics.map(({ kind }) => kind), failed ? ['warning', 'error'] : ['warning']);
    assert.ok(diagnostics.every(({ sessionId }) => sessionId === 'native-thread'));
    assert.equal(diagnostics[0].content, warning);
    if (outcome === 'failed turn') {
      assert.equal(diagnostics[1].content, failureMessage);
    }
    if (outcome === 'SDK failure') {
      assert.ok(diagnostics[1].content?.trim());
    }
    assert.equal(messages.some(({ role, content }) => role === 'assistant' && content === 'The reply completed.'), !failed);
    assert.equal(messages.at(-1)?.kind, 'complete');
    assert.equal(messages.at(-1)?.exitCode, failed ? 1 : 0);
  });
}
