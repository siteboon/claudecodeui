import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase } from '@/modules/database/index.js';
import { cursorRuntime } from '@/modules/providers/list/cursor/cursor-runtime.provider.js';
import { CursorSessionsProvider } from '@/modules/providers/list/cursor/cursor-sessions.provider.js';
import type { ProviderRuntimeContext } from '@/shared/index.js';

/**
 * Cursor's live stream carries each assistant message as text and each tool
 * call as an event of its own, and never says where a message ends. These run
 * the real Cursor runtime against a fake `cursor-agent` that prints a fixed
 * stream, and read the frames the chat would receive.
 */

type Frame = { kind?: string; content?: string };

const SESSION = 'cursor-native-1';

const assistantText = (text: string) => ({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'text', text }] },
  session_id: SESSION,
});

const toolCall = (subtype: 'started' | 'completed') => ({
  type: 'tool_call',
  subtype,
  call_id: 'call-1',
  tool_call: { readToolCall: subtype === 'started' ? { args: { path: 'notes.txt' } } : { result: { success: {} } } },
  session_id: SESSION,
});

const findEnvKey = (name: string) =>
  Object.keys(process.env).find((key) => key.toLowerCase() === name.toLowerCase()) || name;

/**
 * Runs one Cursor turn whose CLI prints `lines`, and returns the stream frames
 * sent to the chat, as `kind` or `kind:text`.
 */
async function runCursorTurn(lines: object[]): Promise<string[]> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const pathKey = findEnvKey('PATH');
  const previousPath = process.env[pathKey];
  const binDir = await mkdtemp(path.join(os.tmpdir(), 'cursor-message-boundary-'));
  const frames: Frame[] = [];

  // The fake CLI. `.cjs`, so a package.json `type: module` above the temp
  // directory cannot turn it into ESM.
  const output = lines.map((line) => `${JSON.stringify(line)}\n`).join('');
  await writeFile(path.join(binDir, 'cursor-agent.cjs'), `process.stdout.write(${JSON.stringify(output)});\n`, 'utf8');
  if (process.platform === 'win32') {
    await writeFile(path.join(binDir, 'cursor-agent.cmd'), '@echo off\r\nnode "%~dp0cursor-agent.cjs" %*\r\n', 'utf8');
  } else {
    const commandPath = path.join(binDir, 'cursor-agent');
    await writeFile(commandPath, '#!/bin/sh\nexec node "$(dirname "$0")/cursor-agent.cjs" "$@"\n', 'utf8');
    await chmod(commandPath, 0o755);
  }

  closeConnection();
  process.env.DATABASE_PATH = path.join(binDir, 'auth.db');
  process.env[pathKey] = `${binDir}${path.delimiter}${previousPath || ''}`;
  await initializeDatabase();

  try {
    const sessions = new CursorSessionsProvider();
    const runtimeContext: ProviderRuntimeContext = {
      resolveProviderSessionId: () => null,
      resolveResumeModel: async () => undefined,
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: '' }),
      normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
      isProviderInstalled: async () => true,
    };
    const writer = {
      userId: null,
      send: (message: unknown) => {
        frames.push(message as Frame);
      },
      setSessionId: () => undefined,
    };

    await cursorRuntime.run('hello', { sessionId: 'app-session', cwd: binDir }, writer, runtimeContext);
  } finally {
    closeConnection();
    process.env[pathKey] = previousPath;
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(binDir, { recursive: true, force: true });
  }

  return frames
    .filter((frame) => frame.kind === 'stream_delta' || frame.kind === 'stream_end' || frame.kind === 'complete')
    .map((frame) => (frame.kind === 'stream_delta' ? `stream_delta:${frame.content}` : String(frame.kind)));
}

test('cursor: the reply before a tool call is ended, so the next one starts a row of its own', async () => {
  const frames = await runCursorTurn([
    { type: 'system', subtype: 'init', session_id: SESSION },
    assistantText('Let me check the file.'),
    toolCall('started'),
    toolCall('completed'),
    assistantText('Found it.'),
    { type: 'result', subtype: 'success', session_id: SESSION },
  ]);

  // Without the stream_end both replies were streamed into one row and read
  // as "Let me check the file.Found it.".
  assert.deepEqual(frames, [
    'stream_delta:Let me check the file.',
    'stream_end',
    'stream_delta:Found it.',
    'complete',
  ]);
});

test('cursor: a tool call with no reply before it ends nothing', async () => {
  const frames = await runCursorTurn([
    { type: 'system', subtype: 'init', session_id: SESSION },
    toolCall('started'),
    toolCall('completed'),
    toolCall('started'),
    toolCall('completed'),
    assistantText('Done.'),
    { type: 'result', subtype: 'success', session_id: SESSION },
  ]);

  assert.deepEqual(frames, ['stream_delta:Done.', 'complete']);
});
