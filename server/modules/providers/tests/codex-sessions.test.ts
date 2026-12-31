import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fsp, { appendFile, chmod, copyFile, mkdir, mkdtemp, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import Database from 'better-sqlite3';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { CodexSessionSynchronizer } from '@/modules/providers/list/codex/codex-session-synchronizer.provider.js';
import { CodexSessionsProvider, parseCodexExecScript, readCodexMemoryCitations } from '@/modules/providers/list/codex/codex-sessions.provider.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';

const patchHomeDir = (nextHomeDir: string) => {
  const original = os.homedir;
  const codexHome = process.env.CODEX_HOME;
  const sqliteHome = process.env.CODEX_SQLITE_HOME;
  (os as any).homedir = () => nextHomeDir;
  delete process.env.CODEX_HOME;
  delete process.env.CODEX_SQLITE_HOME;
  return () => {
    (os as any).homedir = original;
    if (codexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = codexHome;
    if (sqliteHome === undefined) delete process.env.CODEX_SQLITE_HOME;
    else process.env.CODEX_SQLITE_HOME = sqliteHome;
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
    // Every shape Codex's "code mode" emits. Only a wrapper nothing recognizes
    // may stay labelled `exec`; the rest must name the work they performed.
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
      {
        callId: 'unknown-1',
        input: 'await tools.unknown_wrapper({ value: true });',
        expectedToolName: 'exec',
        expectedToolInput: 'await tools.unknown_wrapper({ value: true });',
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
    await writeFile(transcriptPath, `${transcriptLines.join('\n')}\n`, 'utf8');

    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-exec-1', 'codex', workspacePath);
      sessionsDb.assignProviderSessionId('app-exec-1', providerSessionId);
      await new CodexSessionSynchronizer().synchronize();

      const history = await new CodexSessionsProvider().fetchHistory('app-exec-1');
      const toolUses = history.messages.filter((message) => message.kind === 'tool_use');
      const toolUsesById = new Map(toolUses.map((message) => [message.toolId, message]));

      assert.equal(toolUses.length, wrappedCalls.length);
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

test('Codex history keeps what a spawned agent wrote before its transcript stopped being readable', { concurrency: false }, async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-subagent-partial-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    const providerSessionId = 'codex-parent-partial';
    const agentThreadId = 'codex-agent-thread-partial';
    const transcriptPath = await writeCodexTranscript(tempRoot, providerSessionId, workspacePath);
    await writeFile(transcriptPath, `${[
      { type: 'session_meta', payload: { id: providerSessionId, cwd: workspacePath } },
      { type: 'response_item', payload: { type: 'function_call', name: 'spawn_agent', call_id: 'spawn-1', arguments: '{}' } },
      { type: 'event_msg', payload: { type: 'sub_agent_activity', kind: 'started', event_id: 'spawn-1', agent_thread_id: agentThreadId, agent_path: '/root/reader' } },
    ].map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');

    const agentMessage = (text: string) => ({
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
    });
    // JSON.stringify leaves U+2028 raw, so the row holds one.
    const separated = 'first paragraph\u2028second paragraph';
    const firstRows = `${[
      { type: 'session_meta', payload: { id: agentThreadId, cwd: workspacePath, thread_source: 'subagent' } },
      agentMessage(separated),
    ].map((row) => JSON.stringify(row)).join('\n')}\n`;
    const agentRolloutPath = path.join(path.dirname(transcriptPath), `rollout-2026-07-07T00-00-00-${agentThreadId}.jsonl`);
    await writeFile(agentRolloutPath, `${firstRows}${JSON.stringify(agentMessage('Later progress'))}\n`, 'utf8');

    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-parent-partial', 'codex', workspacePath);
      sessionsDb.assignProviderSessionId('app-parent-partial', providerSessionId);
      await new CodexSessionSynchronizer().synchronize();
      const readProgress = async () => {
        const history = await sessionsService.fetchHistory('app-parent-partial');
        const task = history.messages.find((message) => message.kind === 'tool_use' && message.toolName === 'Task');
        return task?.subagentTools?.map((entry) => entry.content);
      };

      const createReadStream = fsSync.createReadStream;
      const warnings = t.mock.method(console, 'warn', () => {});
      const reads = t.mock.method(fsSync, 'createReadStream', (...args: Parameters<typeof createReadStream>) => {
        if (args[0] !== agentRolloutPath) return createReadStream(...args);
        return Readable.from((async function* () {
          yield Buffer.from(firstRows);
          throw new Error('rollout read failed');
        })()) as ReturnType<typeof createReadStream>;
      });
      try {
        assert.deepEqual(await readProgress(), [separated]);
        assert.ok(warnings.mock.calls.some(({ arguments: [message] }) => String(message).includes(agentRolloutPath)));
      } finally {
        reads.mock.restore();
        warnings.mock.restore();
      }

      // The files did not change, so a cached partial read would return here.
      assert.deepEqual(await readProgress(), [separated, 'Later progress']);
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
    const agentRollout = path.join(path.dirname(transcriptPath), `rollout-2026-07-07T00-00-00-${agentThreadId}.jsonl`);
    await writeFile(
      agentRollout,
      `${[
        JSON.stringify({
          type: 'session_meta',
          payload: { id: agentThreadId, cwd: workspacePath, thread_source: 'subagent', agent_nickname: 'Hegel' },
        }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'legacy-turn' } }),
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
        ...Array.from({ length: 200 }, (_, index) => JSON.stringify({
          type: 'response_item',
          payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `Progress ${index}` }] },
        })),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'custom_tool_call', name: 'apply_patch', call_id: 'legacy-patch',
            input: '*** Begin Patch\n*** Add File: notes.md\n+- todo\n*** End Patch',
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'item_completed', turn_id: 'legacy-turn', item: {
            type: 'FileChange', id: 'legacy-patch', status: 'completed',
            changes: { [path.join(workspacePath, 'notes.md')]: { type: 'add', content: '- todo\n' } },
          } },
        }),
      ].join('\n')}\n`,
      'utf8',
    );

    const emptyProjection = openNativeHistoryDatabase(tempRoot);
    emptyProjection.close();

    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-parent-2', 'codex', workspacePath);
      sessionsDb.assignProviderSessionId('app-parent-2', providerSessionId);
      await new CodexSessionSynchronizer().synchronize();

      const history = await new CodexSessionsProvider().fetchHistory('app-parent-2');
      const task = history.messages.find((message) => message.kind === 'tool_use' && message.toolName === 'Task');

      assert.ok(task, 'a spawned agent must produce a Task row');
      assert.equal(task.subagent?.id, agentThreadId);
      assert.equal(task.subagent?.name, 'Hegel');
      assert.equal(task.subagent?.status, 'running');
      assert.equal(task.toolResult, undefined);
      assert.ok(history.messages.some((message) => message.kind === 'text'
        && message.content?.includes('All done.')));

      assert.equal(task.subagent?.activityCount, 202);
      assert.equal(task.subagentTools?.length, 200);
      assert.equal(task.subagentTools?.[0].content, 'Progress 1');
      assert.equal(task.subagentTools?.at(-2)?.content, 'Progress 199');
      assert.deepEqual(task.subagentTools?.at(-1)?.toolInput, {
        file_path: path.join(workspacePath, 'notes.md'), content: '- todo\n',
      });

      await appendFile(agentRollout, [
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'legacy-turn' } },
        { type: 'event_msg', payload: { type: 'task_started', turn_id: 'legacy-resume' } },
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'legacy-resume' } },
      ].map((entry) => JSON.stringify(entry)).join('\n') + '\n');
      const resumed = await new CodexSessionsProvider().fetchHistory('app-parent-2');
      const resumedTask = resumed.messages.find((message) => message.toolName === 'Task');
      assert.equal(resumedTask?.subagent?.status, 'completed');
      assert.equal(resumedTask?.toolResult, undefined);

      const legacyText = (text: string, phase?: string) => ({
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', phase, content: [{ type: 'output_text', text }] },
      });
      await appendFile(agentRollout, [
        { type: 'event_msg', payload: { type: 'task_started', turn_id: 'legacy-final' } },
        legacyText('Progress 199', 'commentary'),
        legacyText('Progress 199'),
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'legacy-final', last_agent_message: 'Progress 199' } },
      ].map((entry) => JSON.stringify(entry)).join('\n') + '\n');
      const finished = await new CodexSessionsProvider().fetchHistory('app-parent-2');
      const finishedTask = finished.messages.find((message) => message.toolName === 'Task');
      assert.deepEqual(finishedTask?.toolResult, { content: 'Progress 199', isError: false });
      assert.equal(finishedTask?.subagent?.activityCount, 203);
      assert.equal(finishedTask?.subagentTools?.filter((entry) => entry.content === 'Progress 199').length, 2);

      // A standalone legacy parent can retain the only durable answer
      // after its child rollout is unavailable.
      await unlink(agentRollout);
      const legacy = await new CodexSessionsProvider().fetchHistory('app-parent-2');
      const legacyTask = legacy.messages.find((message) => message.toolName === 'Task');
      assert.equal(legacyTask?.subagent?.status, 'completed');
      assert.deepEqual(legacyTask?.toolResult, { content: 'All done.', isError: false });

    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Codex resolves archived children within their profile and matches the complete rollout ID', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codex-archive-profiles-'));
  const profile = path.join(root, 'profile-a');
  const archive = path.join(profile, 'archived_sessions');
  const otherArchive = path.join(root, 'profile-b', 'archived_sessions');
  const day = path.join(profile, 'sessions', '2026', '07', '07');
  const parent = path.join(archive, 'rollout-parent.jsonl');
  const writeRows = (filePath: string, rows: Array<Record<string, unknown>>) =>
    writeFile(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const writeChild = (filePath: string, id: string, answer: string) => writeRows(filePath, [
    { type: 'session_meta', payload: { id, cwd: root } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn', last_agent_message: answer } },
  ]);
  const childIds = ['archived-child', 'patch', 'wire-patch'];

  try {
    for (const directory of [archive, otherArchive, day]) await mkdir(directory, { recursive: true });
    await writeRows(parent, [
      { type: 'session_meta', payload: { id: 'parent', cwd: root } },
      ...childIds.flatMap((id) => [
        { type: 'response_item', payload: {
          type: 'function_call', name: 'spawn_agent', call_id: id, arguments: '{}',
        } },
        { type: 'event_msg', payload: {
          type: 'sub_agent_activity', kind: 'started', event_id: id, agent_thread_id: id,
        } },
      ]),
    ]);
    await writeChild(path.join(otherArchive, 'rollout-archived-child.jsonl'), 'archived-child', 'Other profile');
    await writeChild(path.join(day, 'rollout-2026-07-07T00-00-00-archived-child.jsonl'), 'archived-child', 'Owning profile');
    await writeChild(path.join(day, 'rollout-2026-07-07T00-00-00-wire-patch.jsonl'), 'wire-patch', 'Wire patch');
    await writeChild(path.join(day, 'rollout-2026-07-07T00-00-01-patch.jsonl'), 'patch', 'Patch');

    await withIsolatedDatabase(async () => {
      sessionsDb.createSession('parent', 'codex', root, 'parent', undefined, undefined, parent);
      const readOutcomes = async () => new Map((await new CodexSessionsProvider().fetchHistory('parent'))
        .messages.filter((row) => row.subagent)
        .map((row) => [row.subagent!.id, row.toolResult?.content]));

      await t.test('preserves the answer on a repeated successful completion without text', async () => {
        const file = path.join(day, 'rollout-2026-07-07T00-00-00-archived-child.jsonl');
        const previous = await fsp.readFile(file, 'utf8');
        try {
          await writeRows(file, [
            { type: 'session_meta', payload: { id: 'archived-child', cwd: root } },
            { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn' } },
            { type: 'response_item', payload: {
              type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Recorded answer.' }],
            } },
            { type: 'event_msg', payload: {
              type: 'task_complete', turn_id: 'turn', last_agent_message: 'Recorded answer.',
            } },
            { type: 'event_msg', payload: { type: 'turn_complete', turn_id: 'turn' } },
          ]);
          assert.equal((await readOutcomes()).get('archived-child'), 'Recorded answer.');
        } finally {
          await writeFile(file, previous);
        }
      });

      await t.test('never uses the matching ID in another profile', async () => {
        assert.equal((await readOutcomes()).get('archived-child'), 'Owning profile');
      });

      await t.test('ignores a same-ID rollout symlink into another profile', async (subtest) => {
        const link = path.join(archive, 'rollout-archived-child.jsonl');
        try {
          await symlink(path.join(otherArchive, 'rollout-archived-child.jsonl'), link, 'file');
        } catch (error) {
          if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') {
            subtest.skip('creating file symlinks requires Windows Developer Mode or elevated privileges');
            return;
          }
          throw error;
        }
        try {
          assert.equal((await readOutcomes()).get('archived-child'), 'Owning profile');
        } finally {
          await unlink(link);
        }
      });

      await t.test('skips a sibling storage root linked into another profile', async () => {
        const liveRoot = path.join(profile, 'sessions');
        const original = path.join(profile, 'held-sessions');
        const shared = path.join(root, 'profile-b', 'sessions');
        await mkdir(shared, { recursive: true });
        await writeChild(path.join(shared, 'rollout-archived-child.jsonl'), 'archived-child', 'Linked profile');
        await rename(liveRoot, original);
        try {
          await symlink(shared, liveRoot, process.platform === 'win32' ? 'junction' : 'dir');
          try {
            assert.equal((await readOutcomes()).get('archived-child'), undefined);
          } finally {
            await unlink(liveRoot);
          }
        } finally {
          await rename(original, liveRoot);
        }
      });

      const readdir = fsp.readdir;
      for (const wireFirst of [true, false]) {
        await t.test(`matches overlapping IDs with the wire file ${wireFirst ? 'first' : 'last'}`, async (subtest) => {
          subtest.mock.method(fsp, 'readdir', async (directory: string, options: { withFileTypes: true }) => {
            const entries = await readdir(directory, options);
            if (directory === day) {
              const direction = wireFirst ? 1 : -1;
              entries.sort((a, b) => direction * a.name.localeCompare(b.name));
            }
            return entries;
          });
          const outcomes = await readOutcomes();
          assert.equal(outcomes.get('patch'), 'Patch');
          assert.equal(outcomes.get('wire-patch'), 'Wire patch');
        });
      }
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function openNativeHistoryDatabase(home: string, databasePath = path.join(home, '.codex', 'thread_history_1.sqlite')): Database.Database {
  const database = new Database(databasePath);
  database.exec(`
    CREATE TABLE thread_items (
      thread_id TEXT, turn_id TEXT, item_id TEXT, rollout_ordinal INTEGER,
      created_at_ms INTEGER, item_json TEXT, item_type TEXT
    );
    CREATE TABLE thread_turns (
      thread_id TEXT, turn_id TEXT, rollout_ordinal INTEGER, status TEXT, error_json TEXT
    );
    CREATE TABLE thread_history_projection_state (thread_id TEXT, next_rollout_byte_offset INTEGER);
  `);
  return database;
}

test('Codex history restores same-named agents from their projected spawn calls and own turns', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codex-subagent-projection-'));
  const workspace = path.join(home, 'workspace');
  const restoreHomeDir = patchHomeDir(home);
  try {
    await mkdir(workspace);
    const parentThread = 'parent-projected';
    const rollout = await writeCodexTranscript(home, parentThread, workspace);
    const entries = ['spawn-failed', 'spawn-completed', 'spawn-unindexed', 'spawn-silent-failure'].map((callId) => ({
      type: 'response_item',
      timestamp: '2026-07-07T12:00:00.000Z',
      payload: {
        type: 'function_call',
        name: 'spawn_agent',
        call_id: callId,
        arguments: JSON.stringify({ task_name: 'audit', message: 'gAAAAAencrypted' }),
      },
    }));
    const parentMeta = { type: 'session_meta', payload: { id: parentThread, cwd: workspace } };
    const earlierResult = [
      {
        type: 'event_msg',
        payload: {
          type: 'sub_agent_activity', kind: 'started', event_id: 'spawn-unindexed',
          agent_thread_id: 'child-unindexed',
        },
      },
      {
        type: 'event_msg',
        payload: {
          type: 'sub_agent_activity', kind: 'started', event_id: 'spawn-silent-failure',
          agent_thread_id: 'child-silent-failure', agent_path: '/root/older-answer',
        },
      },
      {
        type: 'response_item',
        payload: {
          type: 'agent_message',
          author: '/root/older-answer',
          content: [{
            type: 'input_text',
            text: 'Message Type: FINAL_ANSWER\nSender: /root/older-answer\nPayload:\nEarlier answer.',
          }],
        },
      },
    ];
    await writeFile(rollout, [parentMeta, ...entries, ...earlierResult].map((entry) => JSON.stringify(entry)).join('\n') + '\n');
    const childRollout = [
      {
        type: 'session_meta',
        payload: {
          id: 'child-completed', cwd: workspace, thread_source: 'subagent',
          agent_nickname: 'Hegel', agent_path: '/root/nickname-fallback',
        },
      },
      null,
      { type: 'turn_context', payload: { model: 'rollout-model' } },
      { type: 'session_meta', payload: { id: 'child-completed', cwd: workspace, thread_source: 'subagent' } },
      {
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Rollout copy.' }] },
      },
      {
        type: 'response_item', timestamp: '2026-07-07T12:00:00.005Z',
        payload: {
          type: 'function_call', name: 'update_plan', call_id: 'plan',
          arguments: JSON.stringify({ plan: [{ step: 'Check both locales', status: 'completed' }] }),
        },
      },
      {
        type: 'response_item', timestamp: '2026-07-07T12:00:00.006Z',
        payload: { type: 'function_call', name: 'exec_command', call_id: 'active-command', arguments: '{"cmd":"du -sh cache"}' },
      },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'older', last_agent_message: 'Earlier turn.' } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn', last_agent_message: 'Both locales verified.' } },
    ];
    const childRolloutPath = path.join(path.dirname(rollout), 'rollout-2026-07-07T00-00-00-child-completed.jsonl');
    await writeFile(childRolloutPath, childRollout.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
    const projectedChildBytes = (await stat(childRolloutPath)).size;

    const laterYear = path.join(home, '.codex', 'sessions', '2027', '01', '01');
    await mkdir(laterYear, { recursive: true });
    const unindexedRolloutPath = path.join(laterYear, 'rollout-2027-01-01T00-00-00-child-unindexed.jsonl');
    await writeFile(unindexedRolloutPath, [
      { type: 'session_meta', payload: {
        id: 'child-unindexed', cwd: workspace, thread_source: 'subagent', agent_path: '/root/rollout-only/',
      } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'next-year' } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'next-year', last_agent_message: 'Finished next year.' } },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n');

    await writeFile(
      path.join(path.dirname(rollout), 'rollout-2026-07-07T00-00-00-child-silent-failure.jsonl'),
      [
        { type: 'session_meta', payload: { id: 'child-silent-failure', cwd: workspace } },
        { type: 'turn_context', payload: { turn_id: 'turn', cwd: workspace } },
        {
          type: 'response_item',
          payload: {
            type: 'custom_tool_call', name: 'exec', call_id: 'durable-command',
            input: 'await tools.shell_command({ command: "ls" });',
          },
        },
        {
          type: 'response_item',
          payload: { type: 'custom_tool_call_output', call_id: 'durable-command', output: 'Exit code: 0\nOutput:\nREADME.md\n' },
        },
      ].map((entry) => JSON.stringify(entry)).join('\n') + '\n',
    );

    const sqliteHome = path.join(home, 'external-state');
    await mkdir(sqliteHome);
    await writeFile(path.join(home, '.codex', 'config.toml'), 'sqlite_home = "../external-state"\n');
    const decoy = openNativeHistoryDatabase(home);
    decoy.close();
    const nativeDatabasePath = path.join(sqliteHome, 'thread_history_1.sqlite');
    const nativeDb = openNativeHistoryDatabase(home, nativeDatabasePath);
    try {
      nativeDb.prepare('INSERT INTO thread_history_projection_state VALUES (?, ?)')
        .run('child-completed', projectedChildBytes);
      const insertItem = nativeDb.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)');
      const insertTurn = nativeDb.prepare('INSERT INTO thread_turns VALUES (?, ?, ?, ?, ?)');
      const item = (thread: string, ordinal: number, itemId: string, data: { type: string } & Record<string, unknown>) => {
        insertItem.run(thread, 'turn', itemId, ordinal, 1783425600000 + ordinal, JSON.stringify({ ...data, id: itemId }), data.type);
      };
      const spawn = (thread: string, ordinal: number, itemId: string, childThread: string, model?: string) => {
        const data = {
          type: 'subAgentActivity',
          kind: 'started',
          agentThreadId: childThread,
          agentPath: childThread === 'child-completed' ? '/root/audit-completed' : '/root/audit',
          model,
        };
        item(thread, ordinal, itemId, data);
      };
      spawn(parentThread, 1, 'spawn-failed', 'child-failed', 'projected-model');
      spawn(parentThread, 2, 'spawn-completed', 'child-completed');
      spawn('another-parent', 1, 'spawn-unindexed', 'child-completed');
      item(parentThread, 3, 'spawn-unindexed', { type: 'subAgentActivity', kind: 'started', agentThreadId: 'child-unindexed' });
      insertTurn.run('child-failed', 'turn', 0, 'failed', JSON.stringify({
        message: 'Usage limit reached.',
        codexErrorInfo: 'usageLimitExceeded',
      }));
      insertTurn.run('child-completed', 'turn', 0, 'completed', null);
      insertTurn.run('child-silent-failure', 'turn', 0, 'failed', JSON.stringify({ message: '  ' }));
      const command = {
        type: 'commandExecution', command: 'du -sh cache', status: 'failed', aggregatedOutput: 'Partial scan', exitCode: 124,
      };
      item('child-failed', 1, 'command', command);
      const progress = { type: 'agentMessage', phase: 'commentary', text: 'Checking the browser.' };
      const answer = { type: 'agentMessage', text: 'Both locales verified.' };
      item('child-completed', 1, 'progress', progress);
      const reasoning = {
        type: 'reasoning', summary: ['Inspecting the cache.', 'Checking the fallback.'], content: ['Internal trace.'],
      };
      item('child-completed', 2, 'reasoning', reasoning);
      const fileChange = {
        type: 'fileChange',
        status: 'completed',
        changes: [
          { path: 'notes.md', kind: { type: 'add' }, diff: '- todo\n' },
          { path: 'obsolete.txt', kind: { type: 'delete' }, diff: '+ obsolete\n' },
          { path: 'updated.txt', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-before\n+after' },
        ],
      };
      item('child-completed', 3, 'patch', fileChange);
      item('child-completed', 4, 'empty-reasoning', { ...reasoning, summary: [] });
      item('child-completed', 5, 'answer', answer);
      item('child-completed', 6, 'active-command', {
        type: 'commandExecution', command: 'du -sh cache', status: 'inProgress', aggregatedOutput: 'Partial result',
      });
    } finally {
      nativeDb.close();
    }

    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-projected', 'codex', workspace);
      sessionsDb.assignProviderSessionId('app-projected', parentThread);
      await new CodexSessionSynchronizer().synchronize();
      const history = await new CodexSessionsProvider().fetchHistory('app-projected');
      const tasks = history.messages.filter((message) => message.kind === 'tool_use' && message.toolName === 'Task');
      assert.equal(tasks.length, 4);
      const [failed, completed, unindexed, silentFailure] = tasks;
      assert.equal(failed.subagent?.id, 'child-failed');
      assert.equal(failed.subagent?.status, 'failed');
      assert.equal(failed.subagent?.model, 'projected-model');
      assert.deepEqual(failed.toolResult, { content: 'Usage limit reached.', isError: true });
      assert.deepEqual(failed.subagentTools?.[0].toolResult, { content: 'Partial scan', isError: true });
      assert.deepEqual(failed.subagentTools?.[0].toolInput, { command: 'du -sh cache' });
      assert.equal(completed.subagent?.id, 'child-completed');
      assert.equal(completed.subagent?.status, 'completed');
      assert.deepEqual(completed.toolResult, { content: 'Both locales verified.', isError: false });
      assert.equal(completed.subagent?.name, 'Hegel');
      assert.equal(completed.subagent?.model, 'rollout-model');
      const plans = completed.subagentTools?.filter((entry) => entry.toolName === 'TodoWrite');
      assert.equal(plans?.length, 1);
      assert.deepEqual(plans?.[0].toolInput, { todos: [{ content: 'Check both locales', status: 'completed' }] });
      assert.equal(completed.subagent?.activityCount, 7);
      assert.deepEqual(completed.subagentTools?.filter((entry) => entry.toolName !== 'TodoWrite')
        .map((entry) => [entry.kind, entry.content, entry.toolInput]), [
        ['text', 'Checking the browser.', undefined],
        ['thinking', 'Inspecting the cache.\nChecking the fallback.', undefined],
        ['tool', undefined, { file_path: 'notes.md', content: '- todo\n' }],
        ['tool', undefined, { file_path: 'obsolete.txt', old_string: '+ obsolete\n', new_string: '' }],
        ['tool', undefined, { file_path: 'updated.txt', old_string: 'before', new_string: 'after' }],
        ['tool', undefined, { command: 'du -sh cache' }],
      ]);
      assert.equal(unindexed.subagent?.id, 'child-unindexed');
      assert.equal(unindexed.subagent?.name, 'rollout-only');
      assert.equal(unindexed.subagent?.status, 'completed');
      assert.deepEqual(unindexed.toolResult, { content: 'Finished next year.', isError: false });
      assert.equal(unindexed.subagentTools, undefined);
      assert.equal(silentFailure.subagent?.status, 'failed');
      assert.deepEqual(silentFailure.toolResult, { content: '', isError: true });
      assert.ok(history.messages.some((message) => message.kind === 'text' && message.content?.includes('Earlier answer.')));

      assert.deepEqual(silentFailure.subagentTools?.[0].toolResult, { content: 'README.md\n', isError: false });

      await appendFile(rollout, JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'agent_message', author: '/root/rollout-only/',
          content: [{ type: 'input_text', text: 'Message Type: FINAL_ANSWER\nSender: /root/rollout-only/\nPayload:\nDelivered locally.' }],
        },
      }) + '\n');
      const withRolloutIdentity = await new CodexSessionsProvider().fetchHistory('app-projected');
      assert.equal(withRolloutIdentity.messages.filter((message) => message.toolName === 'Task').length, 4);
      assert.ok(withRolloutIdentity.messages.some((message) => message.kind === 'text'
        && message.content?.includes('Delivered locally.')));

      // There is no parent started event for this spawn. The identity comes
      // from SQLite, and an old answer received later must not make another
      // Task or displace the child's current projected outcome.
      const lateParentAnswer = {
        type: 'response_item',
        timestamp: '2026-07-07T12:10:00.000Z',
        payload: {
          type: 'agent_message',
          author: '/root/audit-completed',
          content: [{ type: 'input_text', text: 'Message Type: FINAL_ANSWER\nSender: /root/audit-completed\nPayload:\nOld delivery.' }],
        },
      };
      await appendFile(rollout, JSON.stringify(lateParentAnswer) + '\n');
      const readTask = async () => {
        const answer = await sessionsService.fetchHistory('app-projected');
        const cards = answer.messages.filter((message) => message.kind === 'tool_use' && message.toolName === 'Task');
        assert.equal(cards.length, 4);
        return cards.find((message) => message.subagent?.id === 'child-completed');
      };
      const childDatabase = new Database(nativeDatabasePath);
      try {
        childDatabase.pragma('journal_mode = WAL');
        await t.test('reuses checkpointed history across sequential pages', async (pageTest) => {
          const canonicalRollout = await fsp.realpath(rollout);
          const reads = pageTest.mock.method(fsSync, 'createReadStream');
          const searches = pageTest.mock.method(fsp, 'readdir');
          const queries = pageTest.mock.method(Database.prototype, 'prepare');
          const historyQueries = () => queries.mock.calls.filter(({ arguments: [sql] }) =>
            typeof sql === 'string' && sql.includes('FROM thread_items'));
          try {
            const firstPage = await sessionsService.fetchHistory('app-projected', { limit: 2 });
            const streams = reads.mock.calls.length;
            const prepares = historyQueries().length;
            assert.ok(reads.mock.calls.some(({ arguments: [file] }) => file === canonicalRollout));
            assert.ok(reads.mock.calls.some(({ arguments: [file] }) => file === childRolloutPath));
            assert.ok(prepares > 0);
            const secondPage = await sessionsService.fetchHistory('app-projected', { limit: 2, offset: 2 });
            assert.equal(secondPage.total, firstPage.total);
            assert.equal(secondPage.offset, 2);
            assert.equal(secondPage.messages.length, 2);
            assert.ok(secondPage.messages.every((row) => firstPage.messages.every((recent) => recent.id !== row.id)));
            assert.equal(reads.mock.calls.length, streams, 'an older page must not open the parent or child rollout');
            assert.equal(historyQueries().length, prepares, 'an older page must not query projected history');
            const profileSearches = searches.mock.calls.filter(({ arguments: [directory] }) => directory === laterYear);
            assert.equal(profileSearches.length, 1, 'unresolved children share one profile directory read');
          } finally {
            searches.mock.restore();
            reads.mock.restore();
            queries.mock.restore();
          }
        });

        await t.test('loads recovered SQLite history while an earlier rollout fallback is still running', async (retryTest) => {
          // Retire the preceding cached page before measuring two overlapping requests.
          await appendFile(rollout, '\n');
          const databaseBefore = await stat(nativeDatabasePath, { bigint: true });
          const prepare = Database.prototype.prepare;
          let failOnce = true;
          const queries = retryTest.mock.method(Database.prototype, 'prepare', function (this: Database.Database, sql: string) {
            if (failOnce && this.name === nativeDatabasePath && sql.includes('FROM thread_items')) {
              failOnce = false;
              throw Object.assign(new Error('Transient SQLite read failure'), { code: 'SQLITE_BUSY' });
            }
            return prepare.call(this, sql);
          });
          let fallbackReached!: () => void;
          let releaseFallback!: () => void;
          const fallbackStarted = new Promise<void>((resolve) => { fallbackReached = resolve; });
          const fallbackGate = new Promise<void>((resolve) => { releaseFallback = resolve; });
          const statFile = fsp.stat;
          let delayOnce = true;
          const stats = retryTest.mock.method(fsp, 'stat', async (...options: Parameters<typeof fsp.stat>) => {
            if (!failOnce && delayOnce && options[0] === unindexedRolloutPath) {
              delayOnce = false;
              fallbackReached();
              await fallbackGate;
            }
            return statFile(...options);
          });
          const timeout = new AbortController();
          const deadline = setTimeout(2_000, null, { signal: timeout.signal });
          const first = sessionsService.fetchHistory('app-projected');
          let second: typeof first | undefined;
          try {
            assert.equal(await Promise.race([fallbackStarted.then(() => true), deadline]), true);
            second = sessionsService.fetchHistory('app-projected');
            const recovered = await Promise.race([second, deadline]);
            assert.deepEqual(recovered?.messages.find((row) => row.subagent?.id === 'child-completed')?.toolResult,
              { content: 'Both locales verified.', isError: false });
            const databaseAfter = await stat(nativeDatabasePath, { bigint: true });
            assert.equal(databaseAfter.mtimeNs, databaseBefore.mtimeNs);
            assert.equal(databaseAfter.ctimeNs, databaseBefore.ctimeNs);
            releaseFallback();
            assert.equal((await first).messages.some((row) => row.subagent?.id === 'child-completed'), false);
          } finally {
            timeout.abort();
            releaseFallback();
            await Promise.allSettled([first, second]);
            stats.mock.restore();
            queries.mock.restore();
          }
        });

        const complete = await readTask();
        assert.equal(complete?.provider, 'codex');
        assert.deepEqual(complete?.toolResult, { content: 'Both locales verified.', isError: false });

        // A WAL commit can update the projection without modifying the main
        // SQLite file or either JSONL rollout.
        const mainBefore = await stat(nativeDatabasePath, { bigint: true });
        childDatabase.prepare("UPDATE thread_turns SET status = 'failed', error_json = ? WHERE thread_id = ?")
          .run(JSON.stringify({ message: 'Previous failure' }), 'child-completed');
        assert.equal((await stat(nativeDatabasePath, { bigint: true })).mtimeNs, mainBefore.mtimeNs);
        assert.deepEqual((await readTask())?.toolResult, { content: 'Previous failure', isError: true });
      } finally {
        childDatabase.close();
      }
      const appendChildEvent = async (payload: Record<string, unknown>) => {
        await appendFile(childRolloutPath, JSON.stringify({ type: 'event_msg', payload }) + '\n');
      };
      const appendWireOutput = (output: string) => appendFile(childRolloutPath, JSON.stringify({
        type: 'response_item',
        payload: { type: 'function_call_output', call_id: 'active-command', output },
      }) + '\n');
      await appendWireOutput('Script running with cell ID running\nOutput:\nStill running');
      const running = await readTask();
      assert.equal(running?.subagentTools?.find((entry) => entry.toolId === 'active-command')?.toolResult?.content, 'Partial result');
      await appendWireOutput('Exit code: 0\nOutput:\nWire result');
      const lagging = await readTask();
      assert.equal(lagging?.subagentTools?.filter((entry) => entry.toolName === 'TodoWrite').length, 1);
      const commands = lagging?.subagentTools?.filter((entry) => entry.toolId === 'active-command');
      assert.equal(commands?.length, 1);
      assert.deepEqual(commands?.[0].toolResult, { content: 'Wire result', isError: false });
      await appendChildEvent({
        type: 'item_completed', turn_id: 'turn',
        item: {
          type: 'CommandExecution', id: 'active-command', command: ['du', '-sh', 'cache'],
          status: 'completed', exit_code: 0, aggregated_output: 'Companion command finished',
        },
      });
      await appendChildEvent({
        type: 'item_completed', turn_id: 'turn',
        item: {
          type: 'FileChange', id: 'patch', status: 'completed',
          changes: { [path.join(workspace, 'notes.md')]: { type: 'add', content: '- todo\n' } },
        },
      });
      await appendChildEvent({ type: 'task_started', turn_id: 'resumed-turn' });
      const resumed = await readTask();
      assert.equal(resumed?.subagent?.status, 'running');
      assert.equal(resumed?.toolResult, undefined);
      const appendChildResponse = async (payload: Record<string, unknown>) => {
        await appendFile(childRolloutPath, JSON.stringify({ type: 'response_item', payload }) + '\n');
      };
      await appendChildResponse({
        id: 'independent-progress', type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: 'Only in the rollout.' }],
      });
      await appendChildResponse({
        id: 'paired-progress', type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: 'Repeated text.' }],
      });
      await appendChildEvent({
        type: 'item_completed', turn_id: 'resumed-turn',
        item: { type: 'AgentMessage', id: 'paired-progress', content: [{ type: 'text', text: 'Repeated text.' }] },
      });
      await appendChildResponse({
        id: 'later-progress', type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: 'Repeated text.' }],
      });
      await appendChildEvent({
        type: 'item_completed', turn_id: 'resumed-turn',
        item: {
          type: 'CommandExecution', id: 'resumed-command', command: ['du', '-sh', 'cache'],
          status: 'completed', exit_code: 0, aggregated_output: 'Small cache',
        },
      });
      await appendChildEvent({ type: 'task_complete', turn_id: 'resumed-turn', last_agent_message: 'New child answer.' });
      const finished = await readTask();
      assert.equal(finished?.subagent?.status, 'completed');
      assert.deepEqual(finished?.toolResult, { content: 'New child answer.', isError: false });
      assert.equal(finished?.subagent?.activityCount, 12);
      assert.equal(finished?.subagentTools?.filter((entry) => entry.toolName === 'TodoWrite').length, 1);
      const finishedActivities = finished?.subagentTools?.filter((entry) => entry.toolName !== 'TodoWrite');
      assert.deepEqual(finishedActivities?.slice(0, 7).map((activity) => activity.kind),
        ['text', 'thinking', 'tool', 'tool', 'tool', 'text', 'tool']);
      assert.deepEqual(finishedActivities?.[6].toolResult, { content: 'Companion command finished', isError: false });
      assert.deepEqual(finishedActivities?.slice(7, 10).map((activity) => activity.content),
        ['Only in the rollout.', 'Repeated text.', 'Repeated text.']);
      assert.deepEqual(finishedActivities?.at(-1)?.toolResult, { content: 'Small cache', isError: false });

      const archivedDirectory = path.join(home, '.codex', 'archived_sessions');
      await mkdir(archivedDirectory);
      const archivedChild = path.join(archivedDirectory, path.basename(childRolloutPath));
      await rename(childRolloutPath, archivedChild);
      await appendFile(archivedChild, JSON.stringify({
        type: 'event_msg', payload: { type: 'task_started', turn_id: 'archived-resume' },
      }) + '\n');
      const archived = await readTask();
      assert.equal(archived?.subagent?.status, 'running');
      assert.equal(archived?.toolResult, undefined);


      const failedRollout = path.join(path.dirname(rollout), 'rollout-2026-07-07T00-00-00-child-failed.jsonl');
      await writeFile(failedRollout,
        JSON.stringify({ type: 'session_meta', payload: { id: 'child-failed', cwd: workspace } }) + '\n');
      const failedCheckpoint = (await stat(failedRollout)).size;
      const longChildDatabase = new Database(nativeDatabasePath);
      try {
        longChildDatabase.prepare('INSERT INTO thread_history_projection_state VALUES (?, ?)')
          .run('child-failed', failedCheckpoint);
        const insert = longChildDatabase.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)');
        longChildDatabase.transaction(() => {
          for (let index = 0; index < 260; index += 1) {
            const id = `command-${index}`;
            insert.run('child-failed', 'turn', id, 10 + index, 1783425600010 + index, JSON.stringify({
              id, type: 'commandExecution', status: 'completed', command: id,
            }), 'commandExecution');
          }
        })();
      } finally {
        longChildDatabase.close();
      }
      await appendFile(failedRollout, JSON.stringify({
        type: 'event_msg',
        payload: { type: 'item_completed', turn_id: 'turn', item: {
          type: 'CommandExecution', id: 'command', command: ['du', '-sh', 'cache'],
          status: 'completed', exit_code: 0, aggregated_output: 'Finished after the checkpoint',
        } },
      }) + '\n');
      const longHistory = await new CodexSessionsProvider().fetchHistory('app-projected');
      const longTask = longHistory.messages.find((message) => message.subagent?.id === 'child-failed');
      assert.equal(longTask?.subagent?.activityCount, 261);
      assert.equal(longTask?.subagentTools?.length, 200);
      assert.equal(longTask?.subagentTools?.[0].toolId, 'command-60');
      assert.equal(longTask?.subagentTools?.[199].toolId, 'command-259');
    });
  } finally {
    restoreHomeDir();
    await rm(home, { recursive: true, force: true });
  }
});

test('Codex history uses the projected final item for a completed child without a rollout', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codex-projected-final-item-'));
  const restoreHomeDir = patchHomeDir(home);
  const workspace = path.join(home, 'workspace');
  try {
    await mkdir(workspace);
    const parent = await writeCodexTranscript(home, 'parent', workspace);
    await appendFile(parent, JSON.stringify({
      type: 'response_item',
      payload: { type: 'function_call', name: 'spawn_agent', call_id: 'spawn', arguments: '{}' },
    }) + '\n');
    const db = openNativeHistoryDatabase(home);
    try {
      db.exec('ALTER TABLE thread_turns ADD COLUMN final_agent_item_id TEXT');
      db.prepare('INSERT INTO thread_turns VALUES (?, ?, ?, ?, ?, ?)').run('child', 'turn', 0, 'completed', null, 'answer');
      const insert = db.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)');
      insert.run('parent', 'parent-turn', 'spawn', 1, 1783425600000, JSON.stringify({
        type: 'subAgentActivity', kind: 'started', agentThreadId: 'child', agentPath: '/root/child',
      }), 'subAgentActivity');
      for (const [ordinal, id, text] of [[1, 'answer', 'Final answer.'], [2, 'progress', 'Followed up.']] as const) {
        insert.run('child', 'turn', id, ordinal, 1783425600000 + ordinal, JSON.stringify({
          type: 'agentMessage', id, text,
        }), 'agentMessage');
      }
    } finally {
      db.close();
    }
    await withIsolatedDatabase(async () => {
      sessionsDb.createSession('parent', 'codex', workspace, 'parent', undefined, undefined, parent);
      const history = await new CodexSessionsProvider().fetchHistory('parent');
      const task = history.messages.find((message) => message.toolName === 'Task');
      assert.equal(task?.subagent?.status, 'completed');
      assert.deepEqual(task?.toolResult, { content: 'Final answer.', isError: false });
      assert.equal(task?.subagent?.activityCount, 1);
      assert.deepEqual(task?.subagentTools?.map((entry) => entry.content), ['Followed up.']);

      const child = path.join(path.dirname(parent), 'rollout-2026-07-07T00-00-00-child.jsonl');
      const rows = [
        { type: 'session_meta', payload: { id: 'child', cwd: workspace } },
        { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn' } },
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn' } },
      ];
      await writeFile(child, rows.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
      const checkpointSize = (await stat(child)).size;
      const checkpointDb = new Database(path.join(home, '.codex', 'thread_history_1.sqlite'));
      try {
        checkpointDb.prepare('DELETE FROM thread_items WHERE item_id = ?').run('progress');
        checkpointDb.prepare('INSERT INTO thread_history_projection_state VALUES (?, ?)').run('child', checkpointSize);
      } finally {
        checkpointDb.close();
      }
      await appendFile(child, JSON.stringify(rows[0]) + '\n');
      const afterMetadata = await new CodexSessionsProvider().fetchHistory('parent');
      const retainedTask = afterMetadata.messages.find((message) => message.toolName === 'Task');
      assert.deepEqual(retainedTask?.toolResult, { content: 'Final answer.', isError: false });
      await unlink(child);

      const olderDb = new Database(path.join(home, '.codex', 'thread_history_1.sqlite'));
      try {
        olderDb.exec('ALTER TABLE thread_turns DROP COLUMN final_agent_item_id');
        olderDb.prepare('UPDATE thread_items SET item_json = ? WHERE item_id = ?').run(JSON.stringify({
          type: 'agentMessage', id: 'answer', text: 'Explicit final answer.', phase: 'final_answer',
        }), 'answer');
      } finally {
        olderDb.close();
      }
      const olderHistory = await new CodexSessionsProvider().fetchHistory('parent');
      const olderTask = olderHistory.messages.find((message) => message.toolName === 'Task');
      assert.deepEqual(olderTask?.toolResult, { content: 'Explicit final answer.', isError: false });
      const parentAnswer = 'Attributable parent answer.';
      await appendFile(parent, JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'agent_message', author: '/root/child',
          content: [{ type: 'input_text', text: `Message Type: FINAL_ANSWER\nSender: /root/child\nPayload:\n${parentAnswer}` }],
        },
      }) + '\n');
      const parentFallbackDb = new Database(path.join(home, '.codex', 'thread_history_1.sqlite'));
      try {
        parentFallbackDb.prepare('DELETE FROM thread_items WHERE item_id = ?').run('answer');
      } finally {
        parentFallbackDb.close();
      }
      const oneTurn = await new CodexSessionsProvider().fetchHistory('parent');
      assert.equal(oneTurn.messages.find((message) => message.toolName === 'Task')?.toolResult, undefined);
      assert.ok(oneTurn.messages.some((message) => message.kind === 'text'
        && message.content?.includes(parentAnswer)));
      const resumedDb = new Database(path.join(home, '.codex', 'thread_history_1.sqlite'));
      try {
        resumedDb.prepare('INSERT INTO thread_turns VALUES (?, ?, ?, ?, ?)').run('child', 'resumed', 1, 'completed', null);
      } finally {
        resumedDb.close();
      }
      const twoTurns = await new CodexSessionsProvider().fetchHistory('parent');
      assert.equal(twoTurns.messages.find((message) => message.toolName === 'Task')?.toolResult, undefined);

      // Keep the project deeper than the startup cwd so a relative path to
      // the fixture does not reach the same filesystem root from both.
      const startupPath = path.relative(path.parse(process.cwd()).root, process.cwd());
      const effectiveCwd = path.join(home, 'native-cwd', startupPath);
      const envDatabase = path.join(effectiveCwd, 'state', 'thread_history_1.sqlite');
      await mkdir(path.dirname(envDatabase), { recursive: true });
      await copyFile(path.join(home, '.codex', 'thread_history_1.sqlite'), envDatabase);
      const sqliteEnvFixture = new Database(envDatabase);
      try {
        sqliteEnvFixture.prepare("UPDATE thread_turns SET status = 'failed', error_json = ? WHERE turn_id = 'resumed'")
          .run(JSON.stringify({ message: 'From the native working directory.' }));
      } finally {
        sqliteEnvFixture.close();
      }
      await appendFile(parent, JSON.stringify({ type: 'session_meta', payload: { id: 'parent', cwd: effectiveCwd } }) + '\n');
      process.env.CODEX_SQLITE_HOME = 'state';
      const fromRecordedCwd = await new CodexSessionsProvider().fetchHistory('parent');
      assert.deepEqual(fromRecordedCwd.messages.find((message) => message.toolName === 'Task')?.toolResult,
        { content: 'From the native working directory.', isError: true });

      const appServerState = path.join(home, 'app-server-state');
      await mkdir(appServerState);
      const startupDatabase = path.join(appServerState, 'thread_history_1.sqlite');
      await copyFile(envDatabase, startupDatabase);
      const startupRelativeState = path.relative(process.cwd(), appServerState);
      // Windows volumes can differ between the repository and temporary
      // directory. The earlier project-relative case still runs there.
      if (path.isAbsolute(startupRelativeState)) return;
      assert.notEqual(path.resolve(effectiveCwd, startupRelativeState), appServerState);
      process.env.CODEX_SQLITE_HOME = startupRelativeState;
      const projectState = path.resolve(effectiveCwd, startupRelativeState);
      await mkdir(projectState, { recursive: true });
      openNativeHistoryDatabase(home, path.join(projectState, 'thread_history_1.sqlite')).close();
      await appendFile(parent, JSON.stringify({ type: 'event_msg', payload: {
        type: 'sub_agent_activity', kind: 'started', event_id: 'spawn', agent_thread_id: 'child',
      } }) + '\n');
      const fromServerStartup = await new CodexSessionsProvider().fetchHistory('parent');
      assert.deepEqual(fromServerStartup.messages.find((message) => message.toolName === 'Task')?.toolResult,
        { content: 'From the native working directory.', isError: true });

      const childMetadata = JSON.stringify({ type: 'session_meta', payload: { id: 'child', cwd: workspace } }) + '\n';
      await writeFile(child, childMetadata);
      const olderOffset = (await stat(child)).size;
      await appendFile(child, childMetadata);
      const newerOffset = (await stat(child)).size;
      const previousStore = new Database(path.join(projectState, 'thread_history_1.sqlite'));
      const resumedStore = new Database(startupDatabase);
      try {
        previousStore.prepare('INSERT INTO thread_turns VALUES (?, ?, ?, ?, ?)').run(
          'child', 'earlier-turn', 0, 'failed', JSON.stringify({ message: 'From the earlier launch.' }),
        );
        previousStore.prepare('INSERT INTO thread_history_projection_state VALUES (?, ?)').run('child', olderOffset);
        resumedStore.prepare('DELETE FROM thread_history_projection_state WHERE thread_id = ?').run('child');
        resumedStore.prepare("UPDATE thread_turns SET status = 'completed', error_json = NULL WHERE turn_id = 'resumed'").run();
        resumedStore.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          'child', 'resumed', 'resumed-answer', 3, 1783425600000, JSON.stringify({
            type: 'agentMessage', id: 'resumed-answer', phase: 'final_answer', text: 'From the resumed launch.',
          }), 'agentMessage',
        );

        // Show that the stale project store participates before making the
        // startup checkpoint newer. Neither answer comes from the rollout.
        const beforeStartupCheckpoint = await new CodexSessionsProvider().fetchHistory('parent');
        assert.deepEqual(beforeStartupCheckpoint.messages.find((message) => message.toolName === 'Task')?.toolResult,
          { content: 'From the earlier launch.', isError: true });

        resumedStore.prepare('INSERT INTO thread_history_projection_state VALUES (?, ?)').run('child', newerOffset);
        const fromBothStores = await new CodexSessionsProvider().fetchHistory('parent');
        assert.deepEqual(fromBothStores.messages.find((message) => message.toolName === 'Task')?.toolResult,
          { content: 'From the resumed launch.', isError: false });

        previousStore.prepare('UPDATE thread_history_projection_state SET next_rollout_byte_offset = ? WHERE thread_id = ?')
          .run(newerOffset + 500, 'child');
        const compatibleSnapshot = await new CodexSessionsProvider().fetchHistory('parent');
        assert.deepEqual(compatibleSnapshot.messages.find((message) => message.toolName === 'Task')?.toolResult,
          { content: 'From the resumed launch.', isError: false });

        await appendFile(child, JSON.stringify({
          type: 'event_msg', payload: { type: 'task_started', turn_id: 'replacement' },
        }) + '\n');
        resumedStore.prepare('UPDATE thread_history_projection_state SET next_rollout_byte_offset = ? WHERE thread_id = ?')
          .run(newerOffset + 900, 'child');
        const fromReplacement = await new CodexSessionsProvider().fetchHistory('parent');
        const replacementTask = fromReplacement.messages.find((message) => message.toolName === 'Task');
        assert.equal(replacementTask?.subagent?.status, 'running');
        assert.equal(replacementTask?.toolResult, undefined);

        await writeFile(child, childMetadata + childMetadata);
        resumedStore.prepare('UPDATE thread_history_projection_state SET next_rollout_byte_offset = ? WHERE thread_id = ?')
          .run(newerOffset, 'child');
        previousStore.prepare('DELETE FROM thread_history_projection_state WHERE thread_id = ?').run('child');
        const fromStartupCheckpoint = await new CodexSessionsProvider().fetchHistory('parent');
        const resumedTask = fromStartupCheckpoint.messages.find((message) => message.toolName === 'Task');
        assert.equal(resumedTask?.subagent?.status, 'completed');
        assert.deepEqual(resumedTask?.toolResult, { content: 'From the resumed launch.', isError: false });

        previousStore.prepare('DELETE FROM thread_turns WHERE thread_id = ?').run('child');
        previousStore.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          'parent', 'parent-turn', 'spawn', 1, 1783425600000, JSON.stringify({
            type: 'subAgentActivity', kind: 'started', agentThreadId: 'child', agentPath: '/root/child',
          }), 'subAgentActivity',
        );
        resumedStore.prepare('DELETE FROM thread_history_projection_state WHERE thread_id = ?').run('child');
        await unlink(child);

        const fromUncheckpointedTurn = await new CodexSessionsProvider().fetchHistory('parent');
        const completedTask = fromUncheckpointedTurn.messages.find((message) => message.toolName === 'Task');
        assert.equal(completedTask?.subagent?.status, 'completed');
        assert.deepEqual(completedTask?.toolResult, { content: 'From the resumed launch.', isError: false });
      } finally {
        previousStore.close();
        resumedStore.close();
      }
    });
  } finally {
    restoreHomeDir();
    await rm(home, { recursive: true, force: true });
  }
});

test('Codex history reconciles terminal and file activity with an incomplete projection', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codex-subagent-reconciliation-'));
  const restoreHomeDir = patchHomeDir(home);
  try {
    const workspace = path.join(home, 'workspace');
    await mkdir(workspace);
    const parent = await writeCodexTranscript(home, 'parent', workspace);
    const writeRows = (file: string, rows: Record<string, unknown>[]) =>
      appendFile(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const event = (type: string, turnId: string, fields: Record<string, unknown> = {}) => ({
      type: 'event_msg', timestamp: '2026-07-07T12:00:01.000Z',
      payload: { type, turn_id: turnId, ...fields },
    });
    const children = [
      'running', 'progress', 'distinct', 'split', 'legacy-suffix', 'explicit-suffix',
      'tail', 'tools', 'phase-wire', 'anchored-shells', 'patch', 'patch-entries', 'partial',
      'missing-final-item', 'legacy-abort', 'projected-mcp', 'wire-patch', 'unphased-suffix',
      'wire-output-turn', 'checkpointed-tool-output', 'large-change', 'tail-patch', 'spawn-model',
    ];
    const rollouts = new Map<string, string>();
    for (const child of children) {
      const file = path.join(path.dirname(parent), `rollout-2026-07-07T12-00-00-${child}.jsonl`);
      await writeRows(file, [{ type: 'session_meta', payload: { id: child, cwd: workspace } }]);
      rollouts.set(child, file);
    }
    await writeRows(parent, children.map((child) => ({
      type: 'response_item',
      payload: { type: 'function_call', name: 'spawn_agent', call_id: `spawn-${child}`, arguments: '{}' },
    })));
    const runningRollout = rollouts.get('running')!;
    const distinctRollout = rollouts.get('distinct')!;
    const splitRollout = rollouts.get('split')!;
    const patchRollout = rollouts.get('patch')!;
    await writeRows(runningRollout, [
      event('task_started', 'unanchored'),
      event('item_completed', 'unanchored', {
        item: { type: 'CommandExecution', id: 'unrelated-command', command: 'ls', status: 'completed' },
      }),
      event('task_complete', 'unanchored', { last_agent_message: 'Unrelated answer.' }),
    ]);
    const progressRollout = rollouts.get('progress')!;
    const wireMessage = (id: string, text: string, turnId?: string) => ({
      type: 'response_item', timestamp: '2026-07-07T12:00:03.000Z',
      payload: { type: 'message', role: 'assistant', phase: 'commentary', id,
        turn_id: turnId, content: [{ type: 'output_text', text }] },
    });
    await writeRows(progressRollout, [
      wireMessage('unanchored', 'No turn yet.'),
      event('task_started', 'old-turn'),
      wireMessage('old', 'Old turn.'),
      { type: 'turn_context', payload: { turn_id: 'turn', cwd: workspace } },
      wireMessage('progress', 'Ready.'),
      wireMessage('next', 'Checking the result.'),
      {
        ...event('item_completed', 'turn', {
          item: { type: 'AgentMessage', id: 'next', phase: 'commentary', content: [{ text: 'Checking the result.' }] },
        }),
        timestamp: '2026-07-07T12:00:03.000Z',
      },
      wireMessage('wire-only', 'One more step.'),
      wireMessage('unrelated', 'Different turn.', 'old-turn'),
    ]);
    const answer = 'Ready.';
    const canonicalAnswer = { type: 'AgentMessage', id: 'answer', phase: 'final_answer', content: [{ text: answer }] };
    await writeRows(distinctRollout, [event('item_completed', 'turn', { item: canonicalAnswer })]);
    await writeRows(splitRollout, [event('item_completed', 'turn', { item: canonicalAnswer })]);
    const canonicalPatch = (id: string) => event('item_completed', 'turn', {
      item: { type: 'FileChange', id, status: 'completed', changes: { 'notes.md': { type: 'add', content: '- task\n' } } },
    });
    await writeRows(patchRollout, [canonicalPatch('malformed'), canonicalPatch('empty')]);
    const updateDiff = '@@ -1 +1 @@\n-before\n+after\n';
    const canonicalUpdate = (id: string) => event('item_completed', 'turn', {
      item: { type: 'FileChange', id, status: 'completed', changes: {
        'notes.md': { type: 'update', unified_diff: updateDiff },
      } },
    });
    await writeRows(rollouts.get('patch-entries')!, [
      canonicalUpdate('missing-diff'), canonicalUpdate('invalid-diff'), canonicalUpdate('empty-diff'),
    ]);
    const toolCall = (callId: string, name: string, timestamp?: string) => ({
      type: 'response_item', timestamp,
      payload: { type: 'function_call', call_id: callId, name, arguments: '{}' },
    });
    const toolOutput = (callId: string, output: string, turnId?: string) => ({
      type: 'response_item', payload: { type: 'function_call_output', call_id: callId, output, turn_id: turnId },
    });
    await writeRows(rollouts.get('anchored-shells')!, [
      toolCall('unowned-tool', 'shell_command'),
      toolOutput('unowned-tool', 'Cannot attribute this activity.'),
      toolCall('unanchored-shell', 'shell_command'),
      toolOutput('unanchored-shell', 'Exit code: 9\nUnanchored failure'),
      toolCall('unanchored-empty-shell', 'shell_command'),
      toolOutput('unanchored-empty-shell', 'Exit code: 9\nUnanchored failure'),
      event('task_started', 'turn'),
      toolCall('anchored-empty-shell', 'shell_command'),
      toolOutput('anchored-empty-shell', 'Exit code: 7\nTerminal failure'),
      toolCall('terminal-shell', 'shell_command'),
      toolOutput('terminal-shell', 'Exit code: 7\nTerminal failure'),
      toolOutput('terminal-shell', 'Exit code: 9\nLate unrelated output', 'old-turn'),
      toolCall('background-shell', 'shell_command'),
      toolOutput('background-shell', 'Script running with cell ID 7\nOutput:\nStarting'),
      toolCall('unrelated-shell', 'shell_command'),
      toolOutput('unrelated-shell', 'Exit code: 9\nDifferent turn', 'old-turn'),
      ...[
        { id: 'omitted-shell', exit_code: 7 },
        { id: 'clear-shell', exit_code: 0, aggregated_output: '' },
        { id: 'supplied-shell', exit_code: 0, stdout: 'Fresh data' },
      ].map((command) => event('item_completed', 'turn', {
        item: { type: 'CommandExecution', status: 'completed', ...command },
      })),
      event('task_complete', 'turn', { last_agent_message: 'Finished.' }),
    ]);
    await writeRows(rollouts.get('tail')!, [
      toolCall('undated', 'update_plan'),
      toolCall('older', 'update_plan', '2026-07-07T12:00:01Z'),
    ]);
    const completedCommand = (id: string, output?: string) => event('item_completed', 'turn', {
      item: { type: 'CommandExecution', id, status: 'completed', exit_code: 0, aggregated_output: output },
    });
    const failedMcpCall = (id: string, message?: string, args?: { query: string }) => event('item_completed', 'turn', {
      item: { type: 'McpToolCall', id, server: 'test', tool: 'query', status: 'failed', error: { message }, arguments: args },
    });
    const mcpCallName = 'mcp__test__query';
    const projectedMcpRollout = rollouts.get('projected-mcp')!;
    await writeRows(projectedMcpRollout, [event('task_started', 'turn')]);
    const projectedMcpOffset = (await stat(projectedMcpRollout)).size;
    await writeRows(projectedMcpRollout, [
      failedMcpCall('mcp-projected-body'),
      failedMcpCall('mcp-canonical-body', 'Canonical failure.', { query: 'canonical' }),
    ]);
    await writeRows(parent, [{ type: 'event_msg', payload: {
      type: 'sub_agent_activity', kind: 'started', event_id: 'spawn-wire-patch', agent_thread_id: 'wire-patch',
    } }]);
    await writeRows(parent, ['wire-patch', 'spawn-model', 'tail-patch'].map((child) => event('item_completed', 'parent-turn', {
      item: { type: 'SubAgentActivity', kind: 'started', id: `spawn-${child}`, agent_thread_id: child,
        model: 'spawn-model' },
    })));
    const execPatchInput = '*** Begin Patch\n*** Add File: exec-a.md\n+A\n*** Add File: exec-b.md\n+B\n*** End Patch';
    const tailPatch = rollouts.get('tail-patch')!;
    await writeRows(tailPatch, [
      event('task_started', 'turn'),
      { type: 'turn_context', payload: { turn_id: 'turn', model: 'child-model' } },
      { type: 'response_item', payload: {
        type: 'custom_tool_call', call_id: 'tail-patch', name: 'apply_patch',
        input: '*** Begin Patch\n*** Add File: planned.md\n+Planned\n*** End Patch',
      } },
    ]);
    const tailPatchOffset = (await stat(tailPatch)).size;
    await writeRows(tailPatch, [
      event('patch_apply_end', 'turn', { call_id: 'tail-patch', success: true, changes: {
        'planned.md': { type: 'add', content: 'Planned' },
        'extra.md': { type: 'add', content: 'Extra' },
      } }),
    ]);
    await writeRows(rollouts.get('wire-patch')!, [
      event('task_started', 'turn'),
      { type: 'response_item', payload: {
        type: 'custom_tool_call', call_id: 'patch', name: 'apply_patch',
        input: '*** Begin Patch\n*** Add File: a.md\n+A\n*** Add File: b.md\n+B\n*** End Patch',
      } },
      { type: 'response_item', payload: {
        type: 'custom_tool_call_output', call_id: 'patch', output: 'Created a.md and b.md.',
      } },
      { type: 'response_item', payload: {
        type: 'custom_tool_call', call_id: 'failed-patch', name: 'apply_patch',
        input: '*** Begin Patch\n*** Add File: c.md\n+C\n*** Add File: d.md\n+D\n*** End Patch',
      } },
      event('patch_apply_end', 'turn', {
        call_id: 'failed-patch', success: false, stdout: '', stderr: 'Patch rejected.',
      }),
      { type: 'response_item', payload: {
        type: 'custom_tool_call_output', call_id: 'failed-patch', output: '{}',
      } },
      { type: 'response_item', payload: {
        type: 'custom_tool_call', call_id: 'canonical-patch', name: 'apply_patch',
        input: '*** Begin Patch\n*** Add File: e.md\n+E\n*** End Patch',
      } },
      event('item_completed', 'turn', {
        item: { type: 'FileChange', id: 'canonical-patch', status: 'failed', changes: {
          'e.md': { type: 'add', content: 'E' },
        } },
      }),
      { type: 'response_item', payload: {
        type: 'custom_tool_call_output', call_id: 'canonical-patch', output: '{}',
      } },
      { type: 'response_item', payload: {
        type: 'custom_tool_call', call_id: 'partial-success', name: 'apply_patch',
        input: '*** Begin Patch\n*** Add File: planned.md\n+Planned\n*** Add File: skipped.md\n+Skipped\n*** End Patch',
      } },
      event('patch_apply_end', 'turn', {
        call_id: 'partial-success', success: true, changes: {
          'planned.md': { type: 'add', content: '-Applied' },
          'extra.md': { type: 'add', content: 'Also applied' },
        },
      }),
      toolOutput('partial-success', '{}'),
      { type: 'response_item', payload: {
        type: 'custom_tool_call', call_id: 'wrapper', name: 'exec',
        input: `await tools.shell_command({ command: "ls" }); await tools.apply_patch(${JSON.stringify(execPatchInput)});`,
      } },
      event('patch_apply_end', 'other-turn', { call_id: 'exec-89c13ef5-d8aa-44d5-a261-c43f584a998f', success: false, stderr: 'Wrong turn.' }),
      event('patch_apply_end', 'turn', { call_id: 'exec-32d3855f-b93c-4435-ae5e-8c5adc751876', success: false, stderr: 'Wrapped patch rejected.' }),
      { type: 'response_item', payload: {
        type: 'custom_tool_call_output', call_id: 'wrapper', output: 'Wrapper output.',
      } },
      { type: 'response_item', payload: {
        type: 'custom_tool_call', call_id: 'multi-wrapper', name: 'exec',
        input: ['first', 'second'].map((name) =>
          `await tools.apply_patch(${JSON.stringify(`*** Begin Patch\n*** Add File: ${name}.md\n+x\n*** End Patch`)});`)
          .join(' '),
      } },
      event('patch_apply_end', 'turn', {
        call_id: 'exec-60f075d0-467e-436f-ab83-5274f08c6982', success: false, stderr: 'Second patch failed.',
        changes: { [path.join(workspace, 'second.md')]: { type: 'add', content: 'x' } },
      }),
      event('patch_apply_end', 'turn', {
        call_id: 'exec-9d6574f7-8b9f-4af3-b9af-01d72026ca36', success: true, changes: {},
      }),
      toolCall('log-after-patch', 'read_log'),
      toolOutput('log-after-patch', 'One log result.'),
    ]);
    await writeRows(rollouts.get('tools')!, [
      event('task_started', 'turn'),
      toolCall('wire-first', 'shell_command'),
      toolOutput('wire-first', 'Early output'),
      completedCommand('wire-first'),
      completedCommand('canonical-first'),
      toolCall('canonical-first', 'shell_command'),
      toolOutput('canonical-first', 'Late output'),
      { type: 'response_item', payload: {
        type: 'function_call', call_id: 'command-wire-first', name: 'shell_command', arguments: '{"command":"ls"}',
      } },
      completedCommand('command-wire-first', 'Canonical output'),
      completedCommand('command-canonical-first', 'Canonical output'),
      { type: 'response_item', payload: {
        type: 'function_call', call_id: 'command-canonical-first', name: 'shell_command', arguments: '{"command":"pwd"}',
      } },
      event('item_completed', 'turn', { item: {
        type: 'CommandExecution', id: 'command-argv', status: 'completed',
        command: ['printf', '%s', 'a b', '', "it's"], exit_code: 0,
      } }),
      event('item_completed', 'turn', { item: {
        type: 'CommandExecution', id: 'command-string', status: 'completed',
        command: 'printf "%s" "a b"', exit_code: 0,
      } }),
      toolCall('canonical-clear', 'shell_command'),
      completedCommand('canonical-clear', ''),
      toolOutput('canonical-clear', 'Should not overwrite'),
      toolCall('log', 'read_log'),
      toolOutput('log', 'Exit code: 7\nFrom the log'),
      toolCall('shell', 'shell_command'),
      toolOutput('shell', 'Exit code: 7\nFrom the shell'),
      event('item_completed', 'turn', {
        item: { type: 'McpToolCall', id: 'structured-error', tool: 'query', status: 'failed',
          error: { message: 'Server returned an error.' } },
      }),
      failedMcpCall('mcp-canonical-first', 'Server returned an error.'),
      { type: 'response_item', payload: {
        type: 'function_call', call_id: 'mcp-canonical-first', name: mcpCallName, arguments: '{"query":"docs"}',
      } },
      toolOutput('mcp-canonical-first', 'Wire returned normally.'),
      toolCall('mcp-empty-error', mcpCallName),
      failedMcpCall('mcp-empty-error'),
      toolOutput('mcp-empty-error', 'Additional error details.'),
      { type: 'response_item', payload: {
        type: 'function_call', call_id: 'mcp-wire-first', name: mcpCallName, arguments: '{"query":"api"}',
      } },
      toolOutput('mcp-wire-first', 'Earlier error details.'),
      failedMcpCall('mcp-wire-first'),
      toolCall('mcp-wire-only', mcpCallName),
      toolOutput('mcp-wire-only', 'Wire-only response.'),
    ]);
    const wireOutputRollout = rollouts.get('wire-output-turn')!;
    await writeRows(wireOutputRollout, [toolCall('output-turn', 'shell_command')]);
    const wireOutputOffset = (await stat(wireOutputRollout)).size;
    await writeRows(wireOutputRollout, [
      toolOutput('output-turn', 'Exit code: 0\nCurrent result', 'turn'),
      toolOutput('output-turn', 'Exit code: 7\nWrong turn', 'old-turn'),
    ]);
    await writeRows(rollouts.get('checkpointed-tool-output')!, [
      event('task_started', 'turn'),
      toolCall('projected-no-output', 'shell_command'),
      toolOutput('projected-no-output', 'Permission denied', 'turn'),
      toolCall('projected-empty-output', 'shell_command'),
      toolOutput('projected-empty-output', 'Keep the explicit empty output', 'turn'),
    ]);
    const manyFiles = Array.from({ length: 210 }, (_, index) => `file-${index}.md`);
    const patchFiles = [...manyFiles, 'wire-only.md'];
    await writeRows(rollouts.get('large-change')!, [
      event('task_started', 'turn'),
      { type: 'response_item', timestamp: '2026-07-07T12:00:05.000Z', payload: {
        type: 'custom_tool_call', call_id: 'large-patch', name: 'apply_patch',
        input: ['*** Begin Patch', ...patchFiles.flatMap((file) => [`*** Add File: ${file}`, '+Example']),
          '*** End Patch'].join('\n'),
      } },
      { type: 'response_item', payload: {
        type: 'custom_tool_call_output', call_id: 'large-patch', output: 'Applied the patch.',
      } },
    ]);
    const phaseRollout = rollouts.get('phase-wire')!;
    await writeRows(phaseRollout, [event('task_started', 'turn'), toolCall('owned-shell', 'shell_command')]);
    await writeRows(rollouts.get('missing-final-item')!, [
      event('task_started', 'turn'),
      wireMessage('commentary-copy', answer, 'turn'),
      { type: 'response_item', payload: {
        type: 'message', role: 'assistant', phase: 'final_answer', turn_id: 'turn',
        content: [{ type: 'output_text', text: answer }],
      } },
      event('task_complete', 'turn'),
    ]);
    const abortRollout = rollouts.get('legacy-abort')!;
    await writeRows(abortRollout, [event('task_started', 'turn'), event('turn_aborted', 'old-turn')]);
    const partialRollout = rollouts.get('partial')!;
    const partialCanonical = event('item_completed', 'turn', {
      item: { type: 'FileChange', id: 'partial', status: 'completed', changes: {
        'a.md': { type: 'add', content: 'Recovered\n' },
        'z.md': { type: 'add', content: 'Recorded\n' },
      } },
    });
    await writeRows(partialRollout, [partialCanonical, canonicalPatch('empty')]);

    const db = openNativeHistoryDatabase(home);
    try {
      db.exec('ALTER TABLE thread_turns ADD COLUMN final_agent_item_id TEXT');
      const insert = db.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)');
      const item = (thread: string, id: string, ordinal: number, payload: { type: string } & Record<string, unknown>) =>
        insert.run(thread, 'turn', id, ordinal, 1783425602000 + ordinal,
          JSON.stringify({ ...payload, id }), payload.type);
      const turn = db.prepare('INSERT INTO thread_turns VALUES (?, ?, ?, ?, ?, ?)');
      for (const [index, child] of children.entries()) {
        if (child === 'wire-patch' || child === 'spawn-model') continue;
        item('parent', `spawn-${child}`, index, { type: 'subAgentActivity', kind: 'started', agentThreadId: child,
          model: child === 'tail-patch' ? 'projected-model' : undefined });
        if (child === 'legacy-abort') continue;
        turn.run(child, 'turn', 0, ['running', 'progress', 'split', 'legacy-suffix', 'explicit-suffix', 'unphased-suffix', 'phase-wire', 'anchored-shells'].includes(child) ? 'inProgress' : 'completed',
          null, ['distinct', 'split', 'missing-final-item'].includes(child) ? 'answer' : null);
        if (!['patch', 'patch-entries', 'legacy-suffix', 'tail', 'tools', 'anchored-shells', 'missing-final-item', 'projected-mcp', 'wire-output-turn',
          'checkpointed-tool-output', 'large-change'].includes(child)) {
          item(child, 'progress', 3, { type: 'agentMessage', text: answer });
        }
      }
      for (let index = 1; index < 200; index += 1) {
        item('split', `progress-${index}`, index + 3, { type: 'agentMessage', text: `Progress ${index}.` });
        item('tail', `tail-${index}`, index + 3, { type: 'agentMessage', text: `Dated ${index}.` });
      }
      item('split', 'answer', 204, { type: 'agentMessage', text: answer, phase: 'final_answer' });
      item('patch', 'malformed', 1, { type: 'fileChange', changes: {} });
      item('patch', 'empty', 2, { type: 'fileChange', changes: [] });
      item('patch-entries', 'missing-diff', 1, { type: 'fileChange', changes: [{ path: 'notes.md', kind: 'update' }] });
      item('patch-entries', 'invalid-diff', 2, { type: 'fileChange', changes: [{ path: 'notes.md', kind: 'update', diff: 7 }] });
      item('patch-entries', 'empty-diff', 3, { type: 'fileChange', changes: [{ path: 'notes.md', kind: 'update', diff: '' }] });
      item('legacy-suffix', 'matching-commentary', 1, { type: 'agentMessage', phase: 'commentary', text: answer });
      item('legacy-suffix', 'unphased-answer', 2, { type: 'agentMessage', text: answer });
      const shellCases = [
        'terminal-shell', 'background-shell', 'unanchored-shell', 'unrelated-shell',
        'omitted-shell', 'clear-shell', 'supplied-shell', 'unanchored-empty-shell', 'anchored-empty-shell',
      ];
      for (const [index, name] of shellCases.entries()) {
        item('anchored-shells', name, index + 1, {
          type: 'commandExecution', command: 'echo partial', status: 'inProgress',
          aggregatedOutput: name.endsWith('-empty-shell') ? undefined : 'Partial output',
        });
      }
      item('wire-output-turn', 'output-turn', 4, {
        type: 'commandExecution', command: 'ls', status: 'inProgress', aggregatedOutput: 'Partial output',
      });
      item('checkpointed-tool-output', 'projected-no-output', 1, {
        type: 'commandExecution', command: 'cat denied.txt', status: 'failed', exitCode: 7,
      });
      item('checkpointed-tool-output', 'projected-empty-output', 2, {
        type: 'commandExecution', command: 'true', status: 'completed', exitCode: 0, aggregatedOutput: '',
      });
      item('tail-patch', 'tail-patch', 0, {
        type: 'fileChange', status: 'inProgress', changes: [{ path: 'planned.md', kind: 'add', diff: 'Planned' }],
      });
      for (let index = 1; index <= 201; index += 1) {
        item('tail-patch', `later-${index}`, index, { type: 'agentMessage', text: `Later row ${index}` });
      }
      item('large-change', 'large-patch', 1, {
        type: 'fileChange', status: 'completed',
        changes: manyFiles.map((file) => ({ path: path.join(workspace, file), kind: 'add', diff: 'Example\n' })),
      });
      item('phase-wire', 'owned-shell', 4, {
        type: 'commandExecution', command: 'ls', status: 'inProgress', aggregatedOutput: 'Partial output',
      });
      item('wire-patch', 'partial-success', 1, {
        type: 'fileChange', status: 'inProgress', changes: [
          { path: 'planned.md', kind: 'add', diff: 'Planned' },
          { path: 'skipped.md', kind: 'add', diff: 'Skipped' },
        ],
      });
      item('tail', 'tail-final', 204, { type: 'agentMessage', text: 'Dated 200.' });
      db.prepare("UPDATE thread_items SET created_at_ms = ? WHERE thread_id = 'tail' AND item_id = 'tail-1'")
        .run(Date.parse('2026-07-07T12:00:01.500Z'));
      item('partial', 'partial', 1, { type: 'fileChange', status: 'completed', changes: [
        { path: 'z.md', kind: 'add', diff: 'Recorded\n' },
        { path: 'a.md' },
      ] });
      item('partial', 'empty', 2, { type: 'fileChange', changes: [] });
      for (const [index, id] of ['mcp-projected-body', 'mcp-canonical-body'].entries()) {
        item('projected-mcp', id, index + 1, {
          type: 'mcpToolCall', server: 'test', tool: 'query', status: 'completed',
          arguments: { query: 'projected' }, result: { text: 'Projected response.' },
        });
      }
      const checkpoint = db.prepare('INSERT INTO thread_history_projection_state VALUES (?, ?)');
      checkpoint.run('wire-output-turn', wireOutputOffset);
      checkpoint.run('tail-patch', tailPatchOffset);
      checkpoint.run('projected-mcp', projectedMcpOffset);
      for (const child of ['split', 'legacy-suffix', 'explicit-suffix', 'unphased-suffix', 'tail', 'phase-wire',
        'patch', 'patch-entries', 'checkpointed-tool-output', 'large-change']) {
        checkpoint.run(child, (await stat(rollouts.get(child)!)).size);
      }
    } finally {
      db.close();
    }

    await withIsolatedDatabase(async () => {
      sessionsDb.createSession('parent', 'codex', workspace, 'parent', undefined, undefined, parent);
      const readTask = async (id: string) => (await new CodexSessionsProvider().fetchHistory('parent'))
        .messages.find((message) => message.subagent?.id === id);
      await t.test('restores a durable spawn model and lets the child turn model take precedence', async () => {
        assert.equal((await readTask('spawn-model'))?.subagent?.model, 'spawn-model');
        await writeRows(rollouts.get('spawn-model')!, [
          { type: 'turn_context', payload: { turn_id: 'turn', model: 'child-model' } },
        ]);
        assert.equal((await readTask('spawn-model'))?.subagent?.model, 'child-model');
      });
      await t.test('reconciles a suffix patch report when its projected files are outside the tail', async () => {
        const task = await readTask('tail-patch');
        assert.equal(task?.subagent?.activityCount, 204);
        assert.equal(task?.subagent?.model, 'projected-model');
        const writes = task?.subagentTools?.filter((row) => row.toolName === 'Write');
        assert.deepEqual(writes?.map((row) => row.toolInput), [{ file_path: 'extra.md', content: 'Extra' }]);
      });
      await t.test('keeps synthetic exec patch failures separate from wrapper output', async () => {
        const task = await readTask('wire-patch');
        const wrapped = task?.subagentTools?.filter((row) => row.toolId === 'wrapper');
        assert.deepEqual(wrapped?.map((row) => [row.toolName, row.toolResult]), [
          ['Bash', { content: 'Wrapper output.', isError: false }],
          ['Write', { content: 'Wrapped patch rejected.', isError: true }],
          ['Write', { content: 'Wrapped patch rejected.', isError: true }],
        ]);
      });
      await t.test('keeps groups separate when one exec makes several patches', async () => {
        const task = await readTask('wire-patch');
        const rows = task?.subagentTools?.filter((row) => row.toolId === 'multi-wrapper');
        assert.deepEqual(rows?.map((row) => [(row.toolInput as { file_path: string }).file_path, row.toolResult]), [
          ['first.md', { content: '', isError: false }],
          ['second.md', { content: 'Second patch failed.', isError: true }],
        ]);
      });
      await t.test('uses terminal events for the known running turn without a checkpoint', async () => {
        assert.equal((await readTask('running'))?.subagent?.status, 'running');
        await writeRows(runningRollout, [
          event('item_completed', 'turn', {
            item: { type: 'CommandExecution', id: 'known-command', command: 'ls', status: 'completed', aggregated_output: 'notes.md' },
          }),
          event('task_complete', 'turn', { last_agent_message: 'Finished.' }),
        ]);
        const completed = await readTask('running');
        assert.equal(completed?.subagent?.status, 'completed');
        assert.deepEqual(completed?.toolResult, { content: 'Finished.', isError: false });
        assert.equal(completed?.subagent?.activityCount, 2);
        assert.deepEqual(completed?.subagentTools?.filter((row) => row.kind === 'tool').map((row) => row.toolId), ['known-command']);
        await writeRows(runningRollout, [
          event('task_started', 'resumed'),
          event('task_complete', 'turn', { last_agent_message: 'Late answer.' }),
        ]);
        const resumed = await readTask('running');
        assert.equal(resumed?.subagent?.status, 'running');
        assert.equal(resumed?.toolResult, undefined);
        await writeFile(runningRollout, '');
        await writeRows(runningRollout, [
          event('item_completed', 'turn', { item: canonicalAnswer }),
          event('task_complete', 'turn'),
        ]);
        const withoutText = await readTask('running');
        assert.deepEqual(withoutText?.toolResult, { content: answer, isError: false });
        assert.equal(withoutText?.subagent?.activityCount, 1);
      });
      await t.test('adds anchored rollout progress once without a checkpoint', async () => {
        const task = await readTask('progress');
        assert.equal(task?.subagent?.status, 'running');
        assert.equal(task?.subagent?.activityCount, 3);
        assert.deepEqual(task?.subagentTools?.map((row) => row.content), [
          answer, 'Checking the result.', 'One more step.',
        ]);
      });
      await t.test('recovers partial patches without a checkpoint and keeps the projected file if recovery is unavailable', async () => {
        const files = (task: Awaited<ReturnType<typeof readTask>>) => task?.subagentTools
          ?.filter((row) => row.toolName === 'Write')
          .map((row) => row.toolInput as { file_path: string; content: string })
          .sort((first, second) => first.file_path.localeCompare(second.file_path));
        for (const withCheckpoint of [false, true]) {
          const task = await readTask('partial');
          assert.equal(task?.subagent?.activityCount, 3);
          assert.deepEqual(files(task), [
            { file_path: 'a.md', content: 'Recovered\n' },
            { file_path: 'z.md', content: 'Recorded\n' },
          ]);
          if (!withCheckpoint) {
            const size = (await stat(partialRollout)).size;
            const checkpointDb = new Database(path.join(home, '.codex', 'thread_history_1.sqlite'));
            try {
              checkpointDb.prepare('INSERT INTO thread_history_projection_state VALUES (?, ?)').run('partial', size);
            } finally {
              checkpointDb.close();
            }
          }
        }
        await writeFile(partialRollout, '');
        const withoutCanonical = await readTask('partial');
        assert.equal(withoutCanonical?.subagent?.activityCount, 2);
        assert.deepEqual(files(withoutCanonical), [{ file_path: 'z.md', content: 'Recorded\n' }]);

        await writeRows(partialRollout, [event('item_completed', 'turn', {
          item: { type: 'FileChange', id: 'partial', status: 'completed', changes: {
            'a.md': { type: 'add', content: 'Recovered\n' },
          } },
        })]);
        // Give the recovered durable item a valid checkpoint in this fixture.
        const recoveredBytes = (await stat(partialRollout)).size;
        const recoveredDb = new Database(path.join(home, '.codex', 'thread_history_1.sqlite'));
        try {
          recoveredDb.prepare('UPDATE thread_history_projection_state SET next_rollout_byte_offset = ? WHERE thread_id = ?')
            .run(recoveredBytes, 'partial');
        } finally {
          recoveredDb.close();
        }
        const withPartialCanonical = await readTask('partial');
        assert.deepEqual(files(withPartialCanonical), [
          { file_path: 'a.md', content: 'Recovered\n' },
          { file_path: 'z.md', content: 'Recorded\n' },
        ]);
        const fileIds = withPartialCanonical?.subagentTools?.filter((row) => row.toolName === 'Write')
          .map((row) => row.toolId);
        assert.equal(new Set(fileIds).size, 2);
      });
      await t.test('preserves a distinct progress item with the same text as the final item', async () => {
        const task = await readTask('distinct');
        assert.deepEqual(task?.toolResult, { content: answer, isError: false });
        assert.equal(task?.subagent?.activityCount, 1);
        assert.deepEqual(task?.subagentTools?.map((row) => row.content), [answer]);
      });
      await t.test('promotes an already projected final item after the later terminal event', async () => {
        assert.equal((await readTask('split'))?.subagent?.status, 'running');
        await writeRows(splitRollout, [event('task_complete', 'turn')]);
        const task = await readTask('split');
        assert.equal(task?.subagent?.status, 'completed');
        assert.deepEqual(task?.toolResult, { content: answer, isError: false });
        assert.equal(task?.subagent?.activityCount, 200);
        assert.equal(task?.subagentTools?.length, 200);
        assert.equal(task?.subagentTools?.[0].content, answer);
        assert.equal(task?.subagentTools?.at(-1)?.content, 'Progress 199.');
        await writeRows(splitRollout, [event('task_complete', 'turn', { last_agent_message: answer })]);
        const withText = await readTask('split');
        assert.deepEqual(withText?.toolResult, task?.toolResult);
        assert.equal(withText?.subagent?.activityCount, 200);
      });
      await t.test('removes an ID-less answer copy alongside the exact projected final item', async () => {
        await writeRows(splitRollout, [
          { type: 'response_item', payload: {
            type: 'message', role: 'assistant', phase: 'final_answer', turn_id: 'turn',
            content: [{ type: 'output_text', text: answer }],
          } },
          event('task_complete', 'turn', { last_agent_message: answer }),
        ]);
        const task = await readTask('split');
        assert.deepEqual(task?.toolResult, { content: answer, isError: false });
        assert.equal(task?.subagent?.activityCount, 200);
        assert.equal(task?.subagentTools?.[0].content, answer);
        assert.equal(task?.subagentTools?.at(-1)?.content, 'Progress 199.');
      });
      await t.test('removes an unphased projected answer after suffix completion and keeps matching commentary', async () => {
        const file = rollouts.get('legacy-suffix')!;
        await writeRows(file, [event('task_complete', 'turn', { last_agent_message: answer })]);
        const task = await readTask('legacy-suffix');
        assert.equal(task?.subagent?.status, 'completed');
        assert.deepEqual(task?.toolResult, { content: answer, isError: false });
        assert.equal(task?.subagent?.activityCount, 1);
        assert.deepEqual(task?.subagentTools?.map((row) => [row.content, row.timestamp]), [
          [answer, new Date(1783425602001).toISOString()],
        ]);

        const db = new Database(path.join(home, '.codex', 'thread_history_1.sqlite'));
        try {
          db.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)').run(
            'legacy-suffix', 'turn', 'later-progress', 3, 1783425602003, JSON.stringify({
              type: 'agentMessage', id: 'later-progress', text: 'Checking again.',
            }), 'agentMessage',
          );
        } finally {
          db.close();
        }
        const withLaterProgress = await readTask('legacy-suffix');
        assert.deepEqual(withLaterProgress?.toolResult, { content: answer, isError: false });
        assert.equal(withLaterProgress?.subagent?.activityCount, 3);
        assert.deepEqual(withLaterProgress?.subagentTools?.map((row) => row.content), [answer, answer, 'Checking again.']);
      });
      await t.test('keeps same-text progress when an ID-less rollout final answer is explicit', async () => {
        await writeRows(rollouts.get('explicit-suffix')!, [
          { type: 'response_item', payload: {
            type: 'message', role: 'assistant', phase: 'final_answer', turn_id: 'turn',
            content: [{ type: 'output_text', text: answer }],
          } },
          event('task_complete', 'turn', { last_agent_message: answer }),
        ]);
        const task = await readTask('explicit-suffix');
        assert.deepEqual(task?.toolResult, { content: answer, isError: false });
        assert.equal(task?.subagent?.activityCount, 1);
        assert.deepEqual(task?.subagentTools?.map((row) => row.content), [answer]);
      });
      await t.test('keeps projected progress when a separate unphased final row is consumed', async () => {
        await writeRows(rollouts.get('unphased-suffix')!, [
          { type: 'response_item', payload: {
            type: 'message', role: 'assistant', turn_id: 'turn',
            content: [{ type: 'output_text', text: answer }],
          } },
          event('task_complete', 'turn', { last_agent_message: answer }),
        ]);
        const task = await readTask('unphased-suffix');
        assert.deepEqual(task?.toolResult, { content: answer, isError: false });
        assert.equal(task?.subagent?.activityCount, 1);
        assert.deepEqual(task?.subagentTools?.map((row) => row.content), [answer]);
      });
      await t.test('matches explicit output turns to a projected command with no wire call turn', async () => {
        const task = await readTask('wire-output-turn');
        assert.deepEqual(task?.subagentTools?.find((row) => row.toolId === 'output-turn')?.toolResult,
          { content: 'Current result', isError: false });
      });
      await t.test('fills a missing projected command body and preserves terminal status and explicit emptiness', async () => {
        const task = await readTask('checkpointed-tool-output');
        const result = (id: string) => task?.subagentTools?.find((row) => row.toolId === id)?.toolResult;
        assert.deepEqual(result('projected-no-output'), { content: 'Permission denied', isError: true });
        assert.deepEqual(result('projected-empty-output'), { content: '', isError: false });
      });
      await t.test('retains only the unseen wire file beside a checkpointed patch larger than the display tail', async () => {
        const task = await readTask('large-change');
        const files = task?.subagentTools?.map((row) => (row.toolInput as { file_path: string }).file_path);
        assert.equal(task?.subagent?.activityCount, patchFiles.length);
        assert.equal(files?.length, 200);
        assert.equal(new Set(files).size, 200);
        assert.ok(files?.includes('wire-only.md'));
      });
      await t.test('keeps the newest dated rows when an undated prefix tool precedes an older dated tool', async () => {
        const task = await readTask('tail');
        assert.equal(task?.subagent?.activityCount, 202);
        assert.deepEqual(task?.subagentTools?.map((row) => row.content),
          Array.from({ length: 200 }, (_, index) => `Dated ${index + 1}.`));
      });
      await t.test('preserves non-shell output and reads Bash and structured errors', async () => {
        const task = await readTask('tools');
        const result = (id: string) => task?.subagentTools?.find((row) => row.toolId === id)?.toolResult;
        assert.deepEqual(result('log'), { content: 'Exit code: 7\nFrom the log', isError: false });
        assert.deepEqual(result('shell'), { content: 'From the shell', isError: true });
        assert.deepEqual(result('structured-error'), { content: 'Server returned an error.', isError: true });
        assert.deepEqual(result('wire-first'), { content: 'Early output', isError: false });
        assert.deepEqual(result('canonical-first'), { content: 'Late output', isError: false });
        assert.deepEqual(result('canonical-clear'), { content: '', isError: false });
      });
      await t.test('merges MCP wire responses without clearing canonical failures', async () => {
        const task = await readTask('tools');
        const results = (id: string) => task?.subagentTools
          ?.filter((row) => row.toolId === id).map((row) => row.toolResult);
        assert.deepEqual(results('mcp-canonical-first'), [{ content: 'Server returned an error.', isError: true }]);
        assert.deepEqual(results('mcp-empty-error'), [{ content: 'Additional error details.', isError: true }]);
        assert.deepEqual(results('mcp-wire-first'), [{ content: 'Earlier error details.', isError: true }]);
        assert.deepEqual(results('mcp-wire-only'), [{ content: 'Wire-only response.', isError: false }]);
        assert.equal(task?.subagentTools?.find((row) => row.toolId === 'mcp-canonical-first')?.toolInput, '{"query":"docs"}');
        assert.equal(task?.subagentTools?.find((row) => row.toolId === 'mcp-wire-first')?.toolInput, '{"query":"api"}');
      });
      await t.test('applies the wire patch result to each changed file', async () => {
        const task = await readTask('wire-patch');
        const rows = task?.subagentTools?.filter((row) => row.toolId === 'patch');
        assert.deepEqual(rows?.map((row) => (row.toolInput as { file_path: string }).file_path), ['a.md', 'b.md']);
        assert.deepEqual(rows?.map((row) => row.toolResult), [
          { content: 'Created a.md and b.md.', isError: false },
          { content: 'Created a.md and b.md.', isError: false },
        ]);
        assert.deepEqual(task?.subagentTools?.filter((row) => row.toolId === 'log-after-patch')
          .map((row) => row.toolResult), [{ content: 'One log result.', isError: false }]);
      });
      await t.test('keeps the recorded failure on every child patch row after bare wire output', async () => {
        const task = await readTask('wire-patch');
        const rows = task?.subagentTools?.filter((row) => row.toolId === 'failed-patch');
        assert.deepEqual(rows?.map((row) => (row.toolInput as { file_path: string }).file_path), ['c.md', 'd.md']);
        assert.deepEqual(rows?.map((row) => row.toolResult), [
          { content: 'Patch rejected.', isError: true },
          { content: 'Patch rejected.', isError: true },
        ]);
        const canonical = task?.subagentTools?.find((row) => row.toolId === 'canonical-patch_0');
        assert.equal(canonical?.toolResult?.isError, true);
        assert.equal(canonical?.toolResult?.content, undefined);
      });
      await t.test('renders the recorded child patch files and applied contents', async () => {
        const task = await readTask('wire-patch');
        const rows = task?.subagentTools?.filter((row) => {
          const input = row.toolInput as { file_path?: string } | undefined;
          return ['planned.md', 'extra.md', 'skipped.md'].includes(input?.file_path ?? '');
        }).sort((left, right) => {
          const leftInput = left.toolInput as { file_path: string };
          const rightInput = right.toolInput as { file_path: string };
          return leftInput.file_path.localeCompare(rightInput.file_path);
        });
        assert.deepEqual(rows?.map((row) => row.toolInput), [
          { file_path: 'extra.md', content: 'Also applied' },
          { file_path: 'planned.md', content: '-Applied' },
        ]);
        assert.ok(rows?.every((row) => row.toolResult?.isError === false));
      });
      await t.test('uses canonical MCP arguments and error details with projected fallbacks', async () => {
        const task = await readTask('projected-mcp');
        assert.deepEqual(task?.subagentTools?.filter((row) => row.toolId?.startsWith('mcp-'))
          .map((row) => [row.toolId, row.toolInput, row.toolResult]), [
          ['mcp-projected-body', { query: 'projected' }, { content: '{"text":"Projected response."}', isError: true }],
          ['mcp-canonical-body', { query: 'canonical' }, { content: 'Canonical failure.', isError: true }],
        ]);
      });
      await t.test('keeps both wire commands when canonical completions omit them', async () => {
        const task = await readTask('tools');
        for (const [id, command] of [['command-wire-first', 'ls'], ['command-canonical-first', 'pwd']]) {
          const rows = task?.subagentTools?.filter((row) => row.toolId === id);
          assert.deepEqual(rows?.map((row) => row.toolInput), [{ command }]);
          assert.deepEqual(rows?.[0].toolResult, { content: 'Canonical output', isError: false });
        }
        assert.deepEqual(task?.subagentTools?.find((row) => row.toolId === 'command-argv')?.toolInput,
          { command: 'printf %s "a b" "" "it\'s"' });
        assert.deepEqual(task?.subagentTools?.find((row) => row.toolId === 'command-string')?.toolInput,
          { command: 'printf "%s" "a b"' });
      });
      await t.test('recovers an explicitly final wire message when the final item is missing', async () => {
        const task = await readTask('missing-final-item');
        assert.deepEqual(task?.toolResult, { content: answer, isError: false });
        assert.deepEqual(task?.subagentTools?.map((row) => row.content), [answer]);

        const file = rollouts.get('missing-final-item')!;
        const db = new Database(path.join(home, '.codex', 'thread_history_1.sqlite'));
        try {
          db.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)').run(
            'missing-final-item', 'turn', 'projected-commentary', 1, 1783425602001, JSON.stringify({
              type: 'agentMessage', id: 'projected-commentary', text: 'Projected commentary.', phase: 'commentary',
            }), 'agentMessage',
          );
          db.prepare('INSERT INTO thread_history_projection_state VALUES (?, ?)')
            .run('missing-final-item', (await stat(file)).size);
        } finally {
          db.close();
        }
        const checkpointed = await readTask('missing-final-item');
        assert.deepEqual(checkpointed?.toolResult, { content: answer, isError: false });
        assert.deepEqual(checkpointed?.subagentTools?.map((row) => row.content), ['Projected commentary.']);
      });
      await t.test('stops the active legacy child after an abort without a turn ID', async () => {
        assert.equal((await readTask('legacy-abort'))?.subagent?.status, 'running');
        await writeRows(abortRollout, [{ type: 'event_msg', payload: { type: 'turn_aborted' } }]);
        assert.equal((await readTask('legacy-abort'))?.subagent?.status, 'stopped');
      });
      await t.test('excludes unanchored wire-only activity from an incomplete projection', async () => {
        const task = await readTask('anchored-shells');
        assert.ok(!task?.subagentTools?.some((row) => row.toolId === 'unowned-tool'));
        assert.ok(task?.subagentTools?.some((row) => row.toolId === 'terminal-shell'));
      });
      await t.test('retains a wire final-answer marker when canonical phase is omitted', async () => {
        await writeRows(phaseRollout, [
          { type: 'response_item', payload: {
            type: 'message', id: 'phase-answer', role: 'assistant', phase: 'final_answer',
            content: [{ type: 'output_text', text: answer }],
          } },
          event('item_completed', 'turn', { item: {
            type: 'AgentMessage', id: 'phase-answer', content: [{ text: answer }],
          } }),
          event('task_complete', 'turn', { last_agent_message: answer }),
        ]);
        const task = await readTask('phase-wire');
        assert.deepEqual(task?.toolResult, { content: answer, isError: false });
        assert.deepEqual(task?.subagentTools?.filter((row) => row.kind === 'text').map((row) => [row.content, row.timestamp]),
          [[answer, new Date(1783425602003).toISOString()]]);
      });
      await t.test('ignores a later result explicitly assigned to another turn after a checkpoint', async () => {
        await writeRows(phaseRollout, [
          toolOutput('owned-shell', 'Exit code: 7\nCorrect failure', 'turn'),
          toolOutput('owned-shell', 'Exit code: 0\nWrong result', 'old-turn'),
        ]);
        const task = await readTask('phase-wire');
        assert.deepEqual(task?.subagentTools?.find((row) => row.toolId === 'owned-shell')?.toolResult,
          { content: 'Correct failure', isError: true });
      });
      await t.test('advances partial Bash output only for an anchored terminal wire result', async () => {
        const task = await readTask('anchored-shells');
        assert.equal(task?.subagent?.status, 'completed');
        const result = (id: string) => task?.subagentTools?.find((row) => row.toolId === id)?.toolResult;
        assert.deepEqual(result('terminal-shell'), { content: 'Terminal failure', isError: true });
        for (const id of ['background-shell', 'unanchored-shell', 'unrelated-shell']) {
          assert.deepEqual(result(id), { content: 'Partial output', isError: false });
        }
      });
      await t.test('requires an anchored exit when projected Bash output is empty', async () => {
        const task = await readTask('anchored-shells');
        const result = (id: string) => task?.subagentTools?.find((row) => row.toolId === id)?.toolResult;
        assert.equal(result('unanchored-empty-shell'), null);
        assert.deepEqual(result('anchored-empty-shell'), { content: 'Terminal failure', isError: true });
      });
      await t.test('preserves projected command output when the canonical completion omits it', async () => {
        const task = await readTask('anchored-shells');
        const result = (id: string) => task?.subagentTools?.find((row) => row.toolId === id)?.toolResult;
        assert.deepEqual(result('omitted-shell'), { content: 'Partial output', isError: true });
        assert.deepEqual(result('clear-shell'), { content: '', isError: false });
        assert.deepEqual(result('supplied-shell'), { content: 'Fresh data', isError: false });
      });
      await t.test('recovers a malformed projected patch and keeps a valid empty patch empty', async () => {
        const task = await readTask('patch');
        assert.equal(task?.subagent?.activityCount, 1);
        const writes = task?.subagentTools?.filter((row) => row.toolName === 'Write');
        assert.deepEqual(writes?.map((row) => [row.toolId, row.toolInput]),
          [['malformed_0', { file_path: 'notes.md', content: '- task\n' }]]);
        const badEntry = await readTask('patch-entries');
        assert.equal(badEntry?.subagent?.activityCount, 3);
        const edits = new Map(badEntry?.subagentTools?.map((row) => [row.toolId, row.toolInput]));
        const recovered = { file_path: 'notes.md', old_string: 'before', new_string: 'after' };
        assert.deepEqual(edits.get('missing-diff_0'), recovered);
        assert.deepEqual(edits.get('invalid-diff_0'), recovered);
        assert.deepEqual(edits.get('empty-diff_0'), { file_path: 'notes.md', old_string: '', new_string: '' });
      });
      await t.test('keeps other child histories when one activity timestamp is invalid', async () => {
        const source = new Database(path.join(home, '.codex', 'thread_history_1.sqlite'));
        try {
          source.prepare("UPDATE thread_items SET created_at_ms = ? WHERE thread_id = 'tail' AND item_id = 'tail-final'")
            .run(8_640_000_000_000_001);
          source.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)').run(
            'missing-final-item', 'turn', 'answer', 2, 1783425602002, JSON.stringify({
              type: 'agentMessage', id: 'answer', text: 'From SQLite only.', phase: 'final_answer',
            }), 'agentMessage',
          );
        } finally {
          source.close();
        }
        await unlink(rollouts.get('missing-final-item')!);
        const projected = await readTask('missing-final-item');
        assert.deepEqual(projected?.toolResult, { content: 'From SQLite only.', isError: false });
        assert.equal(projected?.subagent?.status, 'completed');
        const tail = await readTask('tail');
        const retained = tail?.subagentTools?.find((row) => row.content === 'Dated 200.');
        assert.ok(retained);
        assert.equal(retained.timestamp, undefined);
      });
      await t.test('keeps wire commentary and a final answer beside an uncheckpointed activity row', async () => {
        const file = path.join(path.dirname(parent), 'rollout-2026-07-07T12-00-00-items-only.jsonl');
        await writeRows(parent, [{
          type: 'response_item',
          payload: { type: 'function_call', name: 'spawn_agent', call_id: 'spawn-items-only', arguments: '{}' },
        }, event('sub_agent_activity', 'parent-turn', {
          kind: 'started', event_id: 'spawn-items-only', agent_thread_id: 'items-only',
        })]);
        const wire = (text: string, phase: string) => ({
          type: 'response_item', payload: { type: 'message', role: 'assistant', phase,
            content: [{ type: 'output_text', text }] },
        });
        await writeRows(file, [
          event('task_started', 'turn'),
          wire('Wire progress.', 'commentary'),
          { type: 'response_item', payload: {
            type: 'function_call', call_id: 'bash', name: 'shell_command', arguments: '{"command":"true"}',
          } },
          wire('Wire answer.', 'final_answer'),
          event('task_complete', 'turn'),
        ]);
        const source = new Database(path.join(home, '.codex', 'thread_history_1.sqlite'));
        try {
          source.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)').run(
            'items-only', 'turn', 'bash', 1, 1783425602001,
            JSON.stringify({ id: 'bash', type: 'commandExecution', command: 'true', status: 'completed' }), 'commandExecution',
          );
        } finally {
          source.close();
        }

        const task = await readTask('items-only');
        assert.equal(task?.subagent?.status, 'completed');
        assert.deepEqual(task?.toolResult, { content: 'Wire answer.', isError: false });
        assert.ok(task?.subagentTools?.some((row) => row.toolName === 'Bash'));
        assert.deepEqual(task?.subagentTools?.filter((row) => row.kind === 'text').map((row) => row.content),
          ['Wire progress.']);

        const checkpointDb = new Database(path.join(home, '.codex', 'thread_history_1.sqlite'));
        try {
          checkpointDb.prepare('INSERT INTO thread_history_projection_state VALUES (?, ?)')
            .run('items-only', (await stat(file)).size);
        } finally {
          checkpointDb.close();
        }
        const checkpointed = await readTask('items-only');
        assert.equal(checkpointed?.subagent?.status, 'completed');
        assert.deepEqual(checkpointed?.toolResult, { content: 'Wire answer.', isError: false });
        assert.deepEqual(checkpointed?.subagentTools?.map((row) => row.toolName), ['Bash']);
        assert.equal(checkpointed?.subagent?.activityCount, 1);

        const answerDb = new Database(path.join(home, '.codex', 'thread_history_1.sqlite'));
        try {
          answerDb.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)').run(
            'items-only', 'turn', 'projected-answer', 2, 1783425602002,
            JSON.stringify({ id: 'projected-answer', type: 'agentMessage', text: 'Wire answer.' }), 'agentMessage',
          );
          const withProjectedAnswer = await readTask('items-only');
          assert.deepEqual(withProjectedAnswer?.toolResult, { content: 'Wire answer.', isError: false });
          assert.deepEqual(withProjectedAnswer?.subagentTools?.map((row) => row.toolName), ['Bash']);
          assert.equal(withProjectedAnswer?.subagent?.activityCount, 1);

          answerDb.prepare('DELETE FROM thread_items WHERE thread_id = ? AND item_id = ?')
            .run('items-only', 'projected-answer');
        } finally {
          answerDb.close();
        }

        await writeRows(file, [
          event('task_started', 'next-turn'),
          event('item_completed', 'next-turn', {
            item: { type: 'AgentMessage', id: 'next-answer', phase: 'final_answer',
              content: [{ type: 'Text', text: 'Canonical answer.' }] },
          }),
          event('task_complete', 'next-turn'),
        ]);
        const nextDb = new Database(path.join(home, '.codex', 'thread_history_1.sqlite'));
        try {
          nextDb.prepare('UPDATE thread_history_projection_state SET next_rollout_byte_offset = ? WHERE thread_id = ?')
            .run((await stat(file)).size, 'items-only');
        } finally {
          nextDb.close();
        }
        const resumed = await readTask('items-only');
        assert.equal(resumed?.subagent?.status, 'completed');
        assert.deepEqual(resumed?.toolResult, { content: 'Canonical answer.', isError: false });
        assert.deepEqual(resumed?.subagentTools?.map((row) => row.toolName), ['Bash']);
      });
      await t.test('promotes a covered wire answer only when its projected running turn ends', async () => {
        const file = rollouts.get('running')!;
        await writeFile(file, '');
        await writeRows(file, [
          event('task_started', 'turn'),
          { type: 'response_item', payload: {
            type: 'message', id: 'wire-final', role: 'assistant', phase: 'final_answer',
            content: [{ type: 'output_text', text: 'Final answer before checkpoint.' }],
          } },
        ]);
        const covered = (await stat(file)).size;
        const source = new Database(path.join(home, '.codex', 'thread_history_1.sqlite'));
        try {
          source.prepare("UPDATE thread_turns SET status = 'inProgress', final_agent_item_id = NULL WHERE thread_id = 'running'").run();
          source.prepare('INSERT INTO thread_history_projection_state VALUES (?, ?)').run('running', covered);
        } finally {
          source.close();
        }
        const running = await readTask('running');
        assert.equal(running?.subagent?.status, 'running');
        assert.equal(running?.toolResult, undefined);
        await writeRows(file, [event('task_complete', 'turn')]);
        const completed = await readTask('running');
        assert.equal(completed?.subagent?.status, 'completed');
        assert.deepEqual(completed?.toolResult, { content: 'Final answer before checkpoint.', isError: false });
        await writeRows(file, [event('task_started', 'distinct-turn'), event('task_complete', 'distinct-turn')]);
        assert.equal((await readTask('running'))?.toolResult, undefined);
      });
      await t.test('uses the exact final item from the suffix instead of its projected draft', async () => {
        const file = rollouts.get('running')!;
        const finishItem = (text: string) => event('item_completed', 'turn', {
          item: { type: 'AgentMessage', id: 'final-item', phase: 'final_answer', content: [{ type: 'text', text }] },
        });
        const prefix = [event('task_started', 'turn'), finishItem('Older prefix text.')]
          .map((row) => JSON.stringify(row)).join('\n') + '\n';
        await writeFile(file, prefix);
        const covered = (await stat(file)).size;
        const source = new Database(path.join(home, '.codex', 'thread_history_1.sqlite'));
        try {
          source.prepare("UPDATE thread_turns SET status = 'inProgress', final_agent_item_id = 'final-item' WHERE thread_id = 'running'").run();
          source.prepare('UPDATE thread_history_projection_state SET next_rollout_byte_offset = ? WHERE thread_id = ?').run(covered, 'running');
          source.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)').run(
            'running', 'turn', 'final-item', 4, 1783425602004,
            JSON.stringify({ type: 'agentMessage', id: 'final-item', phase: 'final_answer', text: 'Projected draft.' }),
            'agentMessage',
          );
        } finally {
          source.close();
        }
        await writeRows(file, [event('task_complete', 'turn')]);
        assert.deepEqual((await readTask('running'))?.toolResult, { content: 'Projected draft.', isError: false });

        await writeFile(file, prefix);
        await writeRows(file, [finishItem('Final suffix text.'), event('task_complete', 'turn')]);
        const completed = await readTask('running');
        assert.deepEqual(completed?.toolResult, { content: 'Final suffix text.', isError: false });
        assert.ok(!completed?.subagentTools?.some((row) =>
          ['Final suffix text.', 'Projected draft.'].includes(row.content ?? '')));
      });
      await t.test('uses rollout fallback consistently when the projection snapshot fails', async () => {
        await writeRows(parent, [event('sub_agent_activity', 'parent-turn', {
          kind: 'started', event_id: 'spawn-distinct', agent_thread_id: 'distinct',
        })]);
        const fallback = 'Recovered from rollout.';
        await writeRows(distinctRollout, [event('task_complete', 'turn', { last_agent_message: fallback })]);
        const source = new Database(path.join(home, '.codex', 'thread_history_1.sqlite'));
        try {
          source.exec('DROP TABLE thread_history_projection_state');
        } finally {
          source.close();
        }
        const task = await readTask('distinct');
        assert.deepEqual(task?.toolResult, { content: fallback, isError: false });
        assert.equal(task?.subagent?.status, 'completed');
      });
    });
  } finally {
    restoreHomeDir();
    await rm(home, { recursive: true, force: true });
  }
});

test('Codex history resolves forked spawn calls and does not assign a delayed answer to a reused path', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codex-forked-subagents-'));
  const workspace = path.join(home, 'workspace');
  const restoreHomeDir = patchHomeDir(home);
  try {
    await mkdir(workspace);
    const source = await writeCodexTranscript(home, 'source-thread', workspace);
    const fork = await writeCodexTranscript(home, 'fork-thread', workspace);
    const writeRows = (file: string, rows: Record<string, unknown>[]) =>
      appendFile(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const call = (id: string) => ({
      type: 'response_item',
      payload: { type: 'function_call', name: 'spawn_agent', call_id: id, arguments: '{"task_name":"worker"}' },
    });
    await writeRows(source, [
      call('projected-spawn'),
      call('late-projected-spawn'),
      call('durable-spawn'),
      {
        type: 'event_msg',
        payload: { type: 'item_completed', turn_id: 'parent-turn', item: {
          type: 'SubAgentActivity', id: 'durable-spawn', kind: 'started',
          agent_thread_id: 'durable-child', agent_path: '/root/worker',
        } },
      },
    ]);
    const copied = await writeCodexTranscript(home, 'copied-thread', workspace);
    await writeFile(copied, JSON.stringify({
      type: 'session_meta', payload: { id: 'copied-thread', cwd: workspace, forked_from_id: 'source-thread' },
    }) + '\n');
    await writeRows(copied, [
      call('durable-spawn'),
      { type: 'event_msg', payload: {
        type: 'sub_agent_activity', kind: 'started', event_id: 'durable-spawn',
        agent_thread_id: 'durable-child', agent_path: '/root/worker',
      } },
      call('late-projected-spawn'),
    ]);
    const answer = (author: string, text: string) => ({
      type: 'response_item',
      payload: {
        type: 'agent_message',
        author,
        content: [{ type: 'input_text', text: `Message Type: FINAL_ANSWER\nSender: ${author}\nPayload:\n${text}` }],
      },
    });
    const legacyStart = (callId: string, childId: string, agentPath = '/root/legacy') => ({
      type: 'event_msg',
      payload: {
        type: 'sub_agent_activity', kind: 'started', event_id: callId,
        agent_thread_id: childId, agent_path: agentPath,
      },
    });
    await writeRows(source, [
      call('inherited-legacy'), legacyStart('inherited-legacy', 'inherited-child', '/root/inherited'),
      answer('/root/inherited', 'Completed before the fork.'),
    ]);
    const cutoff = (await stat(source)).size;
    await writeRows(source, [call('after-fork')]);
    await writeFile(fork, JSON.stringify({
      type: 'session_meta',
      payload: {
        id: 'fork-thread', cwd: workspace, forked_from_id: 'source-thread',
        history_base: { thread_id: 'source-thread', end_byte_offset: cutoff, end_ordinal_exclusive: 5 },
      },
    }) + '\n');
    const standalone = await writeCodexTranscript(home, 'standalone-thread', workspace);
    await writeRows(standalone, [
      call('first'), legacyStart('first', 'first-child', '/root/repeated'),
      answer('/root/repeated', 'First task completed before reuse.'),
      call('second'), legacyStart('second', 'second-child', '/root/repeated'),
      answer('/root/repeated', 'Ambiguous delivery after reuse.'),
      answer('/root/orphan', 'Answer whose spawn is absent.'),
      call('later'), legacyStart('later', 'later-child', '/root/orphan'),
      answer('/root/orphan', 'Ambiguous delivery after the orphan.'),
      call('output-only'),
      { type: 'response_item', payload: {
        type: 'function_call_output', call_id: 'output-only', output: '{"task_name":"/root/output-only"}',
      } },
      answer('/root/output-only', 'Completed via the recorded spawn output.'),
    ]);
    const sharedTimestamp = '2026-07-07T12:12:00.000Z';
    await writeRows(fork, [
      answer('/root/worker', 'Delayed delivery.'),
      { ...answer('/root/legacy', 'Answer from an absent spawn.'), timestamp: sharedTimestamp },
      { type: 'response_item', timestamp: sharedTimestamp, payload: {
        type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Follow-up at the same time.' }],
      } },
      answer('/root/legacy', 'Answer from an absent spawn.'),
      answer('/root/legacy', 'Another distinct answer before the next spawn.'),
      call('legacy-first'), legacyStart('legacy-first', 'legacy-child-1'),
      answer('/root/legacy', 'Delayed from the absent spawn after path reuse.'),
      call('legacy-second'), legacyStart('legacy-second', 'legacy-child-2'),
      answer('/root/legacy', 'Delayed after reuse.'),
      // A resumed rollout can append metadata without repeating its lineage.
      { type: 'session_meta', payload: { id: 'fork-thread', cwd: workspace } },
      call('only-visible'), legacyStart('only-visible', 'new-child', '/root/reused'),
      answer('/root/reused', 'Answer from a hidden earlier agent.'),
      call('audit'), legacyStart('audit', 'audit-child', '/root/audit'),
      { type: 'response_item', payload: {
        type: 'function_call_output', call_id: 'audit', output: '{"task_name":"audit"}',
      } },
      answer('/root/audit', 'Audit done.'),
    ]);

    const projectedChild = path.join(path.dirname(source), 'rollout-2026-07-07T00-00-00-projected-child.jsonl');
    await writeRows(projectedChild, [
      { type: 'session_meta', payload: { id: 'projected-child', cwd: workspace } },
      {
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', id: 'final-answer',
          content: [{ type: 'output_text', text: 'Child answer.' }] },
      },
      {
        type: 'event_msg',
        payload: { type: 'item_completed', turn_id: 'child-turn', item: {
          type: 'AgentMessage', id: 'final-answer', phase: 'final_answer',
          content: [{ type: 'text', text: 'Child answer.' }],
        } },
      },
    ]);

    const auditChild = path.join(path.dirname(source), 'rollout-2026-07-07T00-00-00-audit-child.jsonl');
    await writeRows(auditChild, [
      { type: 'session_meta', payload: { id: 'audit-child', cwd: workspace } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'audit-turn' } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'audit-turn', last_agent_message: 'Audit done.' } },
    ]);

    const db = openNativeHistoryDatabase(home);
    try {
      db.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        'source-thread', 'parent-turn', 'projected-spawn', 1, 1783425600000, JSON.stringify({
          type: 'subAgentActivity', kind: 'started', agentThreadId: 'projected-child', agentPath: '/root/worker',
        }), 'subAgentActivity',
      );
      db.prepare('INSERT INTO thread_turns VALUES (?, ?, ?, ?, ?)').run('projected-child', 'child-turn', 0, 'completed', null);
      db.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        'projected-child', 'child-turn', 'reasoning', 1, 1783425600000, JSON.stringify({
          type: 'reasoning', id: 'reasoning', summary: ['Projected progress.'],
        }), 'reasoning',
      );
      db.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        'source-thread', 'parent-turn', 'late-projected-spawn', 2, 1783425600000, JSON.stringify({
          type: 'subAgentActivity', kind: 'started', agentThreadId: 'late-child', agentPath: '/root/late',
        }), 'subAgentActivity',
      );
      db.exec('ALTER TABLE thread_items ADD COLUMN updated_at_ordinal INTEGER');
      db.prepare('UPDATE thread_items SET updated_at_ordinal = ? WHERE item_id = ?').run(4, 'projected-spawn');
      db.prepare('UPDATE thread_items SET updated_at_ordinal = ? WHERE item_id = ?').run(5, 'late-projected-spawn');
      db.prepare('INSERT INTO thread_turns VALUES (?, ?, ?, ?, ?)').run(
        'late-child', 'child-turn', 0, 'failed', JSON.stringify({ message: 'Source-only result.' }),
      );
    } finally {
      db.close();
    }

    await withIsolatedDatabase(async () => {
      sessionsDb.createSession('standalone-thread', 'codex', workspace, 'standalone-thread', undefined, undefined, standalone);
      const standaloneHistory = await new CodexSessionsProvider().fetchHistory('standalone-thread');
      const standaloneTasks = standaloneHistory.messages.filter((message) => message.toolName === 'Task');
      const outputOnly = standaloneTasks.find((task) => task.subagent?.id === 'output-only');
      assert.equal(outputOnly?.subagent?.status, 'completed');
      assert.deepEqual(outputOnly?.toolResult, { content: 'Completed via the recorded spawn output.', isError: false });
      const first = standaloneTasks.find((task) => task.subagent?.id === 'first-child');
      assert.equal(first?.subagent?.status, 'completed');
      assert.deepEqual(first?.toolResult, { content: 'First task completed before reuse.', isError: false });
      for (const id of ['second-child', 'later-child']) {
        const task = standaloneTasks.find((item) => item.subagent?.id === id);
        assert.equal(task?.subagent?.status, 'running');
        assert.equal(task?.toolResult, undefined);
      }
      for (const text of ['Ambiguous delivery after reuse.', 'Ambiguous delivery after the orphan.']) {
        assert.ok(standaloneHistory.messages.some((message) => message.kind === 'text' && message.content?.includes(text)));
      }

      sessionsDb.createSession('fork-thread', 'codex', workspace, 'fork-thread', undefined, undefined, fork);
      const history = await new CodexSessionsProvider().fetchHistory('fork-thread');
      const tasks = history.messages.filter((message) => message.toolName === 'Task');
      assert.deepEqual(tasks.filter((task) => task.toolResult?.content === 'Audit done.')
        .map((task) => task.subagent?.id), ['audit-child']);
      assert.equal(tasks.length, 9);
      const inherited = tasks.find((task) => task.subagent?.id === 'inherited-child');
      assert.equal(inherited?.subagent?.status, 'completed');
      assert.deepEqual(inherited?.toolResult, { content: 'Completed before the fork.', isError: false });
      assert.equal(tasks.some((task) => task.subagent?.id === 'late-child'), false);
      assert.equal(tasks.find((task) => task.subagent?.id === 'late-projected-spawn')?.subagent?.status, 'running');
      const projected = tasks.find((task) => task.subagent?.id === 'projected-child');
      assert.equal(projected?.subagent?.status, 'completed');
      assert.deepEqual(projected?.toolResult, { content: 'Child answer.', isError: false });
      assert.deepEqual(projected?.subagentTools?.map((entry) => entry.content), ['Projected progress.']);
      for (const id of ['durable-child', 'legacy-child-1', 'legacy-child-2', 'new-child']) {
        const task = tasks.find((item) => item.subagent?.id === id);
        assert.equal(task?.subagent?.status, 'running');
        assert.equal(task?.toolResult, undefined);
      }
      assert.equal(tasks.filter((task) => task.toolResult?.content === 'Answer from an absent spawn.').length, 1);
      const orphanIndex = history.messages.findIndex((message) => message.toolResult?.content === 'Answer from an absent spawn.');
      const followupIndex = history.messages.findIndex((message) => message.content === 'Follow-up at the same time.');
      assert.ok(orphanIndex >= 0 && followupIndex > orphanIndex, 'keep tied delivery and assistant rows in rollout order');
      assert.ok(history.messages.some((message) => message.kind === 'text'
        && message.content?.includes('Answer from an absent spawn.')));
      assert.ok(history.messages.some((message) => message.kind === 'text'
        && message.content?.includes('/root/audit\n\nAudit done.')));
      assert.ok(history.messages.some((message) => message.kind === 'text'
        && message.content?.includes('Another distinct answer before the next spawn.')));
      assert.ok(history.messages.some((message) => message.kind === 'text'
        && message.content?.includes('Answer from a hidden earlier agent.')));

      sessionsDb.createSession('source-thread', 'codex', workspace, 'source-thread', undefined, undefined, source);
      sessionsDb.createSession('copied-thread', 'codex', workspace, 'copied-thread', undefined, undefined, copied);
      const copiedHistory = await new CodexSessionsProvider().fetchHistory('copied-thread');
      assert.deepEqual(copiedHistory.messages.filter((task) => task.toolName === 'Task')
        .map((task) => task.subagent?.id), ['durable-child', 'late-projected-spawn']);

      const sourceHistory = await new CodexSessionsProvider().fetchHistory('source-thread');
      assert.deepEqual(sourceHistory.messages.find((task) => task.subagent?.id === 'late-child')?.toolResult,
        { content: 'Source-only result.', isError: true });

      await writeRows(projectedChild, [
        { type: 'event_msg', payload: { type: 'task_started', turn_id: 'child-resume' } },
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'child-turn', last_agent_message: 'Old answer.' } },
        { type: 'response_item', payload: {
          type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'New progress.' }],
        } },
      ]);
      const resumed = await new CodexSessionsProvider().fetchHistory('fork-thread');
      const resumedTask = resumed.messages.find((message) => message.subagent?.id === 'projected-child');
      assert.equal(resumedTask?.subagent?.status, 'running');
      assert.equal(resumedTask?.toolResult, undefined);
      assert.ok(resumedTask?.subagentTools?.some((entry) => entry.content === 'New progress.'));
    });
  } finally {
    restoreHomeDir();
    await rm(home, { recursive: true, force: true });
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
