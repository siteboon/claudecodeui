import assert from 'node:assert/strict';
import test from 'node:test';

import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';

const tab = () => {
  const frames: Array<Record<string, unknown>> = [];
  return { readyState: 1, frames, send: (data: string) => { frames.push(JSON.parse(data) as Record<string, unknown>); } };
};

const start = (connection: ReturnType<typeof tab> | null) => chatRunRegistry.startRun({
  appSessionId: 'handover', provider: 'claude', providerSessionId: null, connection: connection as never, userId: 1,
});

test('a run started without a socket keeps the tabs of the finished run it replaces', () => {
  chatRunRegistry.clearAll();
  const watching = tab();
  start(watching)!.writer.sendComplete({ exitCode: 0 });
  watching.frames.length = 0;

  // A queued turn: started by the server, over a process the first run held.
  start(null)!.writer.send({ kind: 'text', content: 'reply' } as never);

  assert.deepEqual(watching.frames.map((frame) => frame.content), ['reply']);
  chatRunRegistry.clearAll();
});
