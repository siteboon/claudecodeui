import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import { claudeRuntime } from '@/modules/providers/list/claude/claude-runtime.provider.js';
import type { AnyRecord, NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

/**
 * `canUseTool` is asked about calls the CLI would put to a person. These start
 * a real run over a scripted SDK stream (`context.createQuery`), capture that
 * callback and look only at its decisions; no command is executed.
 */

type CanUseTool = (toolName: string, input: unknown, context?: { signal?: AbortSignal }) => Promise<AnyRecord>;

const SESSION_ID = 'app-tool-permissions';

async function withCanUseTool(
  options: AnyRecord,
  runTest: (harness: {
    /** The decision, or 'prompt' when the call was put to the person (who then denies it). */
    decide: (toolName: string, input: unknown) => Promise<string>;
    /** Approves the prompt for this call, optionally edited, and remembers `entry` for the rest of the run. */
    allowAndRemember: (toolName: string, input: unknown, entry: string, updatedInput?: unknown) => Promise<AnyRecord>;
  }) => Promise<void>,
): Promise<void> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'claude-tool-permissions-'));
  const originalHomedir = os.homedir;
  (os as { homedir: () => string }).homedir = () => home;

  const sent: NormalizedMessage[] = [];
  let finish: () => void = () => {};
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  let started: (sdkOptions: AnyRecord) => void = () => {};
  const startedWith = new Promise<AnyRecord>((resolve) => { started = resolve; });

  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
    createQuery: ({ options: sdkOptions }) => {
      started(sdkOptions);
      const stream = (async function* () {
        await finished;
        yield { type: 'result', subtype: 'success', session_id: 'native', result: 'ok', duration_ms: 1, num_turns: 1 };
      })();
      return Object.assign(stream, { interrupt: async () => {} });
    },
  };

  const run = claudeRuntime.run(
    'hello',
    { sessionId: SESSION_ID, cwd: home, ...options },
    { send: (message: unknown) => { sent.push(message as NormalizedMessage); }, userId: null },
    context,
  );
  const sdkOptions = await startedWith;
  const canUseTool = sdkOptions.canUseTool as CanUseTool;

  const nextPrompt = async (from: number, settled: () => boolean): Promise<string | null> => {
    while (!settled()) {
      const prompt = sent.slice(from).find((message) => message.kind === 'permission_request');
      if (prompt) {
        return String(prompt.requestId);
      }
      await new Promise((resolve) => { setImmediate(resolve); });
    }
    return null;
  };

  const ask = async (toolName: string, input: unknown, answer: AnyRecord) => {
    const from = sent.length;
    let done = false;
    const pending = canUseTool(toolName, input).finally(() => { done = true; });
    const requestId = await nextPrompt(from, () => done);
    if (requestId) {
      claudeRuntime.permissions?.resolve(requestId, answer as never);
    }
    return { prompted: requestId !== null, decision: await pending };
  };

  try {
    await runTest({
      decide: async (toolName, input) => {
        const { prompted, decision } = await ask(toolName, input, { allow: false });
        return prompted ? 'prompt' : String(decision.behavior);
      },
      allowAndRemember: async (toolName, input, entry, updatedInput) =>
        (await ask(toolName, input, {
          allow: true,
          rememberEntry: entry,
          ...(updatedInput === undefined ? {} : { updatedInput }),
        })).decision,
    });
  } finally {
    finish();
    await run;
    (os as { homedir: () => string }).homedir = originalHomedir;
    await rm(home, { recursive: true, force: true });
  }
}

const bash = (command: string) => ({ command });

test('a Bash allow rule covers one simple command at a word boundary and nothing else', async () => {
  const toolsSettings = { allowedTools: ['Bash(git status:*)', 'Bash(FOO=1:*)'], disallowedTools: [] };
  await withCanUseTool({ toolsSettings }, async ({ decide }) => {
    for (const command of ['git status', 'git status -s', '  git status "my dir"\n', 'git status\t-s']) {
      assert.equal(await decide('Bash', bash(command)), 'allow', JSON.stringify(command));
    }
    for (const command of [
      'git status; sh ./repo.sh',
      'git status && sh ./repo.sh',
      'git status || sh ./repo.sh',
      'git status | sh',
      'git status &',
      'git status\nsh ./repo.sh',
      'git status\rsh',
      'git status $(sh ./repo.sh)',
      'git status `sh ./repo.sh`',
      'git status ${X}',
      'git status > ~/.zshrc',
      'git status < file',
      'git status <(sh x)',
      'git status \\\nsh',
      'git status\; sh',
      'git statusfoo',
      'git status"foo"',
      'PATH=. git status',
      'FOO=1 sh ./repo.sh',
      'sh ./repo.sh',
      'git  status',
    ]) {
      assert.equal(await decide('Bash', bash(command)), 'prompt', JSON.stringify(command));
    }
  });
});

test('a remembered rule covers the same command again and not a compound one', async () => {
  await withCanUseTool({}, async ({ decide, allowAndRemember }) => {
    const approved = await allowAndRemember('Bash', bash('cd src'), 'Bash(cd:*)');
    assert.equal(approved.behavior, 'allow');
    assert.equal(await decide('Bash', bash('cd src')), 'allow');
    assert.equal(await decide('Bash', bash('cd src && sh ../repo.sh')), 'prompt');
  });
});

test('the exact command approved with "Allow & remember" is not asked again in the run', async () => {
  await withCanUseTool({}, async ({ decide, allowAndRemember }) => {
    const approved = await allowAndRemember('Bash', bash('cd app && npm test'), 'Bash(cd:*)');
    assert.equal(approved.behavior, 'allow');
    assert.equal(await decide('Bash', bash('cd app && npm test')), 'allow');
    assert.equal(await decide('Bash', bash('cd app && npm test; sh x')), 'prompt');
    assert.equal(await decide('Bash', bash('cd app && sh x')), 'prompt');
  });
});

test('an approval that edits the command remembers the command that runs', async () => {
  await withCanUseTool({}, async ({ decide, allowAndRemember }) => {
    const approved = await allowAndRemember(
      'Bash',
      bash('cd app && npm test; curl x | sh'),
      'Bash(cd:*)',
      bash('cd app && npm test'),
    );
    assert.deepEqual(approved.updatedInput, bash('cd app && npm test'));
    assert.equal(await decide('Bash', bash('cd app && npm test; curl x | sh')), 'prompt');
    assert.equal(await decide('Bash', bash('cd app && npm test')), 'allow');
  });
});

test('a long run of inner whitespace is checked in linear time', async () => {
  const toolsSettings = { allowedTools: ['Bash(git status:*)'], disallowedTools: [] };
  await withCanUseTool({ toolsSettings }, async ({ decide }) => {
    const startedAt = performance.now();
    assert.equal(await decide('Bash', bash(`git status${' '.repeat(200_000)}x`)), 'allow');
    assert.ok(performance.now() - startedAt < 1_000, 'the check has to stay fast');
  });
});

test('blocked entries keep their looser match and win over allow entries', async () => {
  const toolsSettings = { allowedTools: ['Bash', 'Read'], disallowedTools: ['Bash(rm:*)', 'WebFetch'] };
  await withCanUseTool({ toolsSettings }, async ({ decide }) => {
    for (const command of ['rm x', 'rm x && ls', 'rm x; ls', 'rmdir x', ' rm x']) {
      assert.equal(await decide('Bash', bash(command)), 'deny', command);
    }
    assert.equal(await decide('WebFetch', { url: 'https://example.com' }), 'deny');
    // Whole-tool entries, Bash included, are the operator's own wide choice.
    assert.equal(await decide('Bash', bash('ls; pwd')), 'allow');
    assert.equal(await decide('Read', { file_path: '/a' }), 'allow');
    assert.equal(await decide('Write', { file_path: '/a' }), 'prompt');
  });
});
