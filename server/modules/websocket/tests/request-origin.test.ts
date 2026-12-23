import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http, { type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';
import { WebSocket } from 'ws';

process.env.JWT_SECRET = 'test-secret';
process.env.DISABLE_AUTH = 'true';
process.env.VITE_DISABLE_AUTH = 'true';
process.env.VITE_IS_PLATFORM = 'false';
const directory = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-request-origin-'));
process.env.DATABASE_PATH = path.join(directory, 'auth.db');
const { initializeDatabase, closeConnection, userDb } = await import('../../database/index.js');
await initializeDatabase();
userDb.createUser('admin', 'existing-password-hash');
const {
  authenticateToken,
  authenticateWebSocket,
  createRequestOriginMiddleware,
  createRequestOriginValidator,
} = await import('../../auth/index.js');
const { createWebSocketServer } = await import('../index.js');

test.after(async () => {
  closeConnection();
  await rm(directory, { recursive: true, force: true });
});

type Gateway = {
  port: number;
  spawnCount: () => number;
  request: (headers: Record<string, string>) => Promise<{ status?: number; headers: IncomingHttpHeaders }>;
  upgrade: (pathname: string, headers: Record<string, string>) => Promise<WebSocket | null>;
};

/** Serves the real REST and WebSocket bypass with a stub in place of the shell process. */
async function withGateway(
  validateRequestOrigin: ReturnType<typeof createRequestOriginValidator> | undefined,
  run: (gateway: Gateway) => Promise<void>
) {
  const endShells: (() => void)[] = [];
  const app = express();
  if (validateRequestOrigin) app.use(createRequestOriginMiddleware(validateRequestOrigin));
  app.get('/protected', authenticateToken, (_req, res) => res.json({ accepted: true }));
  const server = http.createServer(app);
  const wss = createWebSocketServer(server, {
    verifyClient: { isPlatform: true, authenticateWebSocket, validateRequestOrigin },
    chat: { runtime: {} as never },
    shell: {
      resolveProviderSessionId: () => null,
      spawnPty: () => {
        return {
          onData() {},
          onExit: (listener: (event: { exitCode: number }) => void) => {
            endShells.push(() => listener({ exitCode: 0 }));
          },
          write() {},
          resize() {},
          kill() {},
        } as never;
      },
    },
    getPluginPort: () => null,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  try {
    await run({
      port,
      spawnCount: () => endShells.length,
      request: (headers) => new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: '/protected', headers, agent: false }, (response) => {
          response.resume();
          response.on('end', () => resolve({ status: response.statusCode, headers: response.headers }));
        }).on('error', reject);
      }),
      upgrade: (pathname, headers) => new Promise((resolve) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}${pathname}`, { headers });
        socket.on('open', () => resolve(socket));
        socket.on('error', () => resolve(null));
      }),
    });
  } finally {
    // A shell that is still running would be kept for a later reconnect.
    for (const endShell of endShells) endShell();
    for (const client of wss.clients) client.terminate();
    wss.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** Opens the shell path and asks for a process, as the frontend does. */
async function startShell(gateway: Gateway, headers: Record<string, string>): Promise<boolean> {
  const socket = await gateway.upgrade('/shell', headers);
  if (!socket) return false;
  const answered = once(socket, 'message');
  socket.send(JSON.stringify({ type: 'init', projectPath: directory, isPlainShell: true, initialCommand: 'true' }));
  await answered;
  return true;
}

test('with login disabled, only same-origin requests to an allowed host reach REST or a shell', async () => {
  await withGateway(createRequestOriginValidator('cloudcli.example.com'), async (gateway) => {
    const local = `localhost:${gateway.port}`;
    const rejected: Record<string, string>[] = [
      { Host: local, Origin: 'https://evil.example' },
      { Host: local, Origin: 'http://localhost:8080' },
      { Host: local, Origin: 'null' },
      { Host: local, Origin: 'not an origin' },
      { Host: 'rebind.example', Origin: 'http://rebind.example' },
      { Host: 'rebind.example' },
    ];
    for (const headers of rejected) {
      const label = JSON.stringify(headers);
      const response = await gateway.request(headers);
      assert.equal(response.status, 403, label);
      assert.equal(response.headers['access-control-allow-origin'], undefined, label);
      for (const pathname of ['/ws', '/desktop-notifications', '/plugin-ws/example']) {
        assert.equal(await gateway.upgrade(pathname, headers), null, `${pathname} ${label}`);
      }
      assert.equal(await startShell(gateway, headers), false, label);
    }
    assert.equal(gateway.spawnCount(), 0);

    const accepted: Record<string, string>[] = [
      { Host: local, Origin: `http://${local}` },
      { Host: local },
      { Host: 'cloudcli.example.com', Origin: 'https://cloudcli.example.com' },
    ];
    for (const headers of accepted) {
      const label = JSON.stringify(headers);
      assert.equal((await gateway.request(headers)).status, 200, label);
      assert.ok(await gateway.upgrade('/ws', headers), label);
    }
    assert.equal(await startShell(gateway, accepted[0]), true);
    assert.equal(gateway.spawnCount(), 1);
  });
});

test('without the check, host and origin do not affect authentication', async () => {
  await withGateway(undefined, async (gateway) => {
    const headers = { Host: 'other.example', Origin: 'https://another.example' };
    assert.equal((await gateway.request(headers)).status, 200);
    assert.ok(await gateway.upgrade('/ws', headers));
  });
});
