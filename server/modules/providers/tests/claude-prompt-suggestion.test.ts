import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import { mapCliOptionsToSDK, queryClaudeSDK } from '@/modules/providers/list/claude/claude-runtime.provider.js';
import { promptSuggestionsService } from '@/modules/providers/services/prompt-suggestions.service.js';
import type { NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

/**
 * A run that asks for a prompt suggestion (the chat composer does) keeps the
 * CLI's stdin open after `result` until the suggestion arrives or a grace
 * period ends, forwards it as a `prompt_suggestion` event and keeps it for
 * readers who open the session later. Driven with a scripted SDK stream (see
 * claude-runtime-hold.test.ts for the seam).
 */

const SESSION_ID = 'app-suggestion-session';
const NATIVE_ID = 'native-suggestion-session';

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
  options: Record<string, unknown>,
  runTest: (context: { script: Scripted; sent: NormalizedMessage[] }) => Promise<void>,
  graceMs = 5_000,
  command = 'hello',
): Promise<void> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-prompt-suggestion-'));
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
    promptSuggestionGraceMs: graceMs,
  };

  try {
    const done = queryClaudeSDK(command, { sessionId: SESSION_ID, cwd, ...options }, writer as never, context);
    await runTest({ script, sent });
    script.end();
    await done;
  } finally {
    promptSuggestionsService.clear(SESSION_ID);
    await rm(cwd, { recursive: true, force: true });
  }
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 25); });

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) {
    await settle();
  }
  assert.ok(condition(), 'condition never became true');
}

const init = () => ({ type: 'system', subtype: 'init', session_id: NATIVE_ID });
const reply = (text: string) => ({
  type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null, uuid: `a-${text}`,
  message: { role: 'assistant', content: [{ type: 'text', text }] },
});
const result = () => ({ type: 'result', subtype: 'success', session_id: NATIVE_ID, result: 'ok', duration_ms: 1, num_turns: 1 });
const suggestion = (text: string) => ({ type: 'prompt_suggestion', suggestion: text, uuid: 'ps-1', session_id: NATIVE_ID });

test('the SDK is asked for prompt suggestions only when the caller wants them', () => {
  assert.equal(mapCliOptionsToSDK({ promptSuggestions: true }).promptSuggestions, true);
  assert.equal(mapCliOptionsToSDK({}).promptSuggestions, undefined);
});

test('the process waits for the suggestion, forwards it, keeps it and is then let go', async () => {
  await withRun({ promptSuggestions: true }, async ({ script, sent }) => {
    script.emit(init());
    script.emit(reply('Done.'));
    script.emit(result());
    await waitFor(() => sent.some((message) => message.kind === 'complete'));
    await settle();
    assert.equal(script.released(), false, 'stdin stays open for the suggestion');
    assert.equal(promptSuggestionsService.isPending(SESSION_ID), true, 'a reader opening now is told to ask again');

    script.emit(suggestion('  Now add tests  '));
    await waitFor(() => script.released());
    assert.equal(promptSuggestionsService.isPending(SESSION_ID), false);

    const forwarded = sent.filter((message) => message.kind === 'prompt_suggestion');
    assert.equal(forwarded.length, 1);
    assert.equal(forwarded[0].content, 'Now add tests');
    assert.equal(promptSuggestionsService.get(SESSION_ID), 'Now add tests');
  });
});

test('without a suggestion the process is let go after the grace period', async () => {
  await withRun({ promptSuggestions: true }, async ({ script, sent }) => {
    script.emit(init());
    script.emit(result());
    await waitFor(() => sent.some((message) => message.kind === 'complete'));
    await settle();
    assert.equal(script.released(), false);
    await waitFor(() => script.released());
    assert.equal(sent.filter((message) => message.kind === 'prompt_suggestion').length, 0);
    assert.equal(promptSuggestionsService.isPending(SESSION_ID), false, 'the wait is over');
  }, 150);
});

test('a run that did not ask is let go at its result, as before', async () => {
  await withRun({}, async ({ script, sent }) => {
    script.emit(init());
    script.emit(result());
    await waitFor(() => sent.some((message) => message.kind === 'complete'));
    await settle();
    assert.equal(script.released(), true);
  });
});

test('a new turn clears the session\'s last suggestion', async () => {
  promptSuggestionsService.set(SESSION_ID, 'stale');
  await withRun({ promptSuggestions: true }, async ({ script }) => {
    assert.equal(promptSuggestionsService.get(SESSION_ID), null);
    script.emit(init());
    script.emit(result());
    script.emit(suggestion('fresh'));
    await waitFor(() => script.released());
    assert.equal(promptSuggestionsService.get(SESSION_ID), 'fresh');
  });
});

test('a blank suggestion is neither forwarded nor kept', async () => {
  await withRun({ promptSuggestions: true }, async ({ script, sent }) => {
    script.emit(init());
    script.emit(result());
    script.emit(suggestion('   '));
    await waitFor(() => script.released());
    assert.equal(sent.filter((message) => message.kind === 'prompt_suggestion').length, 0);
    assert.equal(promptSuggestionsService.get(SESSION_ID), null);
  });
});

test('a blank suggestion ends the wait for one', async () => {
  await withRun({ promptSuggestions: true }, async ({ script, sent }) => {
    script.emit(init());
    script.emit(result());
    await waitFor(() => sent.some((message) => message.kind === 'complete'));
    await settle();
    assert.equal(promptSuggestionsService.isPending(SESSION_ID), true);
    script.emit(suggestion('   '));
    await waitFor(() => script.released());
    assert.equal(promptSuggestionsService.isPending(SESSION_ID), false);
  });
});

test('an earlier run\'s grace timer does not end a later turn\'s wait', async () => {
  // Turn A finishes and waits; the run then ends (the stream closes) before
  // its grace period is over.
  await withRun({ promptSuggestions: true }, async ({ script, sent }) => {
    script.emit(init());
    script.emit(result());
    await waitFor(() => sent.some((message) => message.kind === 'complete'));
    await settle();
  }, 150);
  // Turn B of the same session is waiting for its own suggestion when A's
  // timer would have fired.
  promptSuggestionsService.markPending(SESSION_ID);
  try {
    await new Promise((resolve) => { setTimeout(resolve, 300); });
    assert.equal(promptSuggestionsService.isPending(SESSION_ID), true);
  } finally {
    promptSuggestionsService.clear(SESSION_ID);
  }
});

test('a late suggestion cannot replace the suggestion of a newer run', async () => {
  await withRun({ promptSuggestions: true }, async ({ script: first, sent }) => {
    first.emit(init());
    first.emit(result());
    await waitFor(() => sent.some((message) => message.kind === 'complete'));

    await withRun({ promptSuggestions: true }, async ({ script: second, sent: next }) => {
      second.emit(init());
      second.emit(result());
      second.emit(suggestion('new B'));
      await waitFor(() => next.some((message) => message.kind === 'prompt_suggestion'));

      first.emit(suggestion('late A'));
      first.end();
      await settle();
      assert.equal(promptSuggestionsService.get(SESSION_ID), 'new B');
      assert.equal(sent.some((message) => message.kind === 'prompt_suggestion'), false);
    });
  });
});

test('a /compact turn (idle compaction) keeps the session\'s suggestion', async () => {
  const turn = promptSuggestionsService.startTurn(SESSION_ID);
  promptSuggestionsService.set(SESSION_ID, 'Run the tests', turn);
  await withRun({}, async ({ script }) => {
    assert.equal(promptSuggestionsService.get(SESSION_ID), 'Run the tests', 'the compaction does not drop it');
    script.emit(init());
    script.emit(result());
    await waitFor(() => script.released());
    assert.equal(promptSuggestionsService.get(SESSION_ID), 'Run the tests');
  }, 5_000, '/compact');
});
