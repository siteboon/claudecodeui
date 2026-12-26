import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase } from '@/modules/database/index.js';
import { handleChatConnection } from '@/modules/websocket/services/chat-websocket.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

/**
 * A send over a connection that had silently died (a phone that lost its
 * network) looked exactly like a slow start, and the composer had already
 * let go of the text. The gateway now confirms a send frame as soon as it
 * arrives, so the client can tell "not delivered" from "still starting".
 */

function createFakeSocket() {
  const socket = new EventEmitter() as EventEmitter & { readyState: number; OPEN: number; frames: Array<Record<string, unknown>>; send: (data: string) => void; close: () => void };
  socket.readyState = 1;
  socket.OPEN = 1;
  socket.frames = [];
  socket.send = (data: string) => { socket.frames.push(JSON.parse(data) as Record<string, unknown>); };
  socket.close = () => {};
  return socket;
}

test('a send frame with a client request id is confirmed first, before any work', async () => {
  const previous = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'chat-send-ack-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await initializeDatabase();
  try {
    const socket = createFakeSocket();
    handleChatConnection(socket as never, { user: { id: 1 } } as never, { runtime: { hasRuntime: () => true, run: async () => {} } } as never);
    socket.emit('message', JSON.stringify({ type: 'chat.send', sessionId: 'no-such-session', content: 'hello', clientRequestId: 'req-1' }));
    socket.emit('message', JSON.stringify({ type: 'chat.send', sessionId: 'no-such-session', content: 'no id' }));
    await new Promise((resolve) => { setTimeout(resolve, 50); });

    assert.deepEqual(
      { kind: socket.frames[0]?.kind, clientRequestId: socket.frames[0]?.clientRequestId, sessionId: socket.frames[0]?.sessionId },
      { kind: 'chat_send_received', clientRequestId: 'req-1', sessionId: 'no-such-session' },
    );
    assert.equal(socket.frames.filter((frame) => frame.kind === 'chat_send_received').length, 1, 'only a frame that asks for it is confirmed');
  } finally {
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
