import assert from 'node:assert/strict';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import test from 'node:test';

import { WebSocketServer } from 'ws';

import { verifyWebSocketClient } from '@/modules/websocket/services/websocket-auth.service.js';
import type { AuthenticatedWebSocketRequest } from '@/shared/types.js';

/** Sends one upgrade with a raw request target and resolves with the status line of the reply. */
function requestUpgrade(port: number, target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write([
        `GET ${target} HTTP/1.1`,
        'Host: localhost',
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Version: 13',
        'Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==',
        '',
        '',
      ].join('\r\n'));
    });
    // Without an answer the client would wait forever instead of failing the test.
    socket.setTimeout(2_000, () => socket.destroy(new Error(`No reply to the upgrade for ${target}`)));
    let reply = '';
    socket.on('data', (chunk) => { reply += String(chunk); });
    socket.on('error', reject);
    socket.on('close', () => resolve(reply.split('\r\n')[0]));
  });
}

test('an upgrade whose target is not a URL is refused and the server keeps running', async (context) => {
  context.mock.method(console, 'log', () => undefined);
  let authentications = 0;
  const server = http.createServer((_request, response) => response.end('ok'));
  const webSocketServer = new WebSocketServer({
    server,
    verifyClient: (info: { origin: string; secure: boolean; req: http.IncomingMessage }) => (
      verifyWebSocketClient(
        { ...info, req: info.req as AuthenticatedWebSocketRequest },
        {
          isPlatform: false,
          authenticateWebSocket: () => {
            authentications += 1;
            return null;
          },
        },
      )
    ),
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  context.after(() => {
    webSocketServer.close();
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;

  for (const target of ['//', 'http://[']) {
    assert.equal(await requestUpgrade(port, target), 'HTTP/1.1 401 Unauthorized', target);
  }
  assert.equal(authentications, 0);

  // An ordinary target still reaches authentication, and plain HTTP still answers.
  assert.equal(await requestUpgrade(port, '/ws'), 'HTTP/1.1 401 Unauthorized');
  assert.equal(authentications, 1);
  assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), 'ok');
});
