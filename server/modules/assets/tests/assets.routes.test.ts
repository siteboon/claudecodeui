import assert from 'node:assert/strict';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import express from 'express';

import { assetsRoutes } from '@/modules/assets/index.js';

// The same 320x200 gradients the service test uses, so the route test drives
// the real decoders instead of a stub.
const FIXTURES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const HEIC_FIXTURE = path.join(FIXTURES_DIR, 'sample-photo.heic');
const AVIF_FIXTURE = path.join(FIXTURES_DIR, 'sample-photo.avif');

// os.homedir() reads HOME on POSIX and USERPROFILE on Windows; restoring an
// unset variable means deleting it, because assigning `undefined` stores the
// string "undefined".
const restoreEnvVariable = (name: 'HOME' | 'USERPROFILE', value: string | undefined): void => {
  if (value === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = value;
};

const readAssetsDir = async (assetsDir: string): Promise<string[]> =>
  await fs.readdir(assetsDir).catch(() => [] as string[]);

/**
 * Mounts the real assets router on a throwaway port with HOME pointed at a
 * temporary folder, so multer, the image filter, the HEIC conversion and the
 * response shape all run as they do in production without touching ~/.cloudcli.
 */
async function withAssetsServer(
  t: TestContext,
  run: (baseUrl: string, assetsDir: string) => Promise<void>,
): Promise<void> {
  // The upload middleware reports one event per request through console.info.
  t.mock.method(console, 'info', () => undefined);
  t.mock.method(console, 'warn', () => undefined);

  const previousHome = process.env.HOME;
  const previousProfile = process.env.USERPROFILE;
  const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudcli-assets-route-'));
  process.env.HOME = tempHome;
  process.env.USERPROFILE = tempHome;

  const app = express();
  app.use('/api/assets', assetsRoutes);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await run(baseUrl, path.join(tempHome, '.cloudcli', 'assets'));
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    restoreEnvVariable('HOME', previousHome);
    restoreEnvVariable('USERPROFILE', previousProfile);
    await fs.rm(tempHome, { recursive: true, force: true });
  }
}

async function uploadTo(
  url: string,
  field: 'files' | 'images',
  bytes: Uint8Array,
  filename: string,
  type: string,
): Promise<Response> {
  const form = new FormData();
  form.append(field, new Blob([bytes], { type }), filename);
  return await fetch(url, { method: 'POST', body: form });
}

test('a HEIC upload through the attachments route comes back as an image', async (t) => {
  await withAssetsServer(t, async (baseUrl, assetsDir) => {
    const response = await uploadTo(
      `${baseUrl}/api/assets/files`, 'files', await fs.readFile(HEIC_FIXTURE), 'IMG_9464.HEIC', 'image/heic',
    );
    assert.equal(response.status, 200);

    const body = await response.json() as {
      attachments: Array<{ name: string; path: string; size: number; mimeType: string }>;
    };
    assert.equal(body.attachments.length, 1);
    assert.equal(body.attachments[0].name, 'IMG_9464.jpg');
    assert.equal(body.attachments[0].mimeType, 'image/jpeg');

    // One stored file: a JPEG, with no HEIC leftover, at the recorded path.
    const storedName = path.basename(body.attachments[0].path);
    const stored = await fs.readFile(path.join(assetsDir, storedName));
    assert.equal(stored.subarray(0, 3).toString('hex'), 'ffd8ff');
    assert.equal(body.attachments[0].size, stored.length);
    assert.deepEqual(await readAssetsDir(assetsDir), [storedName]);
  });
});

test('the image route accepts HEIC declared as a binary stream', async (t) => {
  await withAssetsServer(t, async (baseUrl, assetsDir) => {
    const response = await uploadTo(
      `${baseUrl}/api/assets/images`, 'images', await fs.readFile(HEIC_FIXTURE),
      'IMG_9464.HEIC', 'application/octet-stream',
    );
    assert.equal(response.status, 200);

    const body = await response.json() as { images: Array<{ name: string; mimeType: string }> };
    assert.equal(body.images[0].name, 'IMG_9464.jpg');
    assert.equal(body.images[0].mimeType, 'image/jpeg');

    const stored = await readAssetsDir(assetsDir);
    assert.equal(stored.length, 1);
    assert.match(stored[0], /^\d+-\d+-IMG_9464\.jpg$/);
  });
});

test('an AVIF upload declared as a binary stream is converted too', async (t) => {
  await withAssetsServer(t, async (baseUrl, assetsDir) => {
    const response = await uploadTo(
      `${baseUrl}/api/assets/files`, 'files', await fs.readFile(AVIF_FIXTURE),
      'IMG_9470.avif', 'application/octet-stream',
    );
    assert.equal(response.status, 200);

    const body = await response.json() as {
      attachments: Array<{ name: string; path: string; mimeType: string }>;
    };
    assert.equal(body.attachments[0].name, 'IMG_9470.jpg');
    assert.equal(body.attachments[0].mimeType, 'image/jpeg');

    const stored = await fs.readFile(path.join(assetsDir, path.basename(body.attachments[0].path)));
    assert.equal(stored.subarray(0, 3).toString('hex'), 'ffd8ff');
    assert.deepEqual(await readAssetsDir(assetsDir), [path.basename(body.attachments[0].path)]);
  });
});

test('the image route still rejects a file that is not an image', async (t) => {
  await withAssetsServer(t, async (baseUrl, assetsDir) => {
    const response = await uploadTo(
      `${baseUrl}/api/assets/images`, 'images', new TextEncoder().encode('hello'), 'notes.txt', 'text/plain',
    );
    assert.equal(response.status, 400);

    const body = await response.json() as { code: string; error: string };
    assert.equal(body.code, 'UPLOAD_INVALID_TYPE');
    assert.match(body.error, /HEIC and AVIF/);
    assert.deepEqual(await readAssetsDir(assetsDir), []);
  });
});

test('a HEIC upload the decoder rejects stays attached as a plain file', async (t) => {
  await withAssetsServer(t, async (baseUrl, assetsDir) => {
    // A HEIC `ftyp` header with no image payload: it looks like a photo to the
    // detector and fails in libheif, which is the only way the fallback runs.
    const broken = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
      0x68, 0x65, 0x69, 0x63, 0x00, 0x00, 0x00, 0x00,
    ]);
    const response = await uploadTo(
      `${baseUrl}/api/assets/files`, 'files', broken, 'IMG_broken.HEIC', 'image/heic',
    );
    assert.equal(response.status, 200);

    const body = await response.json() as {
      attachments: Array<{ name: string; path: string; mimeType: string }>;
    };
    assert.equal(body.attachments[0].name, 'IMG_broken.HEIC');
    assert.equal(body.attachments[0].mimeType, 'image/heic');
    assert.equal((await readAssetsDir(assetsDir)).length, 1);
  });
});
