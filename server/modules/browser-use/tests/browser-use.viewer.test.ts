import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { WebSocket, WebSocketServer } from 'ws';

import { getViewerPageUrl, handleViewerWebSocket } from '../browser-use.viewer.js';

const VIEWER_SOCKET_PATH = '/api/browser-use/sessions/one/viewer/websockify';

async function listen(): Promise<{ server: WebSocketServer; port: number }> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  return { server, port: (server.address() as AddressInfo).port };
}

test('the viewer page address carries no credential', () => {
  const url = new URL(getViewerPageUrl('one'), 'http://localhost');
  assert.deepEqual([...url.searchParams.keys()].sort(), ['autoconnect', 'path', 'reconnect', 'resize']);
  assert.equal(url.searchParams.get('path'), VIEWER_SOCKET_PATH);
});

test('ending a session while its viewer is open closes the viewer instead of throwing', async () => {
  const websockify = await listen();
  const gateway = await listen();
  const viewer = {
    websockifyPort: websockify.port,
    websockifyOrigin: 'http://secret.invalid',
    socketDir: '/unused',
    openViews: 0,
    lastViewClosedAt: 0,
  };
  const viewClosed = new Promise<void>((resolve) => {
    gateway.server.on('connection', (socket) => {
      handleViewerWebSocket(socket, VIEWER_SOCKET_PATH, () => viewer, (sessionId) => {
        assert.equal(sessionId, 'one');
        resolve();
      });
    });
  });

  try {
    const upstreamConnected = once(websockify.server, 'connection');
    const client = new WebSocket(`ws://127.0.0.1:${gateway.port}`);
    const [upstream, request] = await upstreamConnected;
    assert.equal(request.headers.origin, 'http://secret.invalid');
    if (client.readyState !== WebSocket.OPEN) {
      await once(client, 'open');
    }

    assert.equal(viewer.openViews, 1);

    // A killed websockify drops the connection without a close frame, which reports code 1006.
    const closed = once(client, 'close');
    upstream.terminate();
    const [code] = await closed;
    assert.equal(code, 1011);
    await viewClosed;
    assert.equal(viewer.openViews, 0);
    assert.ok(viewer.lastViewClosedAt > 0);
  } finally {
    websockify.server.close();
    gateway.server.close();
  }
});
