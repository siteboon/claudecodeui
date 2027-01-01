import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { CodexSessionSynchronizer } from '@/modules/providers/list/codex/codex-session-synchronizer.provider.js';
import { CodexSessionsProvider, parseCodexExecScript, readCodexMemoryCitations } from '@/modules/providers/list/codex/codex-sessions.provider.js';

const patchHomeDir = (nextHomeDir: string) => {
  const original = os.homedir;
  (os as any).homedir = () => nextHomeDir;
  return () => {
    (os as any).homedir = original;
  };
};

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'codex-provider-db-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

/**
 * Writes one Codex rollout transcript. `firstUserMessage` mirrors the
 * `event_msg`/`user_message` payload the runtime records for the prompt the
 * user typed; omitting it produces a transcript with no user turn.
 */
const writeCodexTranscript = async (
  homeDir: string,
  codexSessionId: string,
  workspacePath: string,
  firstUserMessage?: string,
): Promise<string> => {
  const sessionsDir = path.join(homeDir, '.codex', 'sessions', '2026', '07', '07');
  await mkdir(sessionsDir, { recursive: true });

  const lines: string[] = [
    JSON.stringify({ type: 'session_meta', payload: { id: codexSessionId, cwd: workspacePath } }),
  ];
  if (firstUserMessage !== undefined) {
    lines.push(JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: firstUserMessage } }));
  }

  const filePath = path.join(sessionsDir, `rollout-${codexSessionId}.jsonl`);
  await writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');
  return filePath;
};

test('Codex synchronizer preserves the title assigned when CloudCLI creates a session', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-session-sync-app-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    await writeCodexTranscript(tempRoot, 'codex-app-1', workspacePath, 'Provider transcript title must not win');
    await withIsolatedDatabase(async () => {
      // The app allocates its own id and later maps the provider id onto it,
      // exactly as a message sent from cloudcli does.
      sessionsDb.createAppSession('app-1', 'codex', workspacePath, 'Fix the login redirect');
      sessionsDb.assignProviderSessionId('app-1', 'codex-app-1');

      const synchronizer = new CodexSessionSynchronizer();
      await synchronizer.synchronize();

      assert.equal(sessionsDb.getSessionById('app-1')?.custom_name, 'Fix the login redirect');
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Codex synchronizer skips sub-agent rollout files', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-session-sync-subagent-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    // Codex >=0.144 spawn_agent threads write their own rollout files into the
    // same sessions tree, marked via thread_source/source in session_meta.
    const sessionsDir = path.join(tempRoot, '.codex', 'sessions', '2026', '07', '07');
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(
      path.join(sessionsDir, 'rollout-codex-subagent-1.jsonl'),
      `${JSON.stringify({
        type: 'session_meta',
        payload: {
          id: 'codex-subagent-1',
          cwd: workspacePath,
          thread_source: 'subagent',
          parent_thread_id: 'codex-parent-1',
          source: { subagent: { thread_spawn: { parent_thread_id: 'codex-parent-1', depth: 1 } } },
        },
      })}\n`,
      'utf8'
    );
    await writeCodexTranscript(tempRoot, 'codex-parent-1', workspacePath);

    await withIsolatedDatabase(async () => {
      const synchronizer = new CodexSessionSynchronizer();
      const processed = await synchronizer.synchronize();

      assert.equal(processed, 1);
      assert.ok(sessionsDb.getSessionById('codex-parent-1'));
      assert.equal(sessionsDb.getSessionById('codex-subagent-1'), null);
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Codex synchronizer leaves indexed sessions untitled when no name is available', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-session-sync-indexed-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    // A CLI-created session has no app row; its first user message must NOT be
    // used as the title, preserving the existing indexing behavior.
    await writeCodexTranscript(tempRoot, 'codex-indexed-1', workspacePath, 'This prompt should be ignored');
    await withIsolatedDatabase(async () => {
      const synchronizer = new CodexSessionSynchronizer();
      await synchronizer.synchronize();

      assert.equal(sessionsDb.getSessionById('codex-indexed-1')?.custom_name, 'Untitled Codex Session');
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Codex history translates wrapped exec scripts into the tools they ran', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-exec-history-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    const providerSessionId = 'codex-exec-1';
    const transcriptPath = await writeCodexTranscript(tempRoot, providerSessionId, workspacePath);
    // Code-mode operations with readable cards keep their output. An opaque
    // wrapper and its output should disappear from the transcript together.
    const wrappedCalls = [
      {
        callId: 'shell-command-1',
        input: 'const cmds = ["echo one", "echo two"]; await Promise.all(cmds.map(command => tools.shell_command({ command })));',
        expectedToolName: 'Bash',
        expectedToolInput: JSON.stringify({ command: 'echo one\necho two' }),
      },
      {
        callId: 'json-shell-command-1',
        input: 'const r = await tools.shell_command({"command":"Get-Content -Raw README.md","workdir":"C:\\\\workspace","timeout_ms":10000}); text(r)',
        expectedToolName: 'Bash',
        expectedToolInput: JSON.stringify({ command: 'Get-Content -Raw README.md' }),
      },
      {
        callId: 'exec-command-1',
        input: 'await tools.exec_command({"cmd":"npm test","workdir":"/repo","yield_time_ms":10000});',
        expectedToolName: 'Bash',
        expectedToolInput: JSON.stringify({ command: 'npm test' }),
      },
      {
        callId: 'web-run-1',
        input: 'await tools.web__run({ search_query: [{ q: "Codex" }, { q: "rollout format" }] });',
        expectedToolName: 'WebSearch',
        expectedToolInput: JSON.stringify({ query: 'Codex | rollout format' }),
      },
    ];
    const transcriptLines = [
      JSON.stringify({ type: 'session_meta', payload: { id: providerSessionId, cwd: workspacePath } }),
    ];
    for (const call of wrappedCalls) {
      transcriptLines.push(
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'custom_tool_call', name: 'exec', call_id: call.callId, input: call.input },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'custom_tool_call_output', call_id: call.callId, output: `result:${call.callId}` },
        }),
      );
    }
    transcriptLines.push(
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'custom_tool_call', name: 'exec', call_id: 'opaque-exec', input: 'await tools.unknown_wrapper({ value: true });' },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'custom_tool_call_output', call_id: 'opaque-exec', output: 'opaque output' },
      }),
    );
    await writeFile(transcriptPath, `${transcriptLines.join('\n')}\n`, 'utf8');

    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-exec-1', 'codex', workspacePath);
      sessionsDb.assignProviderSessionId('app-exec-1', providerSessionId);
      await new CodexSessionSynchronizer().synchronize();

      const history = await new CodexSessionsProvider().fetchHistory('app-exec-1');
      const toolUses = history.messages.filter((message) => message.kind === 'tool_use');
      const toolUsesById = new Map(toolUses.map((message) => [message.toolId, message]));

      assert.equal(toolUses.length, wrappedCalls.length);
      assert.ok(!history.messages.some((message) => 'toolId' in message && message.toolId === 'opaque-exec'));
      for (const call of wrappedCalls) {
        const toolUse = toolUsesById.get(call.callId);
        assert.ok(toolUse, `missing row for ${call.callId}`);
        assert.equal(toolUse.toolName, call.expectedToolName);
        assert.equal(toolUse.toolInput, call.expectedToolInput);
        assert.equal(toolUse.toolResult?.content, `result:${call.callId}`);
      }
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('live Codex hides the raw tool wrapper and keeps its Bash and Edit cards', () => {
  const provider = new CodexSessionsProvider();
  assert.deepEqual(provider.normalizeMessage({
    type: 'item',
    itemId: 'item_43',
    itemType: 'tool_call',
    item: { type: 'tool_call', name: 'exec', arguments: 'await tools.exec_command({ cmd: "pwd" });' },
  }, 'session'), []);

  const bash = provider.normalizeMessage({
    type: 'item',
    itemId: 'item_44',
    itemType: 'command_execution',
    command: 'pwd',
    status: 'completed',
    output: '/workspace',
  }, 'session');
  assert.equal(bash[0]?.kind, 'tool_use');
  if (bash[0]?.kind === 'tool_use') assert.equal(bash[0].toolName, 'Bash');
  assert.equal(bash[1]?.kind, 'tool_result');

  const edit = provider.normalizeMessage({
    type: 'item',
    itemId: 'item_45',
    itemType: 'file_change',
    changes: [{ path: '/workspace/example.txt', kind: 'update' }],
  }, 'session');
  assert.equal(edit[0]?.kind, 'tool_use');
  if (edit[0]?.kind === 'tool_use') assert.equal(edit[0].toolName, 'Edit');
});

test('Codex history strips the sandbox envelopes from shell output', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-exec-output-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    const providerSessionId = 'codex-output-1';
    const transcriptPath = await writeCodexTranscript(tempRoot, providerSessionId, workspacePath);
    await writeFile(transcriptPath, `${[
      JSON.stringify({ type: 'session_meta', payload: { id: providerSessionId, cwd: workspacePath } }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          name: 'exec',
          call_id: 'failing-1',
          input: 'await tools.shell_command({ command: "npm test" });',
        },
      }),
      // Codex nests two report headers: one for the sandbox script and one for
      // the command it ran. Neither belongs in a chat transcript.
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'failing-1',
          output: [
            { type: 'input_text', text: 'Script failed\nWall time 1.2 seconds\nOutput:\n' },
            { type: 'input_text', text: 'Script error:\nExit code: 1\nWall time: 1.1 seconds\nOutput:\n1 test failed\n' },
          ],
        },
      }),
    ].join('\n')}\n`, 'utf8');

    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-output-1', 'codex', workspacePath);
      sessionsDb.assignProviderSessionId('app-output-1', providerSessionId);
      await new CodexSessionSynchronizer().synchronize();

      const history = await new CodexSessionsProvider().fetchHistory('app-output-1');
      const bash = history.messages.find((message) => message.kind === 'tool_use');

      assert.equal(bash?.toolName, 'Bash');
      assert.equal(bash?.toolResult?.content, '1 test failed\n');
      assert.equal(bash?.toolResult?.isError, true, 'a non-zero exit code must mark the row failed');
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Codex history renders one file row per patched file, from the applied diff', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-patch-history-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    const providerSessionId = 'codex-patch-1';
    const transcriptPath = await writeCodexTranscript(tempRoot, providerSessionId, workspacePath);
    const patch = [
      '*** Begin Patch',
      '*** Update File: /repo/a.ts',
      '@@',
      '-const a = 1;',
      '+const a = 2;',
      '*** Update File: /repo/b.ts',
      '@@',
      '-const b = 1;',
      '+const b = 2;',
      '*** End Patch',
    ].join('\n');

    await writeFile(transcriptPath, `${[
      JSON.stringify({ type: 'session_meta', payload: { id: providerSessionId, cwd: workspacePath } }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'patch-1', input: patch },
      }),
      // The out-of-band report carries the real diffs, keyed by path in an
      // order that does not follow the patch body.
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'patch_apply_end',
          call_id: 'patch-1',
          success: true,
          changes: {
            '/repo/b.ts': { type: 'update', unified_diff: '@@\n-const b = 1;\n+const b = 22;\n' },
            '/repo/a.ts': { type: 'update', unified_diff: '@@\n-const a = 1;\n+const a = 22;\n' },
          },
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'custom_tool_call_output', call_id: 'patch-1', output: '{}' },
      }),
    ].join('\n')}\n`, 'utf8');

    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-patch-1', 'codex', workspacePath);
      sessionsDb.assignProviderSessionId('app-patch-1', providerSessionId);
      await new CodexSessionSynchronizer().synchronize();

      const history = await new CodexSessionsProvider().fetchHistory('app-patch-1');
      const edits = history.messages.filter((message) => message.kind === 'tool_use');

      assert.equal(edits.length, 2, 'the patch must not be rendered twice');
      const byPath = new Map(edits.map((edit) => {
        const input = JSON.parse(String(edit.toolInput)) as { file_path: string; new_string: string };
        return [input.file_path, { edit, input }];
      }));

      assert.equal(byPath.get('/repo/a.ts')?.edit.toolName, 'Edit');
      // The applied diff wins over the one reconstructed from the call input,
      // and it must land on the row for its own file.
      assert.equal(byPath.get('/repo/a.ts')?.input.new_string, 'const a = 22;');
      assert.equal(byPath.get('/repo/b.ts')?.input.new_string, 'const b = 22;');
      for (const edit of edits) {
        assert.equal(edit.toolResult?.isError, false, 'a successful patch must resolve its row');
      }
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Codex history still loads when a spawned agent\'s transcript cannot be read', { concurrency: false, skip: process.getuid?.() === 0 ? 'root reads any file' : false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-subagent-unreadable-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    const providerSessionId = 'codex-parent-unreadable';
    const agentThreadId = 'codex-agent-thread-unreadable';
    const transcriptPath = await writeCodexTranscript(tempRoot, providerSessionId, workspacePath);

    await writeFile(transcriptPath, `${[
      JSON.stringify({ type: 'session_meta', payload: { id: providerSessionId, cwd: workspacePath } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'ask an agent to look' } }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'function_call', name: 'spawn_agent', call_id: 'spawn-1', arguments: JSON.stringify({ task_name: 'test_agent_1' }) },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'sub_agent_activity', kind: 'started', event_id: 'spawn-1', agent_thread_id: agentThreadId, agent_path: '/root/test_agent_1' },
      }),
    ].join('\n')}\n`, 'utf8');

    // Found by its name, then not readable: the error only comes while reading.
    const agentRolloutPath = path.join(path.dirname(transcriptPath), `rollout-2026-07-07T00-00-00-${agentThreadId}.jsonl`);
    await writeFile(agentRolloutPath, `${JSON.stringify({ type: 'session_meta', payload: { id: agentThreadId, cwd: workspacePath, thread_source: 'subagent' } })}\n`, 'utf8');
    await chmod(agentRolloutPath, 0o000);

    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-parent-unreadable', 'codex', workspacePath);
      sessionsDb.assignProviderSessionId('app-parent-unreadable', providerSessionId);
      await new CodexSessionSynchronizer().synchronize();

      const history = await new CodexSessionsProvider().fetchHistory('app-parent-unreadable');

      assert.ok(
        history.messages.some((message) => message.kind === 'text' && message.content === 'ask an agent to look'),
        'the parent conversation must still be there',
      );
      assert.ok(history.messages.some((message) => message.kind === 'tool_use' && message.toolName === 'Task'));
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Codex history attaches a spawned agent\'s own transcript to the Task row', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-subagent-history-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    const providerSessionId = 'codex-parent-2';
    const agentThreadId = 'codex-agent-thread-2';
    const transcriptPath = await writeCodexTranscript(tempRoot, providerSessionId, workspacePath);

    await writeFile(transcriptPath, `${[
      JSON.stringify({ type: 'session_meta', payload: { id: providerSessionId, cwd: workspacePath } }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'spawn_agent',
          call_id: 'spawn-1',
          arguments: JSON.stringify({ task_name: 'test_agent_1' }),
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'sub_agent_activity',
          kind: 'started',
          event_id: 'spawn-1',
          agent_thread_id: agentThreadId,
          agent_path: '/root/test_agent_1',
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'agent_message',
          author: '/root/test_agent_1',
          content: [{ type: 'input_text', text: 'Message Type: FINAL_ANSWER\nSender: /root/test_agent_1\nPayload:\nAll done.' }],
        },
      }),
    ].join('\n')}\n`, 'utf8');

    // Codex writes a spawned agent's rollout next to its parent's, named after
    // the agent thread id.
    await writeFile(
      path.join(path.dirname(transcriptPath), `rollout-2026-07-07T00-00-00-${agentThreadId}.jsonl`),
      `${[
        JSON.stringify({
          type: 'session_meta',
          payload: { id: agentThreadId, cwd: workspacePath, thread_source: 'subagent', agent_nickname: 'Hegel' },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            name: 'exec',
            call_id: 'agent-call-1',
            input: 'await tools.shell_command({ command: "ls" });',
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'custom_tool_call_output', call_id: 'agent-call-1', output: 'Exit code: 0\nOutput:\nREADME.md\n' },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            name: 'exec',
            call_id: 'agent-call-2',
            input: 'await tools.update_plan({plan:[{step:"Inspect workspace",status:"pending"}]});',
          },
        }),
        // One wrapper that runs a command and then sets the plan.
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            name: 'exec',
            call_id: 'agent-call-3',
            input: 'await tools.shell_command({ command: "pwd" });\nawait tools.update_plan({plan:[{step:"Report",status:"in_progress"}]});',
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'custom_tool_call_output', call_id: 'agent-call-3', output: 'Exit code: 0\nOutput:\n/repo\n' },
        }),
      ].join('\n')}\n`,
      'utf8',
    );

    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-parent-2', 'codex', workspacePath);
      sessionsDb.assignProviderSessionId('app-parent-2', providerSessionId);
      await new CodexSessionSynchronizer().synchronize();

      const history = await new CodexSessionsProvider().fetchHistory('app-parent-2');
      const task = history.messages.find((message) => message.kind === 'tool_use' && message.toolName === 'Task');

      assert.ok(task, 'a spawned agent must produce a Task row');
      assert.equal(task.subagent?.id, agentThreadId);
      assert.equal(task.subagent?.name, 'Hegel');
      assert.equal(task.subagent?.status, 'completed');
      assert.equal(task.toolResult?.content, 'All done.');

      // The agent's own shell call is translated exactly like the parent's,
      // and so is a plan it sets from a wrapped script.
      assert.equal(task.subagentTools?.length, 4);
      assert.equal(task.subagentTools?.[0].kind, 'tool');
      assert.equal(task.subagentTools?.[0].toolName, 'Bash');
      assert.equal(task.subagentTools?.[0].toolResult?.content, 'README.md\n');
      assert.equal(task.subagentTools?.[1].toolName, 'TodoWrite');
      assert.deepEqual(task.subagentTools?.[1].toolInput, { todos: [{ content: 'Inspect workspace', status: 'pending' }] });

      // In a wrapper that runs a command and sets the plan, the command keeps
      // the wrapper's output and the plan card is complete on its own.
      assert.equal(task.subagentTools?.[2].toolName, 'Bash');
      assert.equal(task.subagentTools?.[2].toolResult?.content, '/repo\n');
      assert.equal(task.subagentTools?.[3].toolName, 'TodoWrite');
      assert.deepEqual(task.subagentTools?.[3].toolResult, { content: '', isError: false });
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Codex memory citations are lifted out of the reply they trail', () => {
  const reply = [
    'Here is the answer.',
    '',
    '<oai-mem-citation>',
    '<citation_entries>',
    'MEMORY.md:137-142|note=[used verified container provisioning details]',
    'notes/deploy.md:4-9',
    '</citation_entries>',
    '<rollout_ids>',
    '019eda6d-c2f7-70c1-8b42-bf03c44a1f35',
    '</rollout_ids>',
    '</oai-mem-citation>',
  ].join('\n');

  const { text, memoryCitations } = readCodexMemoryCitations(reply);

  assert.equal(text, 'Here is the answer.');
  assert.deepEqual(memoryCitations, [
    { source: 'MEMORY.md:137-142', note: 'used verified container provisioning details' },
    { source: 'notes/deploy.md:4-9' },
  ]);
});

test('a plan followed by a memory citation is still recognized as a plan', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-plan-citation-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    const providerSessionId = 'codex-plan-citation-1';
    const sessionsDir = path.join(tempRoot, '.codex', 'sessions', '2026', '07', '07');
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(path.join(sessionsDir, `rollout-${providerSessionId}.jsonl`), `${[
      JSON.stringify({ type: 'session_meta', payload: { id: providerSessionId, cwd: workspacePath } }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          id: 'plan-1',
          content: [{
            type: 'output_text',
            text: '<proposed_plan>\n# Ship it\n</proposed_plan>\n\n<oai-mem-citation>\n<citation_entries>\nMEMORY.md:1-2|note=[prior deploy steps]\n</citation_entries>\n</oai-mem-citation>',
          }],
        },
      }),
    ].join('\n')}\n`, 'utf8');

    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-plan-citation-1', 'codex', workspacePath);
      sessionsDb.assignProviderSessionId('app-plan-citation-1', providerSessionId);
      await new CodexSessionSynchronizer().synchronize();

      const history = await new CodexSessionsProvider().fetchHistory('app-plan-citation-1');
      const plan = history.messages.find((message) => message.toolName === 'ExitPlanMode');

      assert.ok(plan, 'the trailing citation block must not hide the plan envelope');
      assert.equal(JSON.parse(String(plan.toolInput)).plan, '# Ship it');
      assert.deepEqual(plan.memoryCitations, [{ source: 'MEMORY.md:1-2', note: 'prior deploy steps' }]);
      assert.ok(
        !history.messages.some((message) => JSON.stringify(message).includes('oai-mem-citation')),
        'no transcript row may still carry the raw citation markup',
      );
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('an exec script that updates the plan yields the steps it set', () => {
  const operations = parseCodexExecScript([
    'const p = await tools.update_plan({plan:[',
    '  {step:"Confirm the current workspace",status:"completed"},',
    '  {step:"Check the Git working-tree status",status:"in_progress"},',
    '  {step:"Identify the project",status:"pending"}',
    ']});',
    'text(p);',
  ].join('\n'));

  assert.deepEqual(operations, [{
    kind: 'plan',
    todos: [
      { content: 'Confirm the current workspace', status: 'completed' },
      { content: 'Check the Git working-tree status', status: 'in_progress' },
      { content: 'Identify the project', status: 'pending' },
    ],
  }]);
});


test('Codex history restores user prompts from typed item_completed rows', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-typed-user-history-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    const providerSessionId = 'codex-typed-1';
    const prompt = 'Typed prompt that must survive a refresh';
    const transcriptPath = path.join(tempRoot, '.codex', 'sessions', '2026', '07', '07', 'rollout-' + providerSessionId + '.jsonl');
    await mkdir(path.dirname(transcriptPath), { recursive: true });
    const lineEnd = String.fromCharCode(10);
    const typedLine = JSON.stringify({
      timestamp: '2026-09-07T17:59:17.000Z',
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        turn_id: 'typed-turn-1',
        item: {
          type: 'UserMessage',
          id: 'item-user-1',
          content: [
            { type: 'text', text: prompt, text_elements: [] },
            { type: 'local_image', path: '/tmp/prompt-picture.png', detail: null },
          ],
        },
      },
    });
    const wireUserEcho = JSON.stringify({
      timestamp: '2026-09-07T17:59:19.000Z',
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] },
    });
    await writeFile(
      transcriptPath,
      [JSON.stringify({ type: 'session_meta', payload: { id: providerSessionId, cwd: workspacePath } }), typedLine, wireUserEcho].join(lineEnd) + lineEnd,
      'utf8',
    );

    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-typed-1', 'codex', workspacePath);
      sessionsDb.assignProviderSessionId('app-typed-1', providerSessionId);
      await new CodexSessionSynchronizer().synchronize();

      const history = await new CodexSessionsProvider().fetchHistory('app-typed-1');
      const users = history.messages.filter((message) => message.role === 'user');
      const images = users[0]?.images as Array<{ path?: string; data?: string }> | undefined;

      assert.equal(users.length, 1, 'the wire user echo must not duplicate the typed prompt');
      assert.equal(users[0]?.content, prompt);
      assert.equal(images?.[0]?.path, '/tmp/prompt-picture.png');
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Codex history shows why a turn failed without a reply', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-failed-turn-history-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    const providerSessionId = 'codex-failed-1';
    const transcriptPath = path.join(tempRoot, '.codex', 'sessions', '2026', '07', '07', 'rollout-' + providerSessionId + '.jsonl');
    await mkdir(path.dirname(transcriptPath), { recursive: true });
    const lineEnd = String.fromCharCode(10);
    const prompt = (turnId: string, second: number, text: string) => JSON.stringify({
      timestamp: `2026-12-28T21:31:0${second}.000Z`,
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        turn_id: turnId,
        item: { type: 'UserMessage', id: `item-${turnId}`, content: [{ type: 'text', text, text_elements: [] }] },
      },
    });
    const notOffered = "The 'gpt-5.6-sol' model is not supported when using Codex with a ChatGPT account.";
    const lines = [
      JSON.stringify({ type: 'session_meta', payload: { id: providerSessionId, cwd: workspacePath } }),
      // Codex 0.180: the reason sits on the row that closes the turn.
      prompt('turn-1', 1, 'Hey'),
      JSON.stringify({
        timestamp: '2026-12-28T21:31:02.000Z',
        type: 'event_msg',
        payload: {
          type: 'task_complete',
          turn_id: 'turn-1',
          last_agent_message: null,
          error: { message: notOffered, codex_error_info: 'model_not_found' },
        },
      }),
      // Older CLIs: an `error` event holding the API's JSON body, then a
      // closing row with no reason of its own.
      prompt('turn-2', 3, 'Hu'),
      JSON.stringify({
        timestamp: '2026-12-28T21:31:04.000Z',
        type: 'event_msg',
        payload: {
          type: 'error',
          message: JSON.stringify({ type: 'error', status: 400, error: { type: 'invalid_request_error', message: 'Older reason' } }),
          codex_error_info: 'other',
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-28T21:31:05.000Z',
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 'turn-2', last_agent_message: null },
      }),
      // A CLI that writes both must still give one row for the one failure.
      prompt('turn-3', 6, 'Again'),
      JSON.stringify({
        timestamp: '2026-12-28T21:31:07.000Z',
        type: 'event_msg',
        payload: { type: 'error', message: 'Usage limit reached' },
      }),
      JSON.stringify({
        timestamp: '2026-12-28T21:31:08.000Z',
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 'turn-3', last_agent_message: null, error: { message: 'Usage limit reached' } },
      }),
      // A turn that worked closes without a reason and adds no row.
      prompt('turn-4', 9, 'Thanks'),
      JSON.stringify({
        timestamp: '2026-12-28T21:31:09.500Z',
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 'turn-4', last_agent_message: 'Done' },
      }),
    ];
    await writeFile(transcriptPath, lines.join(lineEnd) + lineEnd, 'utf8');

    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-failed-1', 'codex', workspacePath);
      sessionsDb.assignProviderSessionId('app-failed-1', providerSessionId);
      await new CodexSessionSynchronizer().synchronize();

      const history = await new CodexSessionsProvider().fetchHistory('app-failed-1');
      const rows = history.messages.map((message) => [message.kind, message.content]);

      assert.deepEqual(rows, [
        ['text', 'Hey'],
        ['error', notOffered],
        ['text', 'Hu'],
        ['error', 'Older reason'],
        ['text', 'Again'],
        ['error', 'Usage limit reached'],
        ['text', 'Thanks'],
      ]);
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Codex history keeps a prompt that holds a Unicode line separator', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-line-separator-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    const providerSessionId = 'codex-separator-1';
    // U+2028 arrives in pasted text and is written raw into the rollout file.
    const prompt = 'first paragraph\u2028second paragraph';
    const transcriptPath = path.join(tempRoot, '.codex', 'sessions', '2026', '07', '07', 'rollout-' + providerSessionId + '.jsonl');
    await mkdir(path.dirname(transcriptPath), { recursive: true });
    const lineEnd = String.fromCharCode(10);
    const promptLine = JSON.stringify({
      timestamp: '2026-09-07T17:59:17.000Z',
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        turn_id: 'separator-turn-1',
        item: { type: 'UserMessage', id: 'item-user-1', content: [{ type: 'text', text: prompt, text_elements: [] }] },
      },
    });
    await writeFile(
      transcriptPath,
      [JSON.stringify({ type: 'session_meta', payload: { id: providerSessionId, cwd: workspacePath } }), promptLine].join(lineEnd) + lineEnd,
      'utf8',
    );

    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-separator-1', 'codex', workspacePath);
      sessionsDb.assignProviderSessionId('app-separator-1', providerSessionId);
      await new CodexSessionSynchronizer().synchronize();

      const history = await new CodexSessionsProvider().fetchHistory('app-separator-1');
      const users = history.messages.filter((message) => message.role === 'user');

      assert.equal(users.length, 1, 'the prompt must not be lost with its row');
      assert.equal(users[0]?.content, prompt);
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});
