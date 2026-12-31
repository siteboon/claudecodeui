import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer, get } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-files-test-'));
const noVncRoot = path.join(root, 'novnc');
fs.mkdirSync(path.join(noVncRoot, 'app'), { recursive: true });
fs.mkdirSync(path.join(noVncRoot, '.git'));
fs.writeFileSync(path.join(noVncRoot, 'vnc.html'), 'page');
fs.writeFileSync(path.join(noVncRoot, 'app', 'ui.js'), 'script');
fs.writeFileSync(path.join(noVncRoot, '.git', 'config'), 'hidden');
fs.writeFileSync(path.join(root, 'private.txt'), 'private');

process.env.CLOUDCLI_BROWSER_USE_NOVNC_ROOT = noVncRoot;
const { default: browserUseRoutes } = await import('../browser-use.routes.js');

test('the viewer serves the noVNC files and nothing outside them', async () => {
  const app = express();
  app.use('/api/browser-use', browserUseRoutes);
  app.use((_req, res) => {
    res.status(200).send('the web app');
  });
  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  // Sent as written, because fetch would resolve the dots before sending.
  const read = async (file: string) => {
    const [response] = await once(
      get({ host: '127.0.0.1', port, path: `/api/browser-use/sessions/one/viewer/${file}` }),
      'response',
    );
    response.resume();
    return [response.statusCode, response.headers['cache-control']?.split(',')[0]];
  };

  try {
    assert.deepEqual(await read('vnc.html'), [200, 'no-store']);
    assert.deepEqual(await read('app/ui.js'), [200, 'private']);
    for (const file of ['', 'app', 'missing.js', '.git/config', '../private.txt', '..%2Fprivate.txt', '%2e%2e/private.txt']) {
      const [status] = await read(file);
      assert.ok(status >= 400, `${file || 'the folder itself'} answered ${status}`);
    }
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
