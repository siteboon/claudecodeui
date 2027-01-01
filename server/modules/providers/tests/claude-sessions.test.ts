import assert from 'node:assert/strict';
import nodeFs from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { ClaudeSessionSynchronizer } from '@/modules/providers/list/claude/claude-session-synchronizer.provider.js';
import { buildLookupMap, extractFirstValidJsonlData } from '@/shared/utils.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'claude-provider-db-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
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

const patchHomeDir = (nextHomeDir: string) => {
  const original = os.homedir;
  (os as any).homedir = () => nextHomeDir;
  return () => {
    (os as any).homedir = original;
  };
};

/**
 * Writes a minimal valid Claude JSONL session file with enough fields for
 * `extractFirstValidJsonlData` to parse `sessionId` and `cwd`.
 */
async function writeSessionJsonl(
  dirPath: string,
  fileName: string,
  lines: string[],
): Promise<string> {
  const filePath = path.join(dirPath, fileName);
  const head = [
    JSON.stringify({ type: 'mode', mode: 'normal', sessionId: 'test-session-1' }),
    JSON.stringify({ type: 'permission-mode', permissionMode: 'default', sessionId: 'test-session-1' }),
    JSON.stringify({
      parentUuid: null,
      isSidechain: false,
      type: 'user',
      message: { role: 'user', content: 'first prompt' },
      uuid: 'msg-1',
      timestamp: '2026-07-10T00:00:00.000Z',
      cwd: '/workspace/demo',
      sessionId: 'test-session-1',
    }),
  ];
  const content = [...head, ...lines, ''].join('\n');
  await writeFile(filePath, content, 'utf8');
  return filePath;
}

const SESSION_ID = 'claude-session-1';
const AGENT_ID = 'a1b2c3d4e5f60718';
const AGENT_TOOL_USE_ID = 'toolu_agent_1';

/**
 * Writes the transcript pair current Claude versions produce for one async
 * subagent: the parent session, and the agent's own transcript plus sidecar
 * metadata under `<session>/subagents/`.
 */
async function writeClaudeSubagentSession(projectDirectory: string): Promise<string> {
  const parentPath = path.join(projectDirectory, `${SESSION_ID}.jsonl`);
  const subagentDirectory = path.join(projectDirectory, SESSION_ID, 'subagents');
  await mkdir(subagentDirectory, { recursive: true });

  const parentLines = [
    {
      type: 'assistant',
      uuid: 'assistant-1',
      sessionId: SESSION_ID,
      timestamp: '2026-08-21T10:00:00.000Z',
      message: {
        role: 'assistant',
        content: [{
          type: 'tool_use',
          id: AGENT_TOOL_USE_ID,
          name: 'Agent',
          input: { subagent_type: 'Explore', description: 'Survey the repo', prompt: 'Look around' },
        }],
      },
    },
    {
      type: 'user',
      uuid: 'launch-ack-1',
      sessionId: SESSION_ID,
      timestamp: '2026-08-21T10:00:01.000Z',
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: AGENT_TOOL_USE_ID,
          content: 'Async agent launched successfully. agentId: internal bookkeeping',
        }],
      },
      toolUseResult: {
        isAsync: true,
        status: 'async_launched',
        agentId: AGENT_ID,
        description: 'Survey the repo',
        resolvedModel: 'claude-opus-5',
      },
    },
    {
      type: 'user',
      uuid: 'notification-1',
      sessionId: SESSION_ID,
      timestamp: '2026-08-21T10:05:00.000Z',
      message: {
        role: 'user',
        content: [{
          type: 'text',
          text: [
            '<task-notification>',
            `<task-id>${AGENT_ID}</task-id>`,
            `<tool-use-id>${AGENT_TOOL_USE_ID}</tool-use-id>`,
            '<status>completed</status>',
            '<summary>Agent "Survey the repo" finished</summary>',
            '<result>The repo has two packages.</result>',
            '</task-notification>',
          ].join('\n'),
        }],
      },
    },
  ];
  await writeFile(parentPath, `${parentLines.map((line) => JSON.stringify(line)).join('\n')}\n`, 'utf8');

  const agentLines = [
    {
      type: 'assistant',
      isSidechain: true,
      agentId: AGENT_ID,
      timestamp: '2026-08-21T10:00:30.000Z',
      message: {
        role: 'assistant',
        model: 'claude-opus-5',
        content: [
          { type: 'text', text: 'Starting the survey.' },
          { type: 'tool_use', id: 'toolu_child_1', name: 'Read', input: { file_path: '/repo/package.json' } },
        ],
      },
    },
    {
      type: 'user',
      isSidechain: true,
      agentId: AGENT_ID,
      timestamp: '2026-08-21T10:00:31.000Z',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_child_1', content: '{"name":"repo"}' }],
      },
    },
  ];
  await writeFile(
    path.join(subagentDirectory, `agent-${AGENT_ID}.jsonl`),
    `${agentLines.map((line) => JSON.stringify(line)).join('\n')}\n`,
    'utf8',
  );
  await writeFile(
    path.join(subagentDirectory, `agent-${AGENT_ID}.meta.json`),
    JSON.stringify({ agentType: 'Explore', description: 'Survey the repo', toolUseId: AGENT_TOOL_USE_ID, spawnDepth: 1 }),
    'utf8',
  );

  return parentPath;
}

test('Claude history keeps a message that holds a Unicode line separator, and the turns around it', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-line-separator-'));
  // Pasted text often carries U+2028. JSON.stringify writes it raw, as the CLI
  // does, and a reader that ends lines there loses the whole row.
  const pasted = 'first paragraph\u2028second paragraph';

  try {
    const transcriptPath = path.join(tempRoot, `${SESSION_ID}.jsonl`);
    const rows = [
      { type: 'user', uuid: 'u1', parentUuid: null, sessionId: SESSION_ID, timestamp: '2026-08-21T10:00:00.000Z', message: { role: 'user', content: 'hello' } },
      { type: 'assistant', uuid: 'a1', parentUuid: 'u1', sessionId: SESSION_ID, timestamp: '2026-08-21T10:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'hi there' }] } },
      { type: 'user', uuid: 'u2', parentUuid: 'a1', sessionId: SESSION_ID, timestamp: '2026-08-21T10:00:02.000Z', message: { role: 'user', content: pasted } },
      { type: 'assistant', uuid: 'a2', parentUuid: 'u2', sessionId: SESSION_ID, timestamp: '2026-08-21T10:00:03.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'got both paragraphs' }] } },
    ];
    await writeFile(transcriptPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
    assert.ok((await readFile(transcriptPath, 'utf8')).includes('\u2028'), 'the separator must be raw in the file');

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(SESSION_ID, 'claude', tempRoot, 'Pasted text', now, now, transcriptPath);

      const history = await new ClaudeSessionsProvider().fetchHistory(SESSION_ID, { providerSessionId: SESSION_ID });
      const texts = history.messages.filter((message) => message.kind === 'text').map((message) => message.content);

      assert.deepEqual(texts, ['hello', 'hi there', pasted, 'got both paragraphs']);
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Claude history attaches a subagent transcript stored under the session directory', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-subagent-'));

  try {
    const parentPath = await writeClaudeSubagentSession(tempRoot);

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(SESSION_ID, 'claude', tempRoot, 'Subagent session', now, now, parentPath);

      const history = await new ClaudeSessionsProvider().fetchHistory(SESSION_ID, {
        providerSessionId: SESSION_ID,
      });
      const agentRow = history.messages.find(
        (message) => message.kind === 'tool_use' && message.toolId === AGENT_TOOL_USE_ID,
      );

      assert.ok(agentRow, 'the Agent call must be in the transcript');
      assert.equal(agentRow.subagent?.id, AGENT_ID);
      assert.equal(agentRow.subagent?.type, 'Explore');
      assert.equal(agentRow.subagent?.description, 'Survey the repo');
      assert.equal(agentRow.subagent?.status, 'completed');

      // The agent's own work — prose and tool calls — comes from its separate
      // transcript, which is the file the previous lookup never found.
      assert.equal(agentRow.subagentTools?.length, 2);
      assert.equal(agentRow.subagentTools?.[0].kind, 'text');
      assert.equal(agentRow.subagentTools?.[1].toolName, 'Read');
      assert.equal(agentRow.subagentTools?.[1].toolResult?.content, '{"name":"repo"}');
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Claude history folds an agent task notification into the call that spawned it', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-notification-'));

  try {
    const parentPath = await writeClaudeSubagentSession(tempRoot);

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(SESSION_ID, 'claude', tempRoot, 'Subagent session', now, now, parentPath);

      const history = await new ClaudeSessionsProvider().fetchHistory(SESSION_ID, {
        providerSessionId: SESSION_ID,
      });
      const agentRow = history.messages.find(
        (message) => message.kind === 'tool_use' && message.toolId === AGENT_TOOL_USE_ID,
      );

      // The launch acknowledgement is internal bookkeeping; the agent's answer
      // is what belongs on its card.
      assert.equal(agentRow?.toolResult?.content, 'The repo has two packages.');

      const strayNotification = history.messages.find(
        (message) => typeof message.content === 'string' && message.content.includes('<task-notification>'),
      );
      assert.equal(strayNotification, undefined, 'the folded notification must not also render on its own');
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

/**
 * Rewrites the notification turn into the shape the harness writes when it
 * consumes the report inline, while the parent turn is still running: a
 * top-level `queue-operation` record with the payload in `content`, no
 * `message`, no `uuid`, and no user-role turn anywhere in the file.
 */
async function useQueueOperationNotification(
  parentPath: string,
  operation: 'remove' | 'enqueue',
): Promise<void> {
  const lines = (await readFile(parentPath, 'utf8')).split('\n').filter(Boolean);
  const rewritten = lines.map((line) => {
    const row = JSON.parse(line) as Record<string, any>;
    if (!line.includes('task-notification')) {
      return line;
    }

    return JSON.stringify({
      type: 'queue-operation',
      operation,
      timestamp: row.timestamp,
      sessionId: row.sessionId,
      content: row.message.content[0].text,
    });
  });
  await writeFile(parentPath, `${rewritten.join('\n')}\n`, 'utf8');
}

for (const operation of ['remove', 'enqueue'] as const) {
  test(`Claude history folds a ${operation} queue-operation notification onto the agent card`, { concurrency: false }, async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-queued-notification-'));

    try {
      const parentPath = await writeClaudeSubagentSession(tempRoot);
      await useQueueOperationNotification(parentPath, operation);

      await withIsolatedDatabase(async () => {
        const now = new Date().toISOString();
        sessionsDb.createSession(SESSION_ID, 'claude', tempRoot, 'Subagent session', now, now, parentPath);

        const history = await new ClaudeSessionsProvider().fetchHistory(SESSION_ID, {
          providerSessionId: SESSION_ID,
        });
        const agentRow = history.messages.find(
          (message) => message.kind === 'tool_use' && message.toolId === AGENT_TOOL_USE_ID,
        );

        // The report is in the file, just in the shape the collector used to
        // skip — so the card has to read exactly as it does for a user-role
        // notification: the agent's answer on the card, and a settled status.
        assert.equal(agentRow?.toolResult?.content, 'The repo has two packages.');
        assert.equal(agentRow?.subagent?.status, 'completed');

        const strayNotification = history.messages.find(
          (message) => typeof message.content === 'string' && message.content.includes('<task-notification>'),
        );
        assert.equal(strayNotification, undefined, 'a folded notification must never also render on its own');
      });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
}

test('Claude history keeps rows that have no uuid when a queue-operation notification is folded', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-uuidless-row-'));

  try {
    const parentPath = await writeClaudeSubagentSession(tempRoot);
    await useQueueOperationNotification(parentPath, 'remove');
    // A queue-operation record carries no `uuid`, so folding it must not put an
    // empty string in the drop set — that would match every other uuid-less row
    // and delete it from the transcript.
    await writeFile(
      parentPath,
      `${(await readFile(parentPath, 'utf8')).trim()}\n${JSON.stringify({
        type: 'assistant',
        sessionId: SESSION_ID,
        timestamp: '2026-08-21T10:06:00.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'A row with no uuid.' }] },
      })}\n`,
      'utf8',
    );

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(SESSION_ID, 'claude', tempRoot, 'Subagent session', now, now, parentPath);

      const history = await new ClaudeSessionsProvider().fetchHistory(SESSION_ID, {
        providerSessionId: SESSION_ID,
      });

      assert.ok(
        history.messages.some((message) => message.content === 'A row with no uuid.'),
        'a row without a uuid must survive the fold',
      );
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Claude history drops every notification row of a task that reported more than once', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-renotified-agent-'));

  try {
    const parentPath = await writeClaudeSubagentSession(tempRoot);
    // A resumed session first reports the task as stopped ("no completion
    // record was found"), then the task finishes and reports again. The last
    // word is what the card shows; the earlier row is superseded bookkeeping
    // and must not linger as a bubble of its own.
    const lines = (await readFile(parentPath, 'utf8')).split('\n').filter(Boolean);
    const [notificationLine] = lines.filter((line) => line.includes('task-notification'));
    const completed = JSON.parse(notificationLine) as Record<string, any>;
    const stopped = {
      ...completed,
      uuid: 'notification-0',
      timestamp: '2026-08-21T10:04:00.000Z',
      message: {
        role: 'user',
        content: [{
          type: 'text',
          text: completed.message.content[0].text
            .replace('<status>completed</status>', '<status>stopped</status>')
            .replace(/<result>[\s\S]*<\/result>/, '')
            .replace(/<summary>[^<]*<\/summary>/, '<summary>No completion record was found for this agent</summary>'),
        }],
      },
    };
    const rewritten = lines.flatMap((line) => (line === notificationLine ? [JSON.stringify(stopped), line] : [line]));
    await writeFile(parentPath, `${rewritten.join('\n')}\n`, 'utf8');

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(SESSION_ID, 'claude', tempRoot, 'Subagent session', now, now, parentPath);

      const history = await new ClaudeSessionsProvider().fetchHistory(SESSION_ID, {
        providerSessionId: SESSION_ID,
      });
      const agentRow = history.messages.find(
        (message) => message.kind === 'tool_use' && message.toolId === AGENT_TOOL_USE_ID,
      );

      assert.equal(agentRow?.subagent?.status, 'completed');
      assert.equal(agentRow?.toolResult?.content, 'The repo has two packages.');
      assert.ok(
        !history.messages.some((message) => (message.content ?? '').includes('<task-notification>')),
        'no notification row may render on its own once the task is folded',
      );
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

/** Strips the `<task-notification>` turn so the agent has no reported outcome. */
async function dropTaskNotification(parentPath: string): Promise<void> {
  const raw = await readFile(parentPath, 'utf8');
  await writeFile(
    parentPath,
    `${raw.split('\n').filter((line) => line && !line.includes('task-notification')).join('\n')}\n`,
    'utf8',
  );
}

test('Claude history keeps a background agent running until its outcome is reported', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-live-agent-'));

  try {
    const parentPath = await writeClaudeSubagentSession(tempRoot);
    await dropTaskNotification(parentPath);

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(SESSION_ID, 'claude', tempRoot, 'Subagent session', now, now, parentPath);

      // The run that launched the agent is still up, so it can still report.
      const liveRunStartedAt = Date.parse('2026-08-21T09:59:00.000Z');
      const history = await new ClaudeSessionsProvider({ getLiveRunStartTime: () => liveRunStartedAt }).fetchHistory(SESSION_ID, {
        providerSessionId: SESSION_ID,
      });
      const agentRow = history.messages.find(
        (message) => message.kind === 'tool_use' && message.toolId === AGENT_TOOL_USE_ID,
      );

      // This agent's transcript ends on a resolved tool call, which used to be
      // read as proof it had finished. A background agent routinely stops there
      // while its work is outstanding — it says it is waiting on something and
      // ends its turn — so the transcript proves nothing and only the
      // notification does. Reporting `completed` here dropped the spinner and
      // collapsed the card while the agent was still working.
      assert.equal(agentRow?.subagent?.status, 'running');
      assert.equal(agentRow?.toolResult?.content, '', 'the launch acknowledgement must never show as a result');
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Claude history reports a background agent stopped once its session process is gone', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-stopped-agent-'));

  try {
    const parentPath = await writeClaudeSubagentSession(tempRoot);
    await dropTaskNotification(parentPath);

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(SESSION_ID, 'claude', tempRoot, 'Subagent session', now, now, parentPath);

      // A background agent runs inside the session's CLI process. With that
      // process gone — the run was stopped, or crashed — an agent that never
      // reported never will, and "still running" would pin a spinner on the
      // card forever.
      const history = await new ClaudeSessionsProvider({ getLiveRunStartTime: () => null }).fetchHistory(SESSION_ID, {
        providerSessionId: SESSION_ID,
      });
      const agentRow = history.messages.find(
        (message) => message.kind === 'tool_use' && message.toolId === AGENT_TOOL_USE_ID,
      );

      assert.equal(agentRow?.subagent?.status, 'stopped');
      assert.equal(agentRow?.toolResult?.content, '', 'the launch acknowledgement must never show as a result');
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Claude history reports a background agent stopped when a later run of the session is live', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-orphaned-agent-'));

  try {
    const parentPath = await writeClaudeSubagentSession(tempRoot);
    await dropTaskNotification(parentPath);

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(SESSION_ID, 'claude', tempRoot, 'Subagent session', now, now, parentPath);

      // Each turn of a session is its own CLI process. The agent was launched
      // at 10:00:01 by a process that has since exited; the run up now started
      // an hour later and cannot deliver that agent's report. Reading it as
      // `running` made an orphaned card flicker back to a spinner on every
      // later turn.
      const laterRunStartedAt = Date.parse('2026-08-21T11:00:00.000Z');
      const history = await new ClaudeSessionsProvider({ getLiveRunStartTime: () => laterRunStartedAt }).fetchHistory(SESSION_ID, {
        providerSessionId: SESSION_ID,
      });
      const agentRow = history.messages.find(
        (message) => message.kind === 'tool_use' && message.toolId === AGENT_TOOL_USE_ID,
      );

      assert.equal(agentRow?.subagent?.status, 'stopped');
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Claude history asks after the session process by both the app and the provider session id', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-liveness-keys-'));
  const appSessionId = 'app-session-1';

  try {
    const parentPath = await writeClaudeSubagentSession(tempRoot);
    await dropTaskNotification(parentPath);

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      // The DB row carries the app-facing id; the transcript rows carry the
      // provider-native one. The runtime keys its process map by whichever
      // id started the run — the app id from the chat gateway, the provider
      // id from the agent API — so a probe that knows only one of them must
      // still find the run.
      sessionsDb.createSession(appSessionId, 'claude', tempRoot, 'Subagent session', now, now, parentPath);

      for (const liveId of [appSessionId, SESSION_ID]) {
        const history = await new ClaudeSessionsProvider({
          getLiveRunStartTime: (sessionId) => (sessionId === liveId ? Date.parse('2026-08-21T09:59:00.000Z') : null),
        }).fetchHistory(appSessionId, { providerSessionId: SESSION_ID });
        const agentRow = history.messages.find(
          (message) => message.kind === 'tool_use' && message.toolId === AGENT_TOOL_USE_ID,
        );

        assert.equal(agentRow?.subagent?.status, 'running', `a run keyed by ${liveId} must read as live`);
      }
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

/** Removes the agent's own transcript and sidecar, leaving only the parent's rows. */
async function dropSubagentTranscript(projectDirectory: string): Promise<void> {
  await rm(path.join(projectDirectory, SESSION_ID, 'subagents'), { recursive: true, force: true });
}

for (const reported of ['completed', 'failed'] as const) {
  test(`Claude history settles a ${reported} background agent from its notification when its transcript is missing`, { concurrency: false }, async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-transcriptless-agent-'));

    try {
      const parentPath = await writeClaudeSubagentSession(tempRoot);
      await useQueueOperationNotification(parentPath, 'remove');
      await writeFile(
        parentPath,
        (await readFile(parentPath, 'utf8')).replace('<status>completed</status>', `<status>${reported}</status>`),
        'utf8',
      );
      await dropSubagentTranscript(tempRoot);

      await withIsolatedDatabase(async () => {
        const now = new Date().toISOString();
        sessionsDb.createSession(SESSION_ID, 'claude', tempRoot, 'Subagent session', now, now, parentPath);

        // The notification is the only record of the outcome, and it is
        // enough: the agent's own transcript names its timeline, not whether
        // it finished. Folding the answer onto the card while leaving the
        // status unset read as `running` on a card whose result said "done".
        const history = await new ClaudeSessionsProvider({ getLiveRunStartTime: () => null }).fetchHistory(SESSION_ID, {
          providerSessionId: SESSION_ID,
        });
        const agentRow = history.messages.find(
          (message) => message.kind === 'tool_use' && message.toolId === AGENT_TOOL_USE_ID,
        );

        assert.equal(agentRow?.toolResult?.content, 'The repo has two packages.');
        assert.equal(agentRow?.subagent?.status, reported);
        assert.equal(agentRow?.subagent?.id, AGENT_ID);
        assert.equal(agentRow?.subagent?.description, 'Survey the repo');
        assert.equal(agentRow?.subagent?.model, 'claude-opus-5');
        assert.equal(agentRow?.subagentTools, undefined, 'there is no timeline to show without a transcript');
      });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
}

test('Claude history reports a forked background agent stopped: no transcript, no notification, no process', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-forked-agent-'));

  try {
    // A fork copies the parent's `.jsonl` rows and nothing else — no
    // `subagents/` directory and no queue-operation records — and the new
    // session has no process of its own yet.
    const parentPath = await writeClaudeSubagentSession(tempRoot);
    await dropTaskNotification(parentPath);
    await dropSubagentTranscript(tempRoot);

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(SESSION_ID, 'claude', tempRoot, 'Subagent session', now, now, parentPath);

      const history = await new ClaudeSessionsProvider({ getLiveRunStartTime: () => null }).fetchHistory(SESSION_ID, {
        providerSessionId: SESSION_ID,
      });
      const agentRow = history.messages.find(
        (message) => message.kind === 'tool_use' && message.toolId === AGENT_TOOL_USE_ID,
      );

      // Without `subagent` the card falls back to "async launch, therefore
      // running", which is the spinner that never went away.
      assert.equal(agentRow?.subagent?.status, 'stopped');
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('a live SDK tool result keeps its launch metadata under the stream key', () => {
  // The transcript spells it `toolUseResult`; the SDK stream spells it
  // `tool_use_result`. Reading only the former sent every live agent launch to
  // the client without `isAsync`, so the card could not tell the launch
  // acknowledgement apart from an answer and settled the agent at launch.
  const [normalized] = new ClaudeSessionsProvider().normalizeMessage({
    type: 'user',
    session_id: SESSION_ID,
    parent_tool_use_id: null,
    uuid: 'launch-ack-live',
    message: {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: AGENT_TOOL_USE_ID,
        content: 'Async agent launched successfully. agentId: internal bookkeeping',
      }],
    },
    tool_use_result: { isAsync: true, status: 'async_launched', agentId: AGENT_ID },
  }, SESSION_ID);

  assert.equal(normalized?.kind, 'tool_result');
  assert.equal((normalized?.toolUseResult as { isAsync?: boolean } | undefined)?.isAsync, true);
});

test('a live SDK tool result caps the strings inside its structured output', () => {
  // The stream's `tool_use_result` is the tool's whole structured output — an
  // Edit's carries the entire file it edited — and it is sent to every client
  // and kept in the run's replay buffer. The transcript path caps each nested
  // string at the same limit before it leaves the server; the live path must
  // not be the one place that forwards it whole.
  const [normalized] = new ClaudeSessionsProvider().normalizeMessage({
    type: 'user',
    session_id: SESSION_ID,
    parent_tool_use_id: null,
    uuid: 'edit-result-live',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_edit', content: 'The file has been updated.' }],
    },
    tool_use_result: { filePath: '/repo/big.ts', originalFile: 'x'.repeat(50_000) },
  }, SESSION_ID);

  const forwarded = normalized?.toolUseResult as { filePath?: string; originalFile?: string } | undefined;
  assert.equal(forwarded?.filePath, '/repo/big.ts');
  assert.ok(forwarded?.originalFile && forwarded.originalFile.length < 50_000, 'the file body must be capped');
  assert.match(forwarded?.originalFile ?? '', /… 10000 more characters$/);
});

// What a browser or design tool answers with: a line of text and a screenshot.
const SCREENSHOT_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAA'.repeat(5_000);
const screenshotResultParts = () => [
  { type: 'text', text: 'Took a screenshot of the page' },
  { type: 'image', source: { type: 'base64', media_type: 'image/png', data: SCREENSHOT_BASE64 } },
];

test('a live tool result with a screenshot is sent without the image data', () => {
  const [normalized] = new ClaudeSessionsProvider().normalizeMessage({
    type: 'user',
    session_id: SESSION_ID,
    parent_tool_use_id: null,
    uuid: 'screenshot-result-live',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_screenshot', content: screenshotResultParts() }],
    },
    tool_use_result: screenshotResultParts(),
  }, SESSION_ID);

  const content = String(normalized?.content);
  assert.ok(content.length < 500, `the row must not carry the image, got ${content.length} characters`);
  const parts = JSON.parse(content) as Array<{ type: string; text?: string; source?: { media_type?: string; data?: string } }>;
  assert.equal(parts[0].text, 'Took a screenshot of the page');
  assert.equal(parts[1].source?.media_type, 'image/png');
  assert.equal(parts[1].source?.data, '[encoded data omitted: 88 KB]');

  const structured = normalized?.toolUseResult as Array<{ source?: { data?: string } }>;
  assert.equal(structured[1].source?.data, '[encoded data omitted: 88 KB]');
});

test('a tool result that is a data URL in a plain string is sent as a note too', () => {
  const dataUrl = `data:image/png;base64,${SCREENSHOT_BASE64}`;
  const [normalized] = new ClaudeSessionsProvider().normalizeMessage({
    type: 'user',
    session_id: SESSION_ID,
    parent_tool_use_id: null,
    uuid: 'data-url-result-live',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_screenshot', content: dataUrl }],
    },
  }, SESSION_ID);

  assert.equal(normalized?.content, '[image/png data omitted: 88 KB]');

  // Ordinary text is passed on as it is.
  const [plain] = new ClaudeSessionsProvider().normalizeMessage({
    type: 'user',
    session_id: SESSION_ID,
    parent_tool_use_id: null,
    uuid: 'plain-result-live',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_read', content: 'The file has been updated.' }] },
  }, SESSION_ID);
  assert.equal(plain?.content, 'The file has been updated.');
});

test('Claude history shows a screenshot result as its text and a note, not as cut-off image data', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-screenshot-'));

  try {
    const transcriptPath = path.join(tempRoot, `${SESSION_ID}.jsonl`);
    const rows = [
      { type: 'user', uuid: 'u1', parentUuid: null, sessionId: SESSION_ID, timestamp: '2026-08-21T10:00:00.000Z', message: { role: 'user', content: 'take a screenshot' } },
      { type: 'assistant', uuid: 'a1', parentUuid: 'u1', sessionId: SESSION_ID, timestamp: '2026-08-21T10:00:01.000Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_screenshot', name: 'mcp__browser__browser_take_screenshot', input: {} }] } },
      { type: 'user', uuid: 'r1', parentUuid: 'a1', sessionId: SESSION_ID, timestamp: '2026-08-21T10:00:02.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_screenshot', content: screenshotResultParts() }] }, toolUseResult: screenshotResultParts() },
    ];
    await writeFile(transcriptPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(SESSION_ID, 'claude', tempRoot, 'Screenshot', now, now, transcriptPath);

      const history = await new ClaudeSessionsProvider().fetchHistory(SESSION_ID, { providerSessionId: SESSION_ID });
      const call = history.messages.find((message) => message.kind === 'tool_use' && message.toolId === 'toolu_screenshot');
      const content = String(call?.toolResult?.content);

      assert.ok(content.length < 500, `the card must not hold the image, got ${content.length} characters`);
      assert.doesNotThrow(() => JSON.parse(content), 'the result must still be whole');
      assert.match(content, /Took a screenshot of the page/);
      assert.ok(JSON.stringify(history.messages).length < 5_000, 'no row of the page may carry the image');
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

const WORKFLOW_SESSION_ID = 'claude-workflow-session';
const WORKFLOW_TOOL_USE_ID = 'toolu_workflow_1';
const WORKFLOW_RUN_ID = 'wf_16fbf852-274';
const WORKFLOW_TASK_ID = 'wxkj4kcvd';
const WORKFLOW_SCRIPT = [
  'export const meta = {',
  "  name: 'frontend-architecture-audit',",
  "  description: 'Evidence-based audit of the frontend',",
  "  phases: [{ title: 'Audit', detail: 'parallel deep-dives per module cluster' }],",
  '}',
].join('\n');

/**
 * The `<task-notification>` a finished workflow reports through, as the
 * harness writes it — the real one in session 4820c6b8 carries a JSON
 * `<result>` and names the tool call that launched the run.
 */
const workflowNotificationText = (status: string) => [
  '<task-notification>',
  `<task-id>${WORKFLOW_TASK_ID}</task-id>`,
  `<tool-use-id>${WORKFLOW_TOOL_USE_ID}</tool-use-id>`,
  `<output-file>/tmp/claude-1000/tasks/${WORKFLOW_TASK_ID}.output</output-file>`,
  `<status>${status}</status>`,
  '<summary>Dynamic workflow "Evidence-based audit of the frontend" completed</summary>',
  '<result>{"audits":[{"area":"src/modules/chat","summary":"three large hooks"}]}</result>',
  '</task-notification>',
].join('\n');

type WorkflowSessionOptions = {
  /** How the completion report is recorded, or `none` for a run still out. */
  notification: 'user' | 'remove' | 'enqueue' | 'none';
  /** Whether the run left a journal behind; a fork copies none. */
  journal: boolean;
};

/**
 * Writes the rows a `Workflow` launch leaves in a session transcript, copied
 * from session 4820c6b8-b23b-468f-b462-74162ecf0f24 (lines 107, 108 and 294),
 * plus the run's journal under `<session>/subagents/workflows/<runId>/`.
 *
 * The journal records three agents: one finished, one failed, one still
 * going — the shape a run has partway through its second phase.
 */
async function writeClaudeWorkflowSession(
  projectDirectory: string,
  { notification, journal }: WorkflowSessionOptions,
): Promise<string> {
  const parentPath = path.join(projectDirectory, `${WORKFLOW_SESSION_ID}.jsonl`);
  const transcriptDir = path.join(projectDirectory, WORKFLOW_SESSION_ID, 'subagents', 'workflows', WORKFLOW_RUN_ID);
  const scriptPath = path.join(projectDirectory, WORKFLOW_SESSION_ID, 'workflows', 'scripts', `frontend-architecture-audit-${WORKFLOW_RUN_ID}.js`);

  const parentLines: Record<string, unknown>[] = [
    {
      type: 'assistant',
      uuid: 'assistant-wf-1',
      sessionId: WORKFLOW_SESSION_ID,
      timestamp: '2026-08-21T10:32:10.000Z',
      message: {
        role: 'assistant',
        content: [{
          type: 'tool_use',
          id: WORKFLOW_TOOL_USE_ID,
          name: 'Workflow',
          input: { script: WORKFLOW_SCRIPT, description: 'Parallel frontend architecture audit' },
        }],
      },
    },
    {
      type: 'user',
      uuid: 'workflow-ack-1',
      sessionId: WORKFLOW_SESSION_ID,
      timestamp: '2026-08-21T10:32:15.657Z',
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: WORKFLOW_TOOL_USE_ID,
          content: `Workflow launched in background. Task ID: ${WORKFLOW_TASK_ID}\nSummary: Evidence-based audit of the frontend\nTranscript dir: ${transcriptDir}\nScript file: ${scriptPath}`,
        }],
      },
      toolUseResult: {
        status: 'async_launched',
        taskId: WORKFLOW_TASK_ID,
        taskType: 'local_workflow',
        workflowName: 'frontend-architecture-audit',
        runId: WORKFLOW_RUN_ID,
        summary: 'Evidence-based audit of the frontend',
        transcriptDir,
        scriptPath,
      },
    },
  ];

  if (notification === 'user') {
    parentLines.push({
      type: 'user',
      uuid: 'workflow-notification-1',
      sessionId: WORKFLOW_SESSION_ID,
      timestamp: '2026-08-21T11:27:00.000Z',
      message: { role: 'user', content: [{ type: 'text', text: workflowNotificationText('completed') }] },
    });
  } else if (notification !== 'none') {
    parentLines.push({
      type: 'queue-operation',
      operation: notification,
      timestamp: '2026-08-21T11:27:00.000Z',
      sessionId: WORKFLOW_SESSION_ID,
      content: workflowNotificationText('completed'),
    });
  }

  await writeFile(parentPath, `${parentLines.map((line) => JSON.stringify(line)).join('\n')}\n`, 'utf8');

  if (journal) {
    await mkdir(transcriptDir, { recursive: true });
    const journalLines = [
      { type: 'launched' },
      { type: 'started', key: 'v2:one', agentId: 'aa1e064cf8bd159d6', label: 'audit:chat', phase: 'Audit' },
      { type: 'started', key: 'v2:two', agentId: 'a9cfe29aa8f2afcbf', label: 'audit:sidebar', phase: 'Audit' },
      { type: 'result', key: 'v2:one', agentId: 'aa1e064cf8bd159d6', result: { area: 'chat' } },
      { type: 'failed', key: 'v2:two', agentId: 'a9cfe29aa8f2afcbf' },
      { type: 'started', key: 'v2:three', agentId: 'ab89f2cde612a51b1', label: 'synthesize', phase: 'Synthesize' },
    ];
    await writeFile(
      path.join(transcriptDir, 'journal.jsonl'),
      `${journalLines.map((line) => JSON.stringify(line)).join('\n')}\n`,
      'utf8',
    );
  }

  return parentPath;
}

for (const notification of ['user', 'remove', 'enqueue'] as const) {
  test(`Claude history folds a workflow's ${notification} notification onto the call that launched it`, { concurrency: false }, async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-workflow-notification-'));

    try {
      const parentPath = await writeClaudeWorkflowSession(tempRoot, { notification, journal: true });

      await withIsolatedDatabase(async () => {
        const now = new Date().toISOString();
        sessionsDb.createSession(WORKFLOW_SESSION_ID, 'claude', tempRoot, 'Workflow session', now, now, parentPath);

        // The run is over, so no process is up — and that must not matter:
        // the notification is the outcome.
        const history = await new ClaudeSessionsProvider({ getLiveRunStartTime: () => null }).fetchHistory(WORKFLOW_SESSION_ID, {
          providerSessionId: WORKFLOW_SESSION_ID,
        });
        const workflowRow = history.messages.find(
          (message) => message.kind === 'tool_use' && message.toolId === WORKFLOW_TOOL_USE_ID,
        );

        // A Workflow launch has no `agentId`, so the fold used to skip it: the
        // card kept "Workflow launched in background. Task ID: …" as its result
        // for good while the report rendered as a raw user bubble — or, for a
        // queue-operation record, nowhere.
        assert.equal(
          workflowRow?.toolResult?.content,
          '{"audits":[{"area":"src/modules/chat","summary":"three large hooks"}]}',
        );
        assert.equal(workflowRow?.workflow?.status, 'completed');
        assert.equal(workflowRow?.workflow?.name, 'frontend-architecture-audit');
        assert.equal(workflowRow?.workflow?.runId, WORKFLOW_RUN_ID);
        assert.equal(workflowRow?.workflow?.description, 'Evidence-based audit of the frontend');
        assert.match(workflowRow?.workflow?.scriptPath ?? '', /frontend-architecture-audit-wf_16fbf852-274\.js$/);

        const strayNotification = history.messages.find(
          (message) => typeof message.content === 'string' && message.content.includes('<task-notification>'),
        );
        assert.equal(strayNotification, undefined, 'the folded notification must not also render on its own');
      });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
}

test('Claude history reads a workflow\'s agents and their progress from its journal', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-workflow-journal-'));

  try {
    const parentPath = await writeClaudeWorkflowSession(tempRoot, { notification: 'none', journal: true });

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(WORKFLOW_SESSION_ID, 'claude', tempRoot, 'Workflow session', now, now, parentPath);

      // The run that launched the workflow is still up, so it is still going.
      const liveRunStartedAt = Date.parse('2026-08-21T10:30:00.000Z');
      const history = await new ClaudeSessionsProvider({ getLiveRunStartTime: () => liveRunStartedAt }).fetchHistory(WORKFLOW_SESSION_ID, {
        providerSessionId: WORKFLOW_SESSION_ID,
      });
      const workflowRow = history.messages.find(
        (message) => message.kind === 'tool_use' && message.toolId === WORKFLOW_TOOL_USE_ID,
      );

      assert.equal(workflowRow?.workflow?.status, 'running');
      assert.equal(workflowRow?.toolResult?.content, '', 'the launch acknowledgement must never show as a result');
      // An agent with a `started` record and no `result` or `failed` is the
      // one still working; the journal is the only place that says so.
      assert.deepEqual(workflowRow?.workflow?.agents, [
        { id: 'aa1e064cf8bd159d6', label: 'audit:chat', phase: 'Audit', status: 'completed' },
        { id: 'a9cfe29aa8f2afcbf', label: 'audit:sidebar', phase: 'Audit', status: 'failed' },
        { id: 'ab89f2cde612a51b1', label: 'synthesize', phase: 'Synthesize', status: 'running' },
      ]);
      assert.deepEqual(workflowRow?.workflow?.agentCounts, { total: 3, completed: 1, failed: 1, running: 1, stopped: 0 });
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Claude history does not keep a journal agent running once the workflow itself has settled', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-workflow-orphan-agent-'));

  try {
    // The journal has a `started` with no `result` or `failed` for the
    // synthesize step, but the run has reported completed — a resume re-ran
    // that step under a new id, or the run was stopped under it. Either way
    // nothing is still going, and a pulsing dot on a finished card said
    // otherwise.
    const parentPath = await writeClaudeWorkflowSession(tempRoot, { notification: 'user', journal: true });

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(WORKFLOW_SESSION_ID, 'claude', tempRoot, 'Workflow session', now, now, parentPath);

      const history = await new ClaudeSessionsProvider({ getLiveRunStartTime: () => null }).fetchHistory(WORKFLOW_SESSION_ID, {
        providerSessionId: WORKFLOW_SESSION_ID,
      });
      const workflowRow = history.messages.find(
        (message) => message.kind === 'tool_use' && message.toolId === WORKFLOW_TOOL_USE_ID,
      );

      assert.equal(workflowRow?.workflow?.status, 'completed');
      assert.deepEqual(
        workflowRow?.workflow?.agents.map((agent) => agent.status),
        ['completed', 'failed', 'stopped'],
      );
      assert.deepEqual(workflowRow?.workflow?.agentCounts, { total: 3, completed: 1, failed: 1, running: 0, stopped: 1 });
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Claude history reports a workflow stopped, with no agents, when its run and journal are both gone', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-workflow-forked-'));

  try {
    // A fork copies the parent's `.jsonl` rows and nothing else: no
    // `subagents/workflows/` directory, no queue-operation records, and no
    // process of its own.
    const parentPath = await writeClaudeWorkflowSession(tempRoot, { notification: 'none', journal: false });

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(WORKFLOW_SESSION_ID, 'claude', tempRoot, 'Workflow session', now, now, parentPath);

      const history = await new ClaudeSessionsProvider({ getLiveRunStartTime: () => null }).fetchHistory(WORKFLOW_SESSION_ID, {
        providerSessionId: WORKFLOW_SESSION_ID,
      });
      const workflowRow = history.messages.find(
        (message) => message.kind === 'tool_use' && message.toolId === WORKFLOW_TOOL_USE_ID,
      );

      assert.equal(workflowRow?.workflow?.status, 'stopped');
      assert.deepEqual(workflowRow?.workflow?.agents, []);
      assert.deepEqual(workflowRow?.workflow?.agentCounts, { total: 0, completed: 0, failed: 0, running: 0, stopped: 0 });
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Claude history folds a backgrounded Bash command\'s notification onto its call', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-background-bash-'));
  const sessionId = 'claude-bash-session';
  const toolUseId = 'toolu_bash_bg_1';

  try {
    // Copied from session 30ee5a44 (lines 167 and 234): the shell's own
    // acknowledgement, and the report the harness later queues for it. A
    // shell report carries no `<result>`, only its summary.
    const rows = [
      {
        type: 'assistant',
        uuid: 'assistant-bash-1',
        sessionId,
        timestamp: '2026-08-21T10:00:00.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: toolUseId, name: 'Bash', input: { command: 'npm run dev', run_in_background: true } }],
        },
      },
      {
        type: 'user',
        uuid: 'bash-ack-1',
        sessionId,
        timestamp: '2026-08-21T10:00:01.000Z',
        message: {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: toolUseId,
            content: 'Command running in background with ID: b5xsbzu5k. Output is being written to: /tmp/tasks/b5xsbzu5k.output. You will be notified when it completes.',
          }],
        },
        toolUseResult: { stdout: '', stderr: '', interrupted: false, isImage: false, noOutputExpected: false, backgroundTaskId: 'b5xsbzu5k' },
      },
      {
        type: 'queue-operation',
        operation: 'enqueue',
        timestamp: '2026-08-21T10:05:00.000Z',
        sessionId,
        content: [
          '<task-notification>',
          '<task-id>b5xsbzu5k</task-id>',
          `<tool-use-id>${toolUseId}</tool-use-id>`,
          '<output-file>/tmp/tasks/b5xsbzu5k.output</output-file>',
          '<status>completed</status>',
          '<summary>Background command "Start the dev server" completed (exit code 0)</summary>',
          '</task-notification>',
        ].join('\n'),
      },
    ];
    const transcriptPath = path.join(tempRoot, `${sessionId}.jsonl`);
    await writeFile(transcriptPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(sessionId, 'claude', tempRoot, 'Bash session', now, now, transcriptPath);

      const history = await new ClaudeSessionsProvider({ getLiveRunStartTime: () => null }).fetchHistory(sessionId, {
        providerSessionId: sessionId,
      });
      const bashRow = history.messages.find(
        (message) => message.kind === 'tool_use' && message.toolId === toolUseId,
      );

      assert.equal(bashRow?.toolResult?.content, 'Background command "Start the dev server" completed (exit code 0)');

      // Without the report, the shell's acknowledgement stays: unlike an
      // agent's or a workflow's, it names the output file, which is the only
      // handle on the command's output until it reports.
      await writeFile(transcriptPath, `${rows.slice(0, 2).map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
      const unreported = await new ClaudeSessionsProvider({ getLiveRunStartTime: () => null }).fetchHistory(sessionId, {
        providerSessionId: sessionId,
      });
      const unreportedRow = unreported.messages.find(
        (message) => message.kind === 'tool_use' && message.toolId === toolUseId,
      );
      assert.match(unreportedRow?.toolResult?.content ?? '', /Output is being written to: \/tmp\/tasks\/b5xsbzu5k\.output/);
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('a long workflow agent timeline keeps its newest steps within the transport cap', { concurrency: false }, async () => {
  // The timeline is polled while the agent runs for what it is doing now; a
  // cap that kept the first 200 steps would freeze it there, and the card's
  // "N earlier steps are not included" would be the wrong way round.
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-workflow-agent-long-'));

  try {
    const parentPath = await writeClaudeWorkflowSession(tempRoot, { notification: 'none', journal: true });
    const runDir = path.join(tempRoot, WORKFLOW_SESSION_ID, 'subagents', 'workflows', WORKFLOW_RUN_ID);
    const agentId = 'ab89f2cde612a51b1';
    const rows = [
      { isSidechain: true, agentId, type: 'user', uuid: 'wa-u1', timestamp: '2026-08-21T10:40:00.000Z', message: { role: 'user', content: 'Synthesize the audits.' } },
      ...Array.from({ length: 205 }, (_, index) => ({
        isSidechain: true,
        agentId,
        type: 'assistant',
        uuid: `wa-a${index + 1}`,
        timestamp: new Date(Date.parse('2026-08-21T10:40:05.000Z') + index * 1_000).toISOString(),
        message: { role: 'assistant', model: 'claude-opus-4-1', content: [{ type: 'thinking', thinking: `step ${index + 1}` }] },
      })),
    ];
    await writeFile(path.join(runDir, `agent-${agentId}.jsonl`), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(WORKFLOW_SESSION_ID, 'claude', tempRoot, 'Workflow session', now, now, parentPath);

      const live = await new ClaudeSessionsProvider({ getLiveRunStartTime: () => Date.parse('2026-08-21T10:30:00.000Z') })
        .readWorkflowAgentActivity(WORKFLOW_SESSION_ID, WORKFLOW_RUN_ID, agentId);
      assert.equal(live?.activityCount, 205);
      assert.equal(live?.activity.length, 200);
      assert.equal(live?.activity[0]?.content, 'step 6');
      assert.equal(live?.activity.at(-1)?.content, 'step 205');
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('a workflow agent the journal has not settled is running only while the run that spawned it is', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-workflow-agent-activity-'));

  try {
    const parentPath = await writeClaudeWorkflowSession(tempRoot, { notification: 'none', journal: true });
    // The synthesize step's transcript: the journal says `started` and nothing
    // more, so only the process tells whether it is still working.
    const runDir = path.join(tempRoot, WORKFLOW_SESSION_ID, 'subagents', 'workflows', WORKFLOW_RUN_ID);
    const agentId = 'ab89f2cde612a51b1';
    const rows = [
      { isSidechain: true, agentId, type: 'user', uuid: 'wa-u1', timestamp: '2026-08-21T10:40:00.000Z', message: { role: 'user', content: 'Synthesize the audits.' } },
      { isSidechain: true, agentId, type: 'assistant', uuid: 'wa-a1', timestamp: '2026-08-21T10:40:05.000Z', message: { role: 'assistant', model: 'claude-opus-4-1', content: [{ type: 'thinking', thinking: 'Two audits to merge.' }, { type: 'tool_use', id: 'toolu_wa_1', name: 'Read', input: { file_path: '/repo/audits.json' } }] } },
    ];
    await writeFile(path.join(runDir, `agent-${agentId}.jsonl`), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(WORKFLOW_SESSION_ID, 'claude', tempRoot, 'Workflow session', now, now, parentPath);

      // The run that spawned the agent is still up: it started before the
      // agent's first row was written.
      const live = await new ClaudeSessionsProvider({ getLiveRunStartTime: () => Date.parse('2026-08-21T10:30:00.000Z') })
        .readWorkflowAgentActivity(WORKFLOW_SESSION_ID, WORKFLOW_RUN_ID, agentId);
      assert.deepEqual(live?.agent, { id: agentId, label: 'synthesize', model: 'claude-opus-4-1', status: 'running' });
      assert.equal(live?.activityCount, 2);
      assert.deepEqual(live?.activity.map((entry) => entry.kind), ['thinking', 'tool']);
      assert.equal(live?.activity[0]?.content, 'Two audits to merge.');
      assert.equal(live?.activity[1]?.toolName, 'Read');

      // A later run of the session is a new process; the agent's own is gone.
      const orphaned = await new ClaudeSessionsProvider({ getLiveRunStartTime: () => Date.parse('2026-08-21T11:00:00.000Z') })
        .readWorkflowAgentActivity(WORKFLOW_SESSION_ID, WORKFLOW_RUN_ID, agentId);
      assert.equal(orphaned?.agent.status, 'stopped');

      // No transcript for this agent: nothing to show, which the route turns
      // into a 404 rather than an empty timeline.
      const missing = await new ClaudeSessionsProvider({ getLiveRunStartTime: () => null })
        .readWorkflowAgentActivity(WORKFLOW_SESSION_ID, WORKFLOW_RUN_ID, 'aa1e064cf8bd159d6');
      assert.equal(missing, null);
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('the live stream\'s background-task events normalize to task_status', () => {
  // Verified against a real query: the SDK reports on a launched workflow,
  // agent or shell command through four `system` subtypes the transcript
  // never records. They used to fall through every branch of the normalizer
  // and vanish, so a running workflow's card could not move off its launch
  // acknowledgement until the whole run had finished and history reloaded.
  const provider = new ClaudeSessionsProvider();
  const normalize = (raw: Record<string, unknown>) =>
    provider.normalizeMessage({ type: 'system', session_id: WORKFLOW_SESSION_ID, uuid: `evt-${String(raw.subtype)}`, ...raw }, WORKFLOW_SESSION_ID);

  const [started] = normalize({
    subtype: 'task_started',
    task_id: WORKFLOW_TASK_ID,
    tool_use_id: WORKFLOW_TOOL_USE_ID,
    description: 'Parallel frontend architecture audit',
    task_type: 'local_workflow',
    workflow_name: 'frontend-architecture-audit',
  });
  assert.equal(started?.kind, 'task_status');
  assert.equal(started?.event, 'started');
  assert.equal(started?.taskId, WORKFLOW_TASK_ID);
  assert.equal(started?.toolUseId, WORKFLOW_TOOL_USE_ID);
  assert.equal(started?.taskType, 'local_workflow');
  assert.equal(started?.workflowName, 'frontend-architecture-audit');
  assert.equal(started?.description, 'Parallel frontend architecture audit');

  const [progress] = normalize({
    subtype: 'task_progress',
    task_id: WORKFLOW_TASK_ID,
    tool_use_id: WORKFLOW_TOOL_USE_ID,
    description: 'Parallel frontend architecture audit',
    usage: { total_tokens: 12_345, tool_uses: 12, duration_ms: 65_000 },
    summary: 'Verify 3/6',
  });
  assert.equal(progress?.kind, 'task_status');
  assert.equal(progress?.event, 'progress');
  assert.deepEqual(progress?.usage, { totalTokens: 12_345, toolUses: 12, durationMs: 65_000 });
  assert.equal(progress?.summary, 'Verify 3/6');

  // `task_updated` names no tool call — the client has to remember the task
  // id from the start event — and spells a stop `killed`.
  const [updated] = normalize({
    subtype: 'task_updated',
    task_id: WORKFLOW_TASK_ID,
    patch: { status: 'killed', end_time: 1_700_000_000_000 },
  });
  assert.equal(updated?.kind, 'task_status');
  assert.equal(updated?.event, 'updated');
  assert.equal(updated?.taskId, WORKFLOW_TASK_ID);
  assert.equal(updated?.toolUseId, undefined);
  assert.equal(updated?.status, 'stopped');

  const [notification] = normalize({
    subtype: 'task_notification',
    task_id: WORKFLOW_TASK_ID,
    tool_use_id: WORKFLOW_TOOL_USE_ID,
    status: 'completed',
    summary: 'Dynamic workflow "Evidence-based audit of the frontend" completed',
    output_file: `/tmp/claude-1000/tasks/${WORKFLOW_TASK_ID}.output`,
  });
  assert.equal(notification?.kind, 'task_status');
  assert.equal(notification?.event, 'notification');
  assert.equal(notification?.status, 'completed');
  assert.equal(notification?.summary, 'Dynamic workflow "Evidence-based audit of the frontend" completed');
  assert.equal(notification?.outputFile, `/tmp/claude-1000/tasks/${WORKFLOW_TASK_ID}.output`);

  // Every other `system` subtype still normalizes to nothing.
  assert.deepEqual(normalize({ subtype: 'hook_started', task_id: 'irrelevant' }), []);
  assert.deepEqual(normalize({ subtype: 'init' }), []);
});

test('a workflow\'s progress event reports where each of its agents stands', () => {
  // Verified against a real query (SDK 0.3.165 / CLI 2.1.274): a workflow's
  // `task_progress` carries an undocumented `workflow_progress` with one entry
  // per agent the script spawned, and its task-level `last_tool_name` is the
  // current agent's label, not a tool — on every batch, with or without the
  // agent list. Read as a tool, the card's usage line said
  // "32 tool uses · 3m 30s · You are the analysis step of…".
  const provider = new ClaudeSessionsProvider();
  const [progress] = provider.normalizeMessage({
    type: 'system',
    subtype: 'task_progress',
    session_id: WORKFLOW_SESSION_ID,
    uuid: 'evt-workflow-progress',
    task_id: WORKFLOW_TASK_ID,
    tool_use_id: WORKFLOW_TOOL_USE_ID,
    description: 'audit:sidebar',
    summary: 'Evidence-based audit of the frontend',
    usage: { total_tokens: 12_345, tool_uses: 32, duration_ms: 210_000 },
    last_tool_name: 'audit:sidebar',
    workflow_progress: [
      {
        type: 'workflow_agent',
        index: 0,
        label: 'audit:chat',
        phaseIndex: 0,
        phaseTitle: 'Audit',
        agentId: 'aa1e064cf8bd159d6',
        model: 'claude-opus-4-1',
        state: 'done',
        startedAt: 1_700_000_000_000,
        tokens: 8_000,
        toolCalls: 20,
        durationMs: 120_000,
        resultPreview: 'Three large hooks carry most of the module.',
      },
      {
        type: 'workflow_agent',
        index: 1,
        label: 'audit:sidebar',
        phaseIndex: 0,
        phaseTitle: 'Audit',
        agentId: 'a9cfe29aa8f2afcbf',
        state: 'progress',
        startedAt: 1_700_000_120_000,
        lastToolName: 'Grep',
        lastToolSummary: 'useSidebar',
        promptPreview: 'You are the analysis step of a code-quality audit',
        lastProgressAt: 1_700_000_200_000,
        tokens: 4_000,
        toolCalls: 12,
      },
      // Started but not yet spawned: no transcript, so no id.
      { type: 'workflow_agent', index: 2, label: 'synthesize', state: 'start', queuedAt: 1_700_000_200_000 },
      { type: 'workflow_agent', index: 3, label: 'audit:files', agentId: 'ab89f2cde612a51b1', state: 'start', startedAt: 1_700_000_201_000 },
      { type: 'workflow_agent', index: 4, label: 'audit:terminal', agentId: 'ac89f2cde612a51b2', state: 'error', attempt: 2 },
    ],
  }, WORKFLOW_SESSION_ID);

  assert.equal(progress?.kind, 'task_status');
  assert.equal(progress?.event, 'progress');
  assert.deepEqual(progress?.usage, { totalTokens: 12_345, toolUses: 32, durationMs: 210_000 });
  assert.equal('lastToolName' in (progress ?? {}), false, 'the current agent\'s label must not pass as a tool name');
  assert.deepEqual(progress?.agents, [
    {
      index: 0,
      label: 'audit:chat',
      phase: 'Audit',
      agentId: 'aa1e064cf8bd159d6',
      model: 'claude-opus-4-1',
      state: 'done',
      startedAt: 1_700_000_000_000,
      lastToolName: undefined,
      lastToolSummary: undefined,
      promptPreview: undefined,
      tokens: 8_000,
      toolCalls: 20,
      durationMs: 120_000,
      resultPreview: 'Three large hooks carry most of the module.',
    },
    {
      index: 1,
      label: 'audit:sidebar',
      phase: 'Audit',
      agentId: 'a9cfe29aa8f2afcbf',
      model: undefined,
      state: 'running',
      startedAt: 1_700_000_120_000,
      lastToolName: 'Grep',
      lastToolSummary: 'useSidebar',
      promptPreview: 'You are the analysis step of a code-quality audit',
      tokens: 4_000,
      toolCalls: 12,
      durationMs: undefined,
      resultPreview: undefined,
    },
    {
      index: 2,
      label: 'synthesize',
      phase: undefined,
      agentId: undefined,
      model: undefined,
      state: 'queued',
      startedAt: undefined,
      lastToolName: undefined,
      lastToolSummary: undefined,
      promptPreview: undefined,
      tokens: undefined,
      toolCalls: undefined,
      durationMs: undefined,
      resultPreview: undefined,
    },
    {
      index: 3,
      label: 'audit:files',
      phase: undefined,
      agentId: 'ab89f2cde612a51b1',
      model: undefined,
      state: 'running',
      startedAt: 1_700_000_201_000,
      lastToolName: undefined,
      lastToolSummary: undefined,
      promptPreview: undefined,
      tokens: undefined,
      toolCalls: undefined,
      durationMs: undefined,
      resultPreview: undefined,
    },
    {
      index: 4,
      label: 'audit:terminal',
      phase: undefined,
      agentId: 'ac89f2cde612a51b2',
      model: undefined,
      state: 'failed',
      startedAt: undefined,
      lastToolName: undefined,
      lastToolSummary: undefined,
      promptPreview: undefined,
      tokens: undefined,
      toolCalls: undefined,
      durationMs: undefined,
      resultPreview: undefined,
    },
  ]);

  // A throttled batch — agents mid-step only — comes without the agent list
  // but still names the current agent as the tool.
  const [throttled] = provider.normalizeMessage({
    type: 'system',
    subtype: 'task_progress',
    session_id: WORKFLOW_SESSION_ID,
    uuid: 'evt-workflow-progress-throttled',
    task_id: WORKFLOW_TASK_ID,
    tool_use_id: WORKFLOW_TOOL_USE_ID,
    description: 'Audit: audit:sidebar',
    usage: { total_tokens: 12_400, tool_uses: 33, duration_ms: 212_000 },
    last_tool_name: 'audit:sidebar',
  }, WORKFLOW_SESSION_ID);
  assert.equal('lastToolName' in (throttled ?? {}), false);
  assert.equal(throttled?.agents, undefined);

  // An agent's own progress carries no agent list.
  const [agentProgress] = provider.normalizeMessage({
    type: 'system',
    subtype: 'task_progress',
    session_id: WORKFLOW_SESSION_ID,
    uuid: 'evt-agent-progress',
    task_id: 'agent-task-1',
    tool_use_id: 'toolu_agent_1',
    description: 'Survey the repo',
    usage: { total_tokens: 1, tool_uses: 3, duration_ms: 1 },
    last_tool_name: 'Read',
  }, WORKFLOW_SESSION_ID);
  assert.equal(agentProgress?.agents, undefined);
});

test('Claude history still settles a synchronous agent that stops mid tool call', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-sync-agent-'));

  try {
    const parentPath = await writeClaudeSubagentSession(tempRoot);
    await dropTaskNotification(parentPath);

    // A synchronous agent hands its answer back on its own tool result and
    // never sends a notification, so "no notification" must not read as
    // "still running" for one — not even with a dangling tool call, the
    // strongest possible hint that it stopped mid-flight.
    const parentRaw = await readFile(parentPath, 'utf8');
    await writeFile(parentPath, parentRaw.replace('"isAsync":true', '"isAsync":false'), 'utf8');

    const agentPath = path.join(tempRoot, SESSION_ID, 'subagents', `agent-${AGENT_ID}.jsonl`);
    const agentRaw = await readFile(agentPath, 'utf8');
    await writeFile(
      agentPath,
      `${agentRaw.split('\n').filter((line) => line && !line.includes('tool_result')).join('\n')}\n`,
      'utf8',
    );

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(SESSION_ID, 'claude', tempRoot, 'Subagent session', now, now, parentPath);

      const history = await new ClaudeSessionsProvider().fetchHistory(SESSION_ID, {
        providerSessionId: SESSION_ID,
      });
      const agentRow = history.messages.find(
        (message) => message.kind === 'tool_use' && message.toolId === AGENT_TOOL_USE_ID,
      );

      assert.equal(agentRow?.subagent?.status, 'completed');
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Claude history trims a subagent timeline down to a preview', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-big-agent-'));

  try {
    const parentPath = await writeClaudeSubagentSession(tempRoot);

    // One child command with a very large output, which is what makes an
    // agent-heavy session's history payload balloon.
    const hugeOutput = 'x'.repeat(50_000);
    const agentPath = path.join(tempRoot, SESSION_ID, 'subagents', `agent-${AGENT_ID}.jsonl`);
    const agentRaw = await readFile(agentPath, 'utf8');
    const enlarged = agentRaw
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const entry = JSON.parse(line) as { message?: { content?: Array<{ type?: string; content?: string }> } };
        for (const part of entry.message?.content ?? []) {
          if (part.type === 'tool_result') {
            part.content = hugeOutput;
          }
        }
        return JSON.stringify(entry);
      })
      .join('\n');
    await writeFile(agentPath, `${enlarged}\n`, 'utf8');

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(SESSION_ID, 'claude', tempRoot, 'Subagent session', now, now, parentPath);

      const history = await new ClaudeSessionsProvider().fetchHistory(SESSION_ID, {
        providerSessionId: SESSION_ID,
      });
      const agentRow = history.messages.find(
        (message) => message.kind === 'tool_use' && message.toolId === AGENT_TOOL_USE_ID,
      );
      const childResult = String(agentRow?.subagentTools?.[1].toolResult?.content ?? '');

      assert.ok(childResult.length < 6000, `nested output must be trimmed, got ${childResult.length}`);
      assert.match(childResult, /more characters$/, 'the trim must say how much was omitted');
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

const EDIT_SESSION_ID = 'claude-edit-session';

/**
 * Writes a transcript where one prompt was edited: the replacement shares a
 * parent with the original, which is the shape Claude's resume-partway leaves
 * behind. Nothing is deleted from the file.
 */
async function writeEditedTranscript(projectDirectory: string): Promise<string> {
  const transcriptPath = path.join(projectDirectory, `${EDIT_SESSION_ID}.jsonl`);
  const rows = [
    {
      type: 'user', uuid: 'u1', parentUuid: null, sessionId: EDIT_SESSION_ID,
      timestamp: '2026-08-23T10:00:00.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'first prompt' }] },
    },
    {
      type: 'assistant', uuid: 'a1', parentUuid: 'u1', sessionId: EDIT_SESSION_ID,
      timestamp: '2026-08-23T10:00:01.000Z',
      message: { role: 'assistant', model: 'claude-opus-5', content: [{ type: 'text', text: 'first answer' }] },
    },
    {
      type: 'user', uuid: 'u2', parentUuid: 'a1', sessionId: EDIT_SESSION_ID,
      timestamp: '2026-08-23T10:00:02.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'original second prompt' }] },
    },
    {
      type: 'assistant', uuid: 'a2', parentUuid: 'u2', sessionId: EDIT_SESSION_ID,
      timestamp: '2026-08-23T10:00:03.000Z',
      message: { role: 'assistant', model: 'claude-opus-5', content: [{ type: 'text', text: 'answer to be replaced' }] },
    },
    // The edit: same parent as u2, written later.
    {
      type: 'user', uuid: 'u2b', parentUuid: 'a1', sessionId: EDIT_SESSION_ID,
      timestamp: '2026-08-23T10:00:04.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'edited second prompt' }] },
    },
    {
      type: 'assistant', uuid: 'a2b', parentUuid: 'u2b', sessionId: EDIT_SESSION_ID,
      timestamp: '2026-08-23T10:00:05.000Z',
      message: { role: 'assistant', model: 'claude-opus-5', content: [{ type: 'text', text: 'answer to the edit' }] },
    },
  ];

  await writeFile(transcriptPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  return transcriptPath;
}

test('an edited prompt replaces the one it superseded instead of stacking on it', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-edit-history-'));

  try {
    const transcriptPath = await writeEditedTranscript(tempRoot);

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(EDIT_SESSION_ID, 'claude', tempRoot, 'Edited session', now, now, transcriptPath);

      const history = await new ClaudeSessionsProvider().fetchHistory(EDIT_SESSION_ID, {
        providerSessionId: EDIT_SESSION_ID,
      });
      const texts = history.messages.map((message) => message.content);

      assert.deepEqual(texts, [
        'first prompt',
        'first answer',
        'edited second prompt',
        'answer to the edit',
      ]);
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

const CONCURRENT_SESSION_ID = 'claude-concurrent-session';

/**
 * Rows two live writers leave behind: Chat and the native `claude` CLI both
 * branch off the assistant row each of them saw last. `last-prompt` is the row
 * every CLI process appends when it exits, naming the leaf it was on.
 */
const concurrentRow = {
  sharedPrompt: {
    type: 'user', uuid: 'u1', parentUuid: null, sessionId: CONCURRENT_SESSION_ID,
    timestamp: '2026-08-23T10:00:00.000Z',
    message: { role: 'user', content: [{ type: 'text', text: 'shared prompt' }] },
  },
  sharedAnswer: {
    type: 'assistant', uuid: 'a1', parentUuid: 'u1', sessionId: CONCURRENT_SESSION_ID,
    timestamp: '2026-08-23T10:00:01.000Z',
    message: { role: 'assistant', model: 'claude-opus-5', content: [{ type: 'text', text: 'shared answer' }] },
  },
  chatPrompt: {
    type: 'user', uuid: 'u2', parentUuid: 'a1', sessionId: CONCURRENT_SESSION_ID,
    timestamp: '2026-08-23T10:00:02.000Z',
    message: { role: 'user', content: [{ type: 'text', text: 'chat prompt' }] },
  },
  chatAnswer: {
    type: 'assistant', uuid: 'a2', parentUuid: 'u2', sessionId: CONCURRENT_SESSION_ID,
    timestamp: '2026-08-23T10:00:03.000Z',
    message: { role: 'assistant', model: 'claude-opus-5', content: [{ type: 'text', text: 'chat answer' }] },
  },
  // The native CLI had loaded the session before `u2` existed, so its prompt
  // parents onto `a1` too.
  terminalPrompt: {
    type: 'user', uuid: 't1', parentUuid: 'a1', sessionId: CONCURRENT_SESSION_ID,
    timestamp: '2026-08-23T10:00:04.000Z',
    message: { role: 'user', content: [{ type: 'text', text: 'terminal prompt' }] },
  },
  terminalAnswer: {
    type: 'assistant', uuid: 't2', parentUuid: 't1', sessionId: CONCURRENT_SESSION_ID,
    timestamp: '2026-08-23T10:00:05.000Z',
    message: { role: 'assistant', model: 'claude-opus-5', content: [{ type: 'text', text: 'terminal answer' }] },
  },
  chatFollowUp: {
    type: 'user', uuid: 'u3', parentUuid: 'a2', sessionId: CONCURRENT_SESSION_ID,
    timestamp: '2026-08-23T10:00:06.000Z',
    message: { role: 'user', content: [{ type: 'text', text: 'chat follow-up' }] },
  },
  chatFollowUpAnswer: {
    type: 'assistant', uuid: 'a3', parentUuid: 'u3', sessionId: CONCURRENT_SESSION_ID,
    timestamp: '2026-08-23T10:00:07.000Z',
    message: { role: 'assistant', model: 'claude-opus-5', content: [{ type: 'text', text: 'chat follow-up answer' }] },
  },
};

const exitStamp = (leafUuid: string) => ({
  type: 'last-prompt', lastPrompt: 'redacted', leafUuid, sessionId: CONCURRENT_SESSION_ID,
});

async function readConcurrentlyForkedHistory(rows: object[]): Promise<unknown[]> {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-concurrent-history-'));

  try {
    const transcriptPath = path.join(tempRoot, `${CONCURRENT_SESSION_ID}.jsonl`);
    await writeFile(transcriptPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');

    let texts: unknown[] = [];
    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(
        CONCURRENT_SESSION_ID, 'claude', tempRoot, 'Concurrently forked session', now, now, transcriptPath,
      );

      const history = await new ClaudeSessionsProvider().fetchHistory(CONCURRENT_SESSION_ID, {
        providerSessionId: CONCURRENT_SESSION_ID,
      });
      texts = history.messages.map((message) => message.content);
    });
    return texts;
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

const SHARED_TURN = ['shared prompt', 'shared answer'];
const TERMINAL_TURN = ['terminal prompt', 'terminal answer'];

test('a fork with no exit stamp shows the branch ending at the newest row', { concurrency: false }, async () => {
  const r = concurrentRow;
  // With no `last-prompt` in the file, `--resume` falls back to the newest row:
  // Chat forked first but kept the session going.
  const texts = await readConcurrentlyForkedHistory([
    r.sharedPrompt, r.sharedAnswer, r.chatPrompt, r.chatAnswer,
    r.terminalPrompt, r.terminalAnswer, r.chatFollowUp, r.chatFollowUpAnswer,
  ]);

  assert.deepEqual(texts, [...SHARED_TURN, 'chat prompt', 'chat answer', 'chat follow-up', 'chat follow-up answer']);
});

test('a fork shows the branch Chat stamped when Chat exited last', { concurrency: false }, async () => {
  const r = concurrentRow;
  const texts = await readConcurrentlyForkedHistory([
    r.sharedPrompt, r.sharedAnswer, r.chatPrompt, r.chatAnswer, exitStamp('a2'),
    r.terminalPrompt, r.terminalAnswer, r.chatFollowUp, r.chatFollowUpAnswer, exitStamp('a3'),
  ]);

  assert.deepEqual(texts, [...SHARED_TURN, 'chat prompt', 'chat answer', 'chat follow-up', 'chat follow-up answer']);
});

test('a fork shows the terminal branch once the terminal exits after Chat', { concurrency: false }, async () => {
  const r = concurrentRow;
  // Chat wrote the newest rows, but closing the terminal stamps its own leaf
  // last, and that stamp is what the next resume continues from.
  const texts = await readConcurrentlyForkedHistory([
    r.sharedPrompt, r.sharedAnswer, r.chatPrompt, r.chatAnswer, exitStamp('a2'),
    r.terminalPrompt, r.terminalAnswer, r.chatFollowUp, r.chatFollowUpAnswer, exitStamp('a3'),
    exitStamp('t2'),
  ]);

  assert.deepEqual(texts, [...SHARED_TURN, ...TERMINAL_TURN]);
});

test('a fork keeps the stamped branch while the other writer is still open', { concurrency: false }, async () => {
  const r = concurrentRow;
  // Chat exited after its turn; the terminal then typed a prompt and is still
  // open. Its rows are the newest, but they do not descend from Chat's stamp.
  const texts = await readConcurrentlyForkedHistory([
    r.sharedPrompt, r.sharedAnswer, r.chatPrompt, r.chatAnswer, exitStamp('a2'),
    r.terminalPrompt, r.terminalAnswer,
  ]);

  assert.deepEqual(texts, [...SHARED_TURN, 'chat prompt', 'chat answer']);
});

test('background task notifications sharing a parent are not mistaken for an edit', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-task-notifications-'));
  const sessionId = 'claude-task-notification-session';

  try {
    const transcriptPath = path.join(tempRoot, `${sessionId}.jsonl`);
    // Claude Code delivers a background task's completion as a user row it
    // wrote itself (`promptSource: "system"`), and a second task reporting
    // later hangs off the same parent as the first. That is the exact shape
    // of an edit — two prompts under one parent — except nobody edited
    // anything, and everything the conversation did after the first notice
    // descends from it.
    const notification = (uuid: string, parentUuid: string, taskId: string, timestamp: string) => ({
      type: 'user', uuid, parentUuid, sessionId, timestamp,
      promptSource: 'system', origin: { kind: 'task-notification' },
      message: { role: 'user', content: `<task-notification>\n<task-id>${taskId}</task-id>\n<status>completed</status>\n</task-notification>` },
    });
    const rows = [
      {
        type: 'user', uuid: 'q1', parentUuid: null, sessionId,
        timestamp: '2026-09-24T10:00:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'run two jobs in the background' }] },
      },
      {
        type: 'assistant', uuid: 'qa1', parentUuid: 'q1', sessionId,
        timestamp: '2026-09-24T10:00:01.000Z',
        message: { role: 'assistant', model: 'claude-opus-5', content: [{ type: 'text', text: 'both launched' }] },
      },
      notification('n1', 'qa1', 'job-1', '2026-09-24T10:05:00.000Z'),
      {
        type: 'assistant', uuid: 'qa2', parentUuid: 'n1', sessionId,
        timestamp: '2026-09-24T10:05:01.000Z',
        message: { role: 'assistant', model: 'claude-opus-5', content: [{ type: 'text', text: 'job one is done, carrying on' }] },
      },
      {
        type: 'user', uuid: 'q2', parentUuid: 'qa2', sessionId,
        timestamp: '2026-09-24T10:06:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'good, what did it find' }] },
      },
      {
        type: 'assistant', uuid: 'qa3', parentUuid: 'q2', sessionId,
        timestamp: '2026-09-24T10:06:01.000Z',
        message: { role: 'assistant', model: 'claude-opus-5', content: [{ type: 'text', text: 'it found three things' }] },
      },
      // The second task reports back onto the same parent as the first.
      notification('n2', 'qa1', 'job-2', '2026-09-24T10:30:00.000Z'),
      {
        type: 'assistant', uuid: 'qa4', parentUuid: 'n2', sessionId,
        timestamp: '2026-09-24T10:30:01.000Z',
        message: { role: 'assistant', model: 'claude-opus-5', content: [{ type: 'text', text: 'job two is done as well' }] },
      },
    ];
    await writeFile(transcriptPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(sessionId, 'claude', tempRoot, 'Task notification session', now, now, transcriptPath);

      const history = await new ClaudeSessionsProvider().fetchHistory(sessionId, { providerSessionId: sessionId });
      const texts = history.messages.map((message) => message.content);

      // Nothing under the first notification was abandoned: the answer to it,
      // the user's follow-up and its answer all stay, in order, ahead of the
      // second task's report.
      for (const expected of ['job one is done, carrying on', 'good, what did it find', 'it found three things', 'job two is done as well']) {
        assert.ok(texts.includes(expected), `history must keep "${expected}", got ${JSON.stringify(texts)}`);
      }
      assert.ok(
        texts.indexOf('it found three things') < texts.indexOf('job two is done as well'),
        'the conversation after the first notice comes before the second task\'s report',
      );
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

const TASK_NOTE_SESSION_ID = 'claude-task-note-session';
const TASK_NOTE_TOOL_USE_ID = 'toolu_background_build';

/**
 * How CLI builds mark a task notification they write into the transcript: the
 * current CLI (2.1.303), the SDK-bundled 2.1.165 that Chat falls back to, the
 * builds that only set `origin` (2.1.85 to 2.1.110), and older builds that mark
 * it with nothing but its text.
 */
const TASK_NOTE_MARKINGS: Record<string, object> = {
  'promptSource "system"': { promptSource: 'system', origin: { kind: 'task-notification' } },
  'origin with promptSource "sdk"': { promptSource: 'sdk', origin: { kind: 'task-notification' } },
  'origin only': { origin: { kind: 'task-notification' } },
  'no marker': {},
};

/** Timestamps in the order rows are built, since history is sorted by them. */
let taskNoteClock = 0;
const nextTaskNoteTimestamp = () => new Date(Date.UTC(2026, 9, 19, 10, 0, taskNoteClock++)).toISOString();

/**
 * Rows of a Chat session that started a background build, shaped after the
 * transcripts the real CLI writes through the Agent SDK. A run resumed while
 * the build is still going first writes a `stopped` note for it, and the
 * prompt it was started for hangs off that note.
 */
const taskNoteRow = {
  prompt: (uuid: string, parentUuid: string | null, text: string) => ({
    type: 'user', uuid, parentUuid, sessionId: TASK_NOTE_SESSION_ID, timestamp: nextTaskNoteTimestamp(),
    promptSource: 'sdk', message: { role: 'user', content: text },
  }),
  reply: (uuid: string, parentUuid: string, text: string) => ({
    type: 'assistant', uuid, parentUuid, sessionId: TASK_NOTE_SESSION_ID, timestamp: nextTaskNoteTimestamp(),
    message: { role: 'assistant', model: 'claude-opus-5', content: [{ type: 'text', text }] },
  }),
  note: (uuid: string, parentUuid: string | null, status: string, marking: object) => ({
    type: 'user', uuid, parentUuid, sessionId: TASK_NOTE_SESSION_ID, timestamp: nextTaskNoteTimestamp(),
    ...marking,
    message: {
      role: 'user',
      content: [
        '<task-notification>',
        '<task-id>bbuild1</task-id>',
        `<tool-use-id>${TASK_NOTE_TOOL_USE_ID}</tool-use-id>`,
        `<status>${status}</status>`,
        `<summary>Background command "Build" ${status}</summary>`,
        '</task-notification>',
      ].join('\n'),
    },
  }),
  stamp: (leafUuid: string) => ({
    type: 'last-prompt', lastPrompt: 'redacted', leafUuid, sessionId: TASK_NOTE_SESSION_ID,
  }),
};

const taskNoteLaunchRows = () => [
  taskNoteRow.prompt('p1', null, 'build it in the background'),
  {
    type: 'assistant', uuid: 'a1', parentUuid: 'p1', sessionId: TASK_NOTE_SESSION_ID,
    timestamp: nextTaskNoteTimestamp(),
    message: {
      role: 'assistant', model: 'claude-opus-5',
      content: [{ type: 'tool_use', id: TASK_NOTE_TOOL_USE_ID, name: 'Bash', input: { command: 'npm run build', run_in_background: true } }],
    },
  },
  {
    type: 'user', uuid: 'r1', parentUuid: 'a1', sessionId: TASK_NOTE_SESSION_ID,
    timestamp: nextTaskNoteTimestamp(),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: TASK_NOTE_TOOL_USE_ID, content: 'Command running in background with ID: bbuild1.' }] },
    toolUseResult: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'bbuild1' },
  },
  taskNoteRow.reply('a2', 'r1', 'The build is running.'),
  taskNoteRow.stamp('a2'),
];

/** The text turns history shows; the notes themselves fold onto the Bash card. */
async function readTaskNoteHistory(rows: object[]): Promise<unknown[]> {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-task-note-history-'));

  try {
    const transcriptPath = path.join(tempRoot, `${TASK_NOTE_SESSION_ID}.jsonl`);
    await writeFile(transcriptPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');

    let texts: unknown[] = [];
    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(TASK_NOTE_SESSION_ID, 'claude', tempRoot, 'Task note session', now, now, transcriptPath);

      const history = await new ClaudeSessionsProvider({ getLiveRunStartTime: () => null }).fetchHistory(
        TASK_NOTE_SESSION_ID,
        { providerSessionId: TASK_NOTE_SESSION_ID },
      );
      texts = history.messages.filter((message) => message.kind === 'text').map((message) => message.content);
    });
    return texts;
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

const TASK_NOTE_LAUNCH_TURN = ['build it in the background', 'The build is running.'];

test('a late task notification does not hide the conversation a resumed run went on to have', { concurrency: false }, async () => {
  const r = taskNoteRow;
  const marking = TASK_NOTE_MARKINGS['promptSource "system"'];
  // The process that launched the build waits for it after its turn. Chat
  // resumes the session in a new process meanwhile, which reports the build
  // `stopped` under the same leaf and carries on. When the build finishes, the
  // first process writes its own report under that leaf too, answers it, and
  // exits last, so the resume chain runs through that report.
  const texts = await readTaskNoteHistory([
    ...taskNoteLaunchRows(),
    r.note('n1', 'a2', 'stopped', marking), r.prompt('p2', 'n1', 'what changed?'), r.reply('a3', 'p2', 'Two files changed.'),
    r.stamp('a3'),
    r.note('n2', 'a2', 'completed', marking), r.reply('a4', 'n2', 'The build passed.'),
    r.stamp('a4'),
  ]);

  assert.deepEqual(texts, [...TASK_NOTE_LAUNCH_TURN, 'what changed?', 'Two files changed.', 'The build passed.']);
});

for (const markingName of ['origin with promptSource "sdk"', 'origin only', 'no marker']) {
  test(`a late task notification marked by ${markingName} is not mistaken for an edit`, { concurrency: false }, async () => {
    const r = taskNoteRow;
    // Older builds write no `stopped` note on resume, so the late report lands
    // beside the prompt itself rather than beside another note.
    const texts = await readTaskNoteHistory([
      ...taskNoteLaunchRows(),
      r.prompt('p2', 'a2', 'what changed?'), r.reply('a3', 'p2', 'Two files changed.'),
      r.stamp('a3'),
      r.note('n2', 'a2', 'completed', TASK_NOTE_MARKINGS[markingName]), r.reply('a4', 'n2', 'The build passed.'),
      r.stamp('a4'),
    ]);

    assert.deepEqual(texts, [...TASK_NOTE_LAUNCH_TURN, 'what changed?', 'Two files changed.', 'The build passed.']);
  });
}

test('an edited prompt that followed a task note replaces the original', { concurrency: false }, async () => {
  const r = taskNoteRow;
  const marking = TASK_NOTE_MARKINGS['promptSource "system"'];
  // The edit resumes through `a2`, past the note the original prompt hangs
  // off, and the edited run reports the build `stopped` again before the
  // replacement. The two prompts never share a parent; the two notes do.
  const texts = await readTaskNoteHistory([
    ...taskNoteLaunchRows(),
    r.note('n1', 'a2', 'stopped', marking), r.prompt('p2', 'n1', 'what changed?'), r.reply('a3', 'p2', 'Two files changed.'),
    r.stamp('a3'),
    r.note('n1b', 'a2', 'stopped', marking), r.prompt('p2b', 'n1b', 'what changed, file by file?'),
    r.reply('a3b', 'p2b', 'src/a.ts and src/b.ts changed.'),
    r.stamp('a3b'),
  ]);

  assert.deepEqual(texts, [...TASK_NOTE_LAUNCH_TURN, 'what changed, file by file?', 'src/a.ts and src/b.ts changed.']);
});

test('an edited auto-continuation prompt replaces the original', { concurrency: false }, async () => {
  const r = taskNoteRow;
  // After a plan the CLI sends the "implement it" turn itself, marked with an
  // `auto-continuation` origin, and counts it as the user's own prompt. Editing
  // it from Chat puts the replacement under the same parent.
  const texts = await readTaskNoteHistory([
    ...taskNoteLaunchRows(),
    { ...r.prompt('p2', 'a2', 'Implement this plan.'), promptSource: undefined, origin: { kind: 'auto-continuation' } },
    r.reply('a3', 'p2', 'Implementing it.'),
    r.stamp('a3'),
    r.prompt('p2b', 'a2', 'Implement only step one.'), r.reply('a3b', 'p2b', 'Step one done.'),
    r.stamp('a3b'),
  ]);

  assert.deepEqual(texts, [...TASK_NOTE_LAUNCH_TURN, 'Implement only step one.', 'Step one done.']);
});

test('an edited prompt typed in the CLI replaces the original', { concurrency: false }, async () => {
  const r = taskNoteRow;
  // Prompts typed in the CLI carry `promptSource: "typed"` and a `human`
  // origin. They are the user's own, so when one is replaced (a rewind in the
  // CLI, or an edit from Chat) the replacement under the same parent wins.
  const typed = { promptSource: 'typed', origin: { kind: 'human' } };
  const texts = await readTaskNoteHistory([
    ...taskNoteLaunchRows(),
    { ...r.prompt('p2', 'a2', 'what changed?'), ...typed }, r.reply('a3', 'p2', 'Two files changed.'),
    r.stamp('a3'),
    { ...r.prompt('p2b', 'a2', 'what changed, file by file?'), ...typed },
    r.reply('a3b', 'p2b', 'src/a.ts and src/b.ts changed.'),
    r.stamp('a3b'),
  ]);

  assert.deepEqual(texts, [...TASK_NOTE_LAUNCH_TURN, 'what changed, file by file?', 'src/a.ts and src/b.ts changed.']);
});

test('an edited prompt that followed a chain of task notes replaces the original', { concurrency: false }, async () => {
  const r = taskNoteRow;
  const marking = TASK_NOTE_MARKINGS['promptSource "system"'];
  // A resumed run writes a `stopped` note for each background task it cannot
  // see, each under the one before, and the prompt hangs off the last of them.
  // Both notes here report the one build, so they fold onto its card.
  const texts = await readTaskNoteHistory([
    ...taskNoteLaunchRows(),
    r.note('n1', 'a2', 'stopped', marking), r.note('n2', 'n1', 'stopped', marking),
    r.prompt('p2', 'n2', 'what changed?'), r.reply('a3', 'p2', 'Two files changed.'),
    r.stamp('a3'),
    r.note('n1b', 'a2', 'stopped', marking), r.note('n2b', 'n1b', 'stopped', marking),
    r.prompt('p2b', 'n2b', 'what changed, file by file?'), r.reply('a3b', 'p2b', 'src/a.ts and src/b.ts changed.'),
    r.stamp('a3b'),
  ]);

  assert.deepEqual(texts, [...TASK_NOTE_LAUNCH_TURN, 'what changed, file by file?', 'src/a.ts and src/b.ts changed.']);
});

test('an edited prompt under a note that starts the transcript replaces the original', { concurrency: false }, async () => {
  const r = taskNoteRow;
  const marking = TASK_NOTE_MARKINGS['promptSource "system"'];
  // With no row above the note to pair them by, the two prompts pair under the
  // note itself. There is no Bash card here, so the note shows as text.
  const texts = await readTaskNoteHistory([
    r.note('n0', null, 'completed', marking),
    r.prompt('p2', 'n0', 'what changed?'), r.reply('a3', 'p2', 'Two files changed.'),
    r.stamp('a3'),
    r.prompt('p2b', 'n0', 'what changed, file by file?'), r.reply('a3b', 'p2b', 'src/a.ts and src/b.ts changed.'),
    r.stamp('a3b'),
  ]);

  assert.deepEqual(
    texts.filter((text) => !String(text).startsWith('<task-notification>')),
    ['what changed, file by file?', 'src/a.ts and src/b.ts changed.'],
  );
});

test('task notes that are each other\'s parent neither hang history nor drop rows', { concurrency: false }, async () => {
  const r = taskNoteRow;
  const marking = TASK_NOTE_MARKINGS['promptSource "system"'];
  // Damaged rows can make two notes point at each other. Walking up past the
  // notes must stop there instead of looping forever. Such a loop never yields
  // to the event loop, so it shows up as a hung run rather than a failure.
  const texts = await readTaskNoteHistory([
    ...taskNoteLaunchRows(),
    r.note('c1', 'c2', 'stopped', marking), r.note('c2', 'c1', 'stopped', marking),
    r.prompt('p2', 'c1', 'what changed?'), r.reply('a3', 'p2', 'Two files changed.'),
    r.prompt('p3', 'a2', 'is it done?'), r.reply('a4', 'p3', 'Not yet.'),
    r.stamp('a4'),
  ]);

  assert.deepEqual(texts, [...TASK_NOTE_LAUNCH_TURN, 'what changed?', 'Two files changed.', 'is it done?', 'Not yet.']);
});

test('parallel tool calls are not mistaken for an edit', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-parallel-tools-'));
  const sessionId = 'claude-parallel-session';

  try {
    const transcriptPath = path.join(tempRoot, `${sessionId}.jsonl`);
    // One assistant turn issuing two tools: each tool_result parents onto the
    // same row, so this row has two children — a branch point that must not be
    // pruned, or tool output disappears from every transcript in the app.
    const rows = [
      {
        type: 'user', uuid: 'p1', parentUuid: null, sessionId,
        timestamp: '2026-08-23T10:00:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'do two things' }] },
      },
      {
        type: 'assistant', uuid: 'pa1', parentUuid: 'p1', sessionId,
        timestamp: '2026-08-23T10:00:01.000Z',
        message: {
          role: 'assistant', model: 'claude-opus-5',
          content: [{ type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/a' } }],
        },
      },
      {
        type: 'user', uuid: 'pr1', parentUuid: 'pa1', sessionId,
        timestamp: '2026-08-23T10:00:02.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'contents of a' }] },
      },
      {
        type: 'user', uuid: 'pr2', parentUuid: 'pa1', sessionId,
        timestamp: '2026-08-23T10:00:03.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-2', content: 'contents of b' }] },
      },
    ];
    await writeFile(transcriptPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(sessionId, 'claude', tempRoot, 'Parallel tools', now, now, transcriptPath);

      const history = await new ClaudeSessionsProvider().fetchHistory(sessionId, {
        providerSessionId: sessionId,
      });

      assert.equal(
        history.messages.some((message) => message.content === 'do two things'),
        true,
      );
      const toolRow = history.messages.find((message) => message.kind === 'tool_use');
      assert.ok(toolRow, 'the tool call survives');
      assert.equal(toolRow?.toolResult?.content, 'contents of a');
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('resolving an edit anchor returns the assistant turn before it', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-edit-anchor-'));

  try {
    const transcriptPath = await writeEditedTranscript(tempRoot);

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(EDIT_SESSION_ID, 'claude', tempRoot, 'Edited session', now, now, transcriptPath);
      const provider = new ClaudeSessionsProvider();

      // Resuming is inclusive of the row it names, so replacing `u2b` must
      // resume through `a1` — naming `u2b` itself would leave the prompt being
      // replaced in context.
      assert.deepEqual(
        await provider.resolveEditAnchor(EDIT_SESSION_ID, 'u2b'),
        { found: true, resumeThroughId: 'a1' },
      );

      // Nothing precedes the first prompt, so the conversation starts over.
      assert.deepEqual(
        await provider.resolveEditAnchor(EDIT_SESSION_ID, 'u1'),
        { found: true, resumeThroughId: null },
      );

      assert.deepEqual(
        await provider.resolveEditAnchor(EDIT_SESSION_ID, 'not-in-transcript'),
        { found: false, resumeThroughId: null },
      );
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('user turns carry the transcript uuid so they can be edited', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-anchor-ids-'));

  try {
    const transcriptPath = await writeEditedTranscript(tempRoot);

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(EDIT_SESSION_ID, 'claude', tempRoot, 'Edited session', now, now, transcriptPath);

      const history = await new ClaudeSessionsProvider().fetchHistory(EDIT_SESSION_ID, {
        providerSessionId: EDIT_SESSION_ID,
      });

      const userRows = history.messages.filter((message) => message.role === 'user');
      assert.deepEqual(
        userRows.map((message) => message.transcriptAnchorId),
        ['u1', 'u2b'],
      );
      // Assistant rows are never an anchor: the UI only offers editing on a
      // turn the user typed.
      assert.equal(
        history.messages.some((message) => message.role !== 'user' && message.transcriptAnchorId),
        false,
      );
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('resolving an edit anchor skips rows that are not conversation turns', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-anchor-skip-'));
  const sessionId = 'claude-anchor-skip-session';

  try {
    const transcriptPath = path.join(tempRoot, `${sessionId}.jsonl`);
    // An attachment row sits between the assistant turn and the next prompt.
    // Resuming names an assistant message, so the walk has to pass over it —
    // naming the attachment would resume at something the SDK cannot address.
    const rows = [
      {
        type: 'user', uuid: 'su1', parentUuid: null, sessionId,
        timestamp: '2026-08-23T10:00:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      },
      {
        type: 'assistant', uuid: 'sa1', parentUuid: 'su1', sessionId,
        timestamp: '2026-08-23T10:00:01.000Z',
        message: { role: 'assistant', model: 'claude-opus-5', content: [{ type: 'text', text: 'hi' }] },
      },
      {
        type: 'attachment', uuid: 'sat1', parentUuid: 'sa1', sessionId,
        timestamp: '2026-08-23T10:00:02.000Z',
      },
      {
        type: 'user', uuid: 'su2', parentUuid: 'sat1', sessionId,
        timestamp: '2026-08-23T10:00:03.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'second prompt' }] },
      },
    ];
    await writeFile(transcriptPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(sessionId, 'claude', tempRoot, 'Anchor skip', now, now, transcriptPath);

      assert.deepEqual(
        await new ClaudeSessionsProvider().resolveEditAnchor(sessionId, 'su2'),
        { found: true, resumeThroughId: 'sa1' },
      );
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// buildLookupMap
// ---------------------------------------------------------------------------

test('buildLookupMap returns first-seen value when key appears multiple times', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'claude-lookup-'));
  const filePath = path.join(tmp, 'history.jsonl');
  try {
    await writeFile(
      filePath,
      [
        JSON.stringify({ sessionId: 's1', display: 'first-message' }),
        JSON.stringify({ sessionId: 's1', display: 'second-message' }),
        JSON.stringify({ sessionId: 's2', display: 'only-message' }),
      ].join('\n'),
      'utf8',
    );

    const map = await buildLookupMap(filePath, 'sessionId', 'display');

    assert.equal(map.size, 2);
    assert.equal(map.get('s1'), 'first-message');
    assert.equal(map.get('s2'), 'only-message');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('buildLookupMap returns empty map for missing file', async () => {
  const map = await buildLookupMap(path.join(os.tmpdir(), 'does-not-exist.jsonl'), 'k', 'v');
  assert.equal(map.size, 0);
});

test('buildLookupMap returns empty map for empty file', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'claude-lookup-'));
  const filePath = path.join(tmp, 'empty.jsonl');
  try {
    await writeFile(filePath, '', 'utf8');
    const map = await buildLookupMap(filePath, 'k', 'v');
    assert.equal(map.size, 0);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('buildLookupMap skips rows with non-string key or value', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'claude-lookup-'));
  const filePath = path.join(tmp, 'history.jsonl');
  try {
    await writeFile(
      filePath,
      [
        JSON.stringify({ sessionId: 123, display: 'not-a-string-key' }),
        JSON.stringify({ sessionId: 's1', display: 456 }),
        JSON.stringify({ sessionId: 's1', display: 'valid-entry' }),
      ].join('\n'),
      'utf8',
    );

    const map = await buildLookupMap(filePath, 'sessionId', 'display');
    assert.equal(map.size, 1);
    assert.equal(map.get('s1'), 'valid-entry');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// extractSessionTitle — tested via synchronizeFile
// ---------------------------------------------------------------------------

test('synchronizeFile uses ai-title from JSONL when no DB custom_name exists', { concurrency: false }, async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'claude-sync-aititle-'));
  const workspacePath = path.join(tmp, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tmp);

  try {
    // Create ~/.claude/history.jsonl with a competing display name.
    const claudeHome = path.join(tmp, '.claude');
    await mkdir(claudeHome, { recursive: true });
    await writeFile(
      path.join(claudeHome, 'history.jsonl'),
      JSON.stringify({ sessionId: 'test-session-1', display: 'user-first-prompt-from-history' }) + '\n',
      'utf8',
    );

    // Write session JSONL with ai-title before last-prompt.
    await writeSessionJsonl(workspacePath, 'test-session-1.jsonl', [
      JSON.stringify({ type: 'ai-title', aiTitle: 'AI generated title', sessionId: 'test-session-1' }),
      JSON.stringify({
        parentUuid: 'msg-1',
        isSidechain: false,
        message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
        type: 'assistant',
        uuid: 'msg-2',
      }),
      JSON.stringify({ type: 'last-prompt', lastPrompt: 'first prompt', sessionId: 'test-session-1' }),
    ]);

    await withIsolatedDatabase(async () => {
      const synchronizer = new ClaudeSessionSynchronizer();
      const result = await synchronizer.synchronizeFile(
        path.join(workspacePath, 'test-session-1.jsonl'),
      );

      assert.ok(result, 'synchronizeFile should return a session id');
      const session = sessionsDb.getSessionById(result!);
      assert.equal(session?.custom_name, 'AI generated title');
    });
  } finally {
    restoreHomeDir();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('synchronizeFile uses custom-title from JSONL when no DB custom_name and no ai-title', { concurrency: false }, async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'claude-sync-customtitle-'));
  const workspacePath = path.join(tmp, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tmp);

  try {
    const claudeHome = path.join(tmp, '.claude');
    await mkdir(claudeHome, { recursive: true });
    await writeFile(path.join(claudeHome, 'history.jsonl'), '', 'utf8');

    await writeSessionJsonl(workspacePath, 'test-session-1.jsonl', [
      JSON.stringify({
        parentUuid: 'msg-1',
        isSidechain: false,
        message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
        type: 'assistant',
        uuid: 'msg-2',
      }),
      JSON.stringify({ type: 'custom-title', customTitle: 'Renamed via cli', sessionId: 'test-session-1' }),
      JSON.stringify({ type: 'last-prompt', lastPrompt: 'first prompt', sessionId: 'test-session-1' }),
    ]);

    await withIsolatedDatabase(async () => {
      const synchronizer = new ClaudeSessionSynchronizer();
      const result = await synchronizer.synchronizeFile(
        path.join(workspacePath, 'test-session-1.jsonl'),
      );

      assert.ok(result);
      const session = sessionsDb.getSessionById(result!);
      assert.equal(session?.custom_name, 'Renamed via cli');
    });
  } finally {
    restoreHomeDir();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('synchronizeFile falls back to history.jsonl display when JSONL has no title events', { concurrency: false }, async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'claude-sync-fallback-'));
  const workspacePath = path.join(tmp, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tmp);

  try {
    const claudeHome = path.join(tmp, '.claude');
    await mkdir(claudeHome, { recursive: true });
    await writeFile(
      path.join(claudeHome, 'history.jsonl'),
      JSON.stringify({ sessionId: 'test-session-1', display: 'fallback display name' }) + '\n',
      'utf8',
    );

    // Session JSONL with NO ai-title, custom-title, or last-prompt.
    await writeSessionJsonl(workspacePath, 'test-session-1.jsonl', [
      JSON.stringify({
        parentUuid: 'msg-1',
        isSidechain: false,
        message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
        type: 'assistant',
        uuid: 'msg-2',
      }),
    ]);

    await withIsolatedDatabase(async () => {
      const synchronizer = new ClaudeSessionSynchronizer();
      const result = await synchronizer.synchronizeFile(
        path.join(workspacePath, 'test-session-1.jsonl'),
      );

      assert.ok(result);
      const session = sessionsDb.getSessionById(result!);
      assert.equal(session?.custom_name, 'fallback display name');
    });
  } finally {
    restoreHomeDir();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('synchronizeFile falls back to Untitled Claude Session when all sources are empty', { concurrency: false }, async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'claude-sync-untitled-'));
  const workspacePath = path.join(tmp, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tmp);

  try {
    const claudeHome = path.join(tmp, '.claude');
    await mkdir(claudeHome, { recursive: true });
    await writeFile(path.join(claudeHome, 'history.jsonl'), '', 'utf8');

    // Session JSONL with NO title events at all.
    await writeSessionJsonl(workspacePath, 'test-session-1.jsonl', [
      JSON.stringify({
        parentUuid: 'msg-1',
        isSidechain: false,
        message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
        type: 'assistant',
        uuid: 'msg-2',
      }),
    ]);

    await withIsolatedDatabase(async () => {
      const synchronizer = new ClaudeSessionSynchronizer();
      const result = await synchronizer.synchronizeFile(
        path.join(workspacePath, 'test-session-1.jsonl'),
      );

      assert.ok(result);
      const session = sessionsDb.getSessionById(result!);
      assert.equal(session?.custom_name, 'Untitled Claude Session');
    });
  } finally {
    restoreHomeDir();
    await rm(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Priority: DB custom_name > JSONL title > history.jsonl
// ---------------------------------------------------------------------------

test('synchronizeFile preserves existing DB custom_name regardless of JSONL and history.jsonl', { concurrency: false }, async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'claude-sync-dbwins-'));
  const workspacePath = path.join(tmp, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tmp);

  try {
    const claudeHome = path.join(tmp, '.claude');
    await mkdir(claudeHome, { recursive: true });
    await writeFile(
      path.join(claudeHome, 'history.jsonl'),
      JSON.stringify({ sessionId: 'test-session-1', display: 'history-display-name' }) + '\n',
      'utf8',
    );

    // Write session JSONL with competing ai-title.
    await writeSessionJsonl(workspacePath, 'test-session-1.jsonl', [
      JSON.stringify({ type: 'ai-title', aiTitle: 'JSONL ai title', sessionId: 'test-session-1' }),
      JSON.stringify({ type: 'last-prompt', lastPrompt: 'first prompt', sessionId: 'test-session-1' }),
    ]);

    await withIsolatedDatabase(async () => {
      // Pre-seed the DB with a custom_name set via CloudCLI sidebar rename.
      sessionsDb.createSession(
        'test-session-1',
        'claude',
        workspacePath,
        'Sidebar custom name',
      );

      const synchronizer = new ClaudeSessionSynchronizer();
      const result = await synchronizer.synchronizeFile(
        path.join(workspacePath, 'test-session-1.jsonl'),
      );

      assert.ok(result);
      const session = sessionsDb.getSessionById(result!);
      // DB custom_name must win over JSONL ai-title AND history.jsonl display.
      assert.equal(session?.custom_name, 'Sidebar custom name');
    });
  } finally {
    restoreHomeDir();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('synchronizeFile does NOT treat "Untitled Claude Session" in DB as a real custom_name', { concurrency: false }, async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'claude-sync-untitled-db-'));
  const workspacePath = path.join(tmp, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tmp);

  try {
    const claudeHome = path.join(tmp, '.claude');
    await mkdir(claudeHome, { recursive: true });
    await writeFile(path.join(claudeHome, 'history.jsonl'), '', 'utf8');

    // Session JSONL with an ai-title that should win over the DB default.
    await writeSessionJsonl(workspacePath, 'test-session-1.jsonl', [
      JSON.stringify({ type: 'ai-title', aiTitle: 'Real AI title from JSONL', sessionId: 'test-session-1' }),
      JSON.stringify({ type: 'last-prompt', lastPrompt: 'first prompt', sessionId: 'test-session-1' }),
    ]);

    await withIsolatedDatabase(async () => {
      // Seed with the default fallback name — should be ignored.
      sessionsDb.createSession(
        'test-session-1',
        'claude',
        workspacePath,
        'Untitled Claude Session',
      );

      const synchronizer = new ClaudeSessionSynchronizer();
      const result = await synchronizer.synchronizeFile(
        path.join(workspacePath, 'test-session-1.jsonl'),
      );

      assert.ok(result);
      const session = sessionsDb.getSessionById(result!);
      assert.equal(session?.custom_name, 'Real AI title from JSONL');
    });
  } finally {
    restoreHomeDir();
    await rm(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Edge cases
// ---------------------------------------------------------------------------

test('synchronizeFile skips subagent transcripts', { concurrency: false }, async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'claude-sync-subagent-'));
  const workspacePath = path.join(tmp, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tmp);

  try {
    const claudeHome = path.join(tmp, '.claude');
    await mkdir(claudeHome, { recursive: true });
    await writeFile(path.join(claudeHome, 'history.jsonl'), '', 'utf8');

    // Create a file whose path contains "subagents".
    const subagentsDir = path.join(workspacePath, 'test-session-1', 'subagents');
    await mkdir(subagentsDir, { recursive: true });
    await writeSessionJsonl(subagentsDir, 'agent-1.jsonl', [
      JSON.stringify({ type: 'ai-title', aiTitle: 'Subagent title', sessionId: 'test-session-1' }),
    ]);

    await withIsolatedDatabase(async () => {
      const synchronizer = new ClaudeSessionSynchronizer();
      const result = await synchronizer.synchronizeFile(
        path.join(subagentsDir, 'agent-1.jsonl'),
      );

      // Subagent transcripts should be silently skipped (return null).
      assert.equal(result, null);
    });
  } finally {
    restoreHomeDir();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('synchronizeFile skips non-jsonl files', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    const synchronizer = new ClaudeSessionSynchronizer();
    const result = await synchronizer.synchronizeFile('/tmp/not-a-jsonl.txt');
    assert.equal(result, null);
  });
});

// Regression tests: a single malformed JSONL line must not discard the rest of
// the file, and extractFirstValidJsonlData must release the file handle on
// every exit path. Both helpers back the per-provider session synchronizers.

test('buildLookupMap keeps entries after a malformed line instead of stopping there', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'jsonl-lookup-'));

  try {
    const filePath = path.join(tempRoot, 'history.jsonl');
    await writeFile(
      filePath,
      [
        JSON.stringify({ sessionId: 'session-before', title: 'Before the bad line' }),
        '{ this is not valid json',
        JSON.stringify({ sessionId: 'session-after', title: 'After the bad line' }),
        '',
      ].join('\n'),
      'utf8',
    );

    const lookup = await buildLookupMap(filePath, 'sessionId', 'title');

    assert.equal(lookup.get('session-before'), 'Before the bad line');
    assert.equal(lookup.get('session-after'), 'After the bad line', 'the entry after a malformed line must survive');
    assert.equal(lookup.size, 2);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('extractFirstValidJsonlData skips a malformed line and returns a later valid row', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'jsonl-extract-'));

  try {
    const filePath = path.join(tempRoot, 'session.jsonl');
    await writeFile(
      filePath,
      [
        '{ half-written line',
        JSON.stringify({ type: 'summary', sessionId: 'session-xyz' }),
        '',
      ].join('\n'),
      'utf8',
    );

    const result = await extractFirstValidJsonlData(filePath, (row) => {
      const record = row as Record<string, unknown>;
      return typeof record.sessionId === 'string' ? record.sessionId : null;
    });

    assert.equal(result, 'session-xyz');
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('extractFirstValidJsonlData closes the file stream on the no-match path', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'jsonl-fd-'));
  // Assert the helper calls close() explicitly rather than checking `destroyed`:
  // the no-match fixture reaches EOF and Node destroys the stream there anyway,
  // so `destroyed` stays true even without the finally block. Counting close()
  // calls is what actually fails if the cleanup is removed.
  let closeCalls = 0;
  let createdStreams = 0;
  const originalCreateReadStream = nodeFs.createReadStream;
  (nodeFs as { createReadStream: typeof nodeFs.createReadStream }).createReadStream = ((
    ...args: Parameters<typeof nodeFs.createReadStream>
  ) => {
    const stream = originalCreateReadStream(...args);
    createdStreams += 1;
    const originalClose = stream.close.bind(stream);
    stream.close = ((...closeArgs: Parameters<typeof stream.close>) => {
      closeCalls += 1;
      return originalClose(...closeArgs);
    }) as typeof stream.close;
    return stream;
  }) as typeof nodeFs.createReadStream;

  try {
    const filePath = path.join(tempRoot, 'session.jsonl');
    // Only malformed rows, so the extractor never matches and the function
    // returns null without ever hitting the success branch that used to be the
    // only place the stream was closed.
    await writeFile(filePath, ['{ bad one', '{ bad two', ''].join('\n'), 'utf8');

    const result = await extractFirstValidJsonlData(filePath, () => 'never');

    assert.equal(result, null);
    assert.equal(createdStreams, 1);
    assert.equal(closeCalls, 1, 'the read stream must be closed even when no row matches');
  } finally {
    (nodeFs as { createReadStream: typeof nodeFs.createReadStream }).createReadStream = originalCreateReadStream;
    await rm(tempRoot, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// A session started from CloudCLI: the placeholder name and Claude's title
// ---------------------------------------------------------------------------

/**
 * Sets up a session the way a chat started in CloudCLI leaves it: an app row
 * named after the first words of the first message, mapped to the provider
 * session whose transcript holds `transcriptRows`.
 */
async function withAppStartedSession(
  transcriptRows: string[],
  runTest: (context: { transcriptPath: string; synchronizer: ClaudeSessionSynchronizer }) => Promise<void>,
): Promise<void> {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'claude-sync-placeholder-'));
  const workspacePath = path.join(tmp, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tmp);

  try {
    await mkdir(path.join(tmp, '.claude'), { recursive: true });
    const transcriptPath = await writeSessionJsonl(workspacePath, 'test-session-1.jsonl', transcriptRows);

    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-session-1', 'claude', workspacePath, 'Look into the most', true);
      sessionsDb.assignProviderSessionId('app-session-1', 'test-session-1');
      await runTest({ transcriptPath, synchronizer: new ClaudeSessionSynchronizer() });
    });
  } finally {
    restoreHomeDir();
    await rm(tmp, { recursive: true, force: true });
  }
}

test('a session started from CloudCLI takes the title Claude writes', { concurrency: false }, async () => {
  await withAppStartedSession([
    JSON.stringify({ type: 'ai-title', aiTitle: 'Triage open GitHub issues', sessionId: 'test-session-1' }),
    JSON.stringify({ type: 'last-prompt', lastPrompt: 'use a new branch', sessionId: 'test-session-1' }),
  ], async ({ transcriptPath, synchronizer }) => {
    assert.equal(await synchronizer.synchronizeFile(transcriptPath), 'app-session-1');

    const session = sessionsDb.getSessionById('app-session-1');
    assert.equal(session?.custom_name, 'Triage open GitHub issues');
    assert.equal(session?.name_is_provisional, 0);
  });
});

// What the Claude CLI appends for `/rename`, and again every so often after it.
const cliRename = (title: string) => `${JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: 'test-session-1' })}\n`;
const aiTitleRow = JSON.stringify({ type: 'ai-title', aiTitle: 'Triage open GitHub issues', sessionId: 'test-session-1' });

test('a /rename in the Claude CLI renames a session that already has a name', { concurrency: false }, async () => {
  await withAppStartedSession([aiTitleRow], async ({ transcriptPath, synchronizer }) => {
    const nameAfterSync = async () => {
      await synchronizer.synchronizeFile(transcriptPath);
      return sessionsDb.getSessionById('app-session-1')?.custom_name;
    };
    assert.equal(await nameAfterSync(), 'Triage open GitHub issues');

    await appendFile(transcriptPath, cliRename('Release checklist'), 'utf8');
    assert.equal(await nameAfterSync(), 'Release checklist');

    // Renamed in the sidebar since. The CLI repeating its own title is not a rename.
    sessionsDb.updateSessionCustomName('app-session-1', 'Sidebar name');
    await appendFile(transcriptPath, cliRename('Release checklist'), 'utf8');
    assert.equal(await nameAfterSync(), 'Sidebar name');

    await appendFile(transcriptPath, cliRename('Final checklist'), 'utf8');
    assert.equal(await nameAfterSync(), 'Final checklist');
  });
});

test('a /rename reaches a session that was started in the terminal', { concurrency: false }, async () => {
  await withAppStartedSession([], async ({ transcriptPath, synchronizer }) => {
    // A session of its own, found on disk: no app row stands in front of it.
    sessionsDb.deleteSessionById('app-session-1');
    await appendFile(transcriptPath, `${aiTitleRow}\n`, 'utf8');
    assert.equal(await synchronizer.synchronizeFile(transcriptPath), 'test-session-1');

    await appendFile(transcriptPath, cliRename('Release checklist'), 'utf8');
    await synchronizer.synchronizeFile(transcriptPath);

    assert.equal(sessionsDb.getSessionById('test-session-1')?.custom_name, 'Release checklist');
  });
});

test('a CLI title found for the first time replaces a derived name but not a typed one', { concurrency: false }, async () => {
  // Both were indexed before CLI titles were remembered (cli_title is NULL).
  for (const [indexedName, expectedName] of [['Triage open GitHub issues', 'Release checklist'], ['Sidebar name', 'Sidebar name']]) {
    await withAppStartedSession([aiTitleRow], async ({ transcriptPath, synchronizer }) => {
      sessionsDb.updateSessionCustomName('app-session-1', indexedName);
      await appendFile(transcriptPath, cliRename('Release checklist'), 'utf8');

      await synchronizer.synchronizeFile(transcriptPath);
      assert.equal(sessionsDb.getSessionById('app-session-1')?.custom_name, expectedName);

      await appendFile(transcriptPath, cliRename('Final checklist'), 'utf8');
      await synchronizer.synchronizeFile(transcriptPath);
      assert.equal(sessionsDb.getSessionById('app-session-1')?.custom_name, 'Final checklist');
    });
  }
});

test('a name typed in the sidebar while the transcript is being read is kept', { concurrency: false }, async (t) => {
  await withAppStartedSession([aiTitleRow], async ({ transcriptPath, synchronizer }) => {
    await synchronizer.synchronizeFile(transcriptPath);
    await appendFile(transcriptPath, cliRename('Release checklist'), 'utf8');

    // The row is looked up before the titles are read, so this lands between the two.
    const findSession = sessionsDb.getSessionByProviderSessionId;
    const lookup = t.mock.method(sessionsDb, 'getSessionByProviderSessionId', (id: string) => {
      const session = findSession(id);
      sessionsDb.updateSessionCustomName('app-session-1', 'Sidebar name');
      return session;
    });
    await synchronizer.synchronizeFile(transcriptPath);
    lookup.mock.restore();
    assert.equal(sessionsDb.getSessionById('app-session-1')?.custom_name, 'Sidebar name');

    // Seen already, so the CLI repeating it is still not a rename.
    await appendFile(transcriptPath, cliRename('Release checklist'), 'utf8');
    await synchronizer.synchronizeFile(transcriptPath);
    assert.equal(sessionsDb.getSessionById('app-session-1')?.custom_name, 'Sidebar name');
  });
});

test('a sync that finishes late does not bring an older CLI title back', { concurrency: false }, async (t) => {
  await withAppStartedSession([aiTitleRow], async ({ transcriptPath, synchronizer }) => {
    await synchronizer.synchronizeFile(transcriptPath);
    await appendFile(transcriptPath, cliRename('Release checklist'), 'utf8');

    // Between this sync's reading of the transcript and its last write, a
    // newer rename is synced and the user names the session in the sidebar.
    const createSession = sessionsDb.createSession;
    const write = t.mock.method(sessionsDb, 'createSession', (...args: Parameters<typeof createSession>) => {
      sessionsDb.recordCliTitle('app-session-1', 'test-session-1', 'Final checklist', {
        previous: 'Release checklist',
        replacesName: 'Release checklist',
      });
      sessionsDb.updateSessionCustomName('app-session-1', 'Sidebar name');
      return createSession.apply(sessionsDb, args);
    });
    await synchronizer.synchronizeFile(transcriptPath);
    write.mock.restore();
    assert.equal(sessionsDb.getSessionById('app-session-1')?.cli_title, 'Final checklist');

    await appendFile(transcriptPath, cliRename('Final checklist'), 'utf8');
    await synchronizer.synchronizeFile(transcriptPath);
    assert.equal(sessionsDb.getSessionById('app-session-1')?.custom_name, 'Sidebar name');
  });
});

test('a CLI title is applied when another sync named the session first', { concurrency: false }, async (t) => {
  await withAppStartedSession([aiTitleRow], async ({ transcriptPath, synchronizer }) => {
    await appendFile(transcriptPath, cliRename('Release checklist'), 'utf8');

    // The other sync read the transcript before the rename was in it.
    const findSession = sessionsDb.getSessionByProviderSessionId;
    const lookup = t.mock.method(sessionsDb, 'getSessionByProviderSessionId', (id: string) => {
      const session = findSession(id);
      sessionsDb.adoptProviderSessionTitle('app-session-1', 'test-session-1', 'Triage open GitHub issues');
      return session;
    });
    await synchronizer.synchronizeFile(transcriptPath);
    lookup.mock.restore();

    assert.equal(sessionsDb.getSessionById('app-session-1')?.custom_name, 'Release checklist');
  });
});

test('a CLI title far from the end of a long transcript is known when the session is first indexed', { concurrency: false }, async () => {
  const longReply = JSON.stringify({ type: 'assistant', sessionId: 'test-session-1', text: 'x'.repeat(3 * 1024 * 1024) });
  await withAppStartedSession([cliRename('Release checklist').trimEnd(), longReply], async ({ transcriptPath, synchronizer }) => {
    // Found on disk, with no app row in front of it.
    sessionsDb.deleteSessionById('app-session-1');
    await synchronizer.synchronizeFile(transcriptPath);
    assert.equal(sessionsDb.getSessionById('test-session-1')?.custom_name, 'Release checklist');

    sessionsDb.updateSessionCustomName('test-session-1', 'Sidebar name');
    await appendFile(transcriptPath, cliRename('Release checklist'), 'utf8');
    await synchronizer.synchronizeFile(transcriptPath);

    assert.equal(sessionsDb.getSessionById('test-session-1')?.custom_name, 'Sidebar name');
  });
});

test('a chat cleared while its transcript is being read does not come back as a second session', { concurrency: false }, async (t) => {
  const title = JSON.stringify({ type: 'ai-title', aiTitle: 'Triage open GitHub issues', sessionId: 'test-session-1' });

  for (const transcriptRows of [[title], []]) {
    await withAppStartedSession(transcriptRows, async ({ transcriptPath, synchronizer }) => {
      // The row is looked up after the first check for a cleared chat and
      // before the title is read, so clearing here lands between the two.
      const findSession = sessionsDb.getSessionByProviderSessionId;
      const lookup = t.mock.method(sessionsDb, 'getSessionByProviderSessionId', (id: string) => {
        const session = findSession(id);
        sessionsDb.clearProviderSessionContext('app-session-1');
        return session;
      });
      try {
        assert.equal(await synchronizer.synchronizeFile(transcriptPath), null);
      } finally {
        lookup.mock.restore();
      }

      assert.equal(sessionsDb.getSessionById('test-session-1'), null);
      assert.equal(sessionsDb.getSessionById('app-session-1')?.custom_name, 'Look into the most');
      // The earlier part of the conversation can still be read back.
      assert.equal(sessionsDb.getClearedContextSegments('app-session-1')[0]?.jsonlPath, transcriptPath);
    });
  }
});

test('a /rename in the transcript wins over the generated title', { concurrency: false }, async () => {
  await withAppStartedSession([
    JSON.stringify({ type: 'custom-title', customTitle: 'Issue sweep', sessionId: 'test-session-1' }),
    JSON.stringify({ type: 'ai-title', aiTitle: 'Triage open GitHub issues', sessionId: 'test-session-1' }),
  ], async ({ transcriptPath, synchronizer }) => {
    await synchronizer.synchronizeFile(transcriptPath);

    assert.equal(sessionsDb.getSessionById('app-session-1')?.custom_name, 'Issue sweep');
  });
});

test('the placeholder stays while the transcript has no title, and a prompt never replaces it', { concurrency: false }, async () => {
  await withAppStartedSession([
    JSON.stringify({ type: 'last-prompt', lastPrompt: 'use a new branch', sessionId: 'test-session-1' }),
  ], async ({ transcriptPath, synchronizer }) => {
    await synchronizer.synchronizeFile(transcriptPath);

    const session = sessionsDb.getSessionById('app-session-1');
    assert.equal(session?.custom_name, 'Look into the most');
    // Still a placeholder, so the title is taken when Claude writes it later.
    assert.equal(session?.name_is_provisional, 1);

    await appendFile(
      transcriptPath,
      `${JSON.stringify({ type: 'ai-title', aiTitle: 'Triage open GitHub issues', sessionId: 'test-session-1' })}\n`,
      'utf8',
    );
    await synchronizer.synchronizeFile(transcriptPath);

    assert.equal(sessionsDb.getSessionById('app-session-1')?.custom_name, 'Triage open GitHub issues');
  });
});

test('a name typed in CloudCLI is kept when Claude titles the conversation afterwards', { concurrency: false }, async () => {
  await withAppStartedSession([
    JSON.stringify({ type: 'ai-title', aiTitle: 'Triage open GitHub issues', sessionId: 'test-session-1' }),
  ], async ({ transcriptPath, synchronizer }) => {
    sessionsDb.updateSessionCustomName('app-session-1', 'My own name');

    await synchronizer.synchronizeFile(transcriptPath);

    assert.equal(sessionsDb.getSessionById('app-session-1')?.custom_name, 'My own name');
  });
});

test('the title is found at the end of a transcript far longer than the part that is read', { concurrency: false }, async () => {
  // Three megabytes of conversation, then the title: only the tail is read.
  const longReply = JSON.stringify({
    type: 'assistant',
    sessionId: 'test-session-1',
    message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(64 * 1024) }] },
  });
  await withAppStartedSession([
    JSON.stringify({ type: 'ai-title', aiTitle: 'An early title', sessionId: 'test-session-1' }),
    ...Array.from({ length: 48 }, () => longReply),
    JSON.stringify({ type: 'ai-title', aiTitle: 'The latest title', sessionId: 'test-session-1' }),
    JSON.stringify({ type: 'last-prompt', lastPrompt: 'last words', sessionId: 'test-session-1' }),
  ], async ({ transcriptPath, synchronizer }) => {
    await synchronizer.synchronizeFile(transcriptPath);

    assert.equal(sessionsDb.getSessionById('app-session-1')?.custom_name, 'The latest title');
  });
});

test('a title row that starts exactly where the read tail starts is kept', { concurrency: false }, async () => {
  // The read covers the last 2 MB. The rename is its very first row, and the
  // generated title after it must not win because the rename was cut off.
  const tailBytes = 2 * 1024 * 1024;
  const rename = JSON.stringify({ type: 'custom-title', customTitle: 'Issue sweep', sessionId: 'test-session-1' });
  const generated = JSON.stringify({ type: 'ai-title', aiTitle: 'Triage open GitHub issues', sessionId: 'test-session-1' });
  const reply = (text: string) => JSON.stringify({ type: 'assistant', sessionId: 'test-session-1', text });

  await withAppStartedSession([reply('before the tail')], async ({ transcriptPath, synchronizer }) => {
    const head = `${(await readFile(transcriptPath, 'utf8')).trimEnd()}\n`;
    const fixedBytes = Buffer.byteLength(`${rename}\n${reply('')}\n${generated}\n`);
    const tail = `${rename}\n${reply('x'.repeat(tailBytes - fixedBytes))}\n${generated}\n`;
    assert.equal(Buffer.byteLength(tail), tailBytes);
    await writeFile(transcriptPath, head + tail);

    await synchronizer.synchronizeFile(transcriptPath);

    assert.equal(sessionsDb.getSessionById('app-session-1')?.custom_name, 'Issue sweep');
  });
});
