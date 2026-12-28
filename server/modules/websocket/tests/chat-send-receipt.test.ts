import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { handleChatConnection } from '@/modules/websocket/services/chat-websocket.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

type FakeSocket = EventEmitter & { readyState: number; frames: Array<Record<string, unknown>>; send: (data: string) => void; close: () => void };

function connect(userId: number, prompts: string[]): FakeSocket {
  const socket = new EventEmitter() as FakeSocket;
  socket.readyState = 1;
  socket.frames = [];
  socket.send = (data) => { socket.frames.push(JSON.parse(data)); };
  socket.close = () => {};
  handleChatConnection(socket as never, { user: { id: userId } } as never, {
    runtime: {
      hasRuntime: () => true,
      run: async (_provider: string, command: string) => { prompts.push(command); },
    },
  } as never);
  return socket;
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 30); });
const kinds = (socket: FakeSocket) => socket.frames.map((frame) => frame.kind);

test('a prompt that arrives again under its id is confirmed again and runs once', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'chat-send-receipt-'));
  const previousDatabasePath = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await initializeDatabase();

  try {
    sessionsDb.createAppSession('session-1', 'claude', directory);
    const prompts: string[] = [];
    const send = async (socket: FakeSocket, frame: Record<string, unknown>) => {
      socket.emit('message', JSON.stringify({ type: 'chat.send', sessionId: 'session-1', content: 'hello', options: {}, ...frame }));
      await settle();
    };

    const first = connect(1, prompts);
    await send(first, { clientRequestId: 'request-1' });
    assert.equal(kinds(first)[0], 'chat_send_received', 'confirmed before the turn starts');
    assert.equal(first.frames[0].clientRequestId, 'request-1');

    // The receipt never reached the browser, which reconnected and tried again.
    const second = connect(1, prompts);
    await send(second, { clientRequestId: 'request-1' });
    assert.deepEqual(kinds(second), ['chat_send_received']);
    assert.deepEqual(prompts, ['hello']);

    // The same text on purpose is another prompt; so is another user's id.
    await send(second, { clientRequestId: 'request-2' });
    await send(connect(2, prompts), { clientRequestId: 'request-1' });
    assert.equal(prompts.length, 3);

    // A client that sends no id gets no receipt and is served as before.
    const older = connect(1, prompts);
    await send(older, {});
    assert.equal(prompts.length, 4);
    assert.ok(!kinds(older).includes('chat_send_received'));

    // Arrived, but refused: both are said.
    const refused = connect(1, prompts);
    await send(refused, { clientRequestId: 'request-3', sessionId: 'gone' });
    assert.deepEqual(kinds(refused), ['chat_send_received', 'protocol_error']);
  } finally {
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(directory, { recursive: true, force: true });
  }
});
