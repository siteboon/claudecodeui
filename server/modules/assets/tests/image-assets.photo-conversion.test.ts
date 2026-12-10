import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildConvertedImageRecords,
  ensureImageAssetsDir,
  isAllowedImageMimeType,
  isAllowedImageUpload,
} from '@/modules/assets/services/image-assets.service.js';

// 320x200 gradients, under 1 KB each, so the fixtures stay small while still
// exercising the real decoders: libheif for HEIC, libvips for AVIF.
const FIXTURES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const HEIC_FIXTURE = path.join(FIXTURES_DIR, 'sample-photo.heic');
const AVIF_FIXTURE = path.join(FIXTURES_DIR, 'sample-photo.avif');

// os.homedir() reads HOME on POSIX and USERPROFILE on Windows, so a test can
// point the assets folder at a throwaway directory without touching the real
// ~/.cloudcli. Restoring an unset variable means deleting it: assigning
// `undefined` would store the string "undefined".
async function withTempAssetsDir<T>(run: (assetsDir: string) => Promise<T>): Promise<T> {
  const previousHome = process.env.HOME;
  const previousProfile = process.env.USERPROFILE;
  const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudcli-assets-'));
  process.env.HOME = tempHome;
  process.env.USERPROFILE = tempHome;
  try {
    return await run(await ensureImageAssetsDir());
  } finally {
    restoreEnvVariable('HOME', previousHome);
    restoreEnvVariable('USERPROFILE', previousProfile);
    await fs.rm(tempHome, { recursive: true, force: true });
  }
}

function restoreEnvVariable(name: 'HOME' | 'USERPROFILE', value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = value;
}

test('isAllowedImageMimeType accepts the convertible formats and their sequence variants', () => {
  assert.equal(isAllowedImageMimeType('image/heic'), true);
  assert.equal(isAllowedImageMimeType('image/heif'), true);
  assert.equal(isAllowedImageMimeType('image/heic-sequence'), true);
  assert.equal(isAllowedImageMimeType('image/avif'), true);
  assert.equal(isAllowedImageMimeType('image/avif-sequence'), true);
  assert.equal(isAllowedImageMimeType('image/tiff'), false);
});

test('isAllowedImageUpload accepts a convertible filename declared as a binary stream', () => {
  assert.equal(isAllowedImageUpload({ originalname: 'IMG_1234.HEIC', mimetype: 'application/octet-stream' }), true);
  assert.equal(isAllowedImageUpload({ originalname: 'IMG_1234.heif', mimetype: 'application/octet-stream' }), true);
  assert.equal(isAllowedImageUpload({ originalname: 'IMG_1234.avif', mimetype: 'application/octet-stream' }), true);
  assert.equal(isAllowedImageUpload({ originalname: 'shot.png', mimetype: 'image/png' }), true);
  assert.equal(isAllowedImageUpload({ originalname: 'IMG_1234.HEIC', mimetype: 'image/heic' }), true);
  assert.equal(isAllowedImageUpload({ originalname: 'notes.txt', mimetype: 'text/plain' }), false);
  assert.equal(isAllowedImageUpload({ originalname: 'archive.zip', mimetype: 'application/zip' }), false);
});

test('buildConvertedImageRecords stores a HEIC photo as JPEG', async () => {
  await withTempAssetsDir(async (assetsDir) => {
    const storedName = '1796642528282-728998022-IMG_9464.HEIC';
    await fs.copyFile(HEIC_FIXTURE, path.join(assetsDir, storedName));

    const records = await buildConvertedImageRecords([{
      originalname: 'IMG_9464.HEIC',
      filename: storedName,
      size: (await fs.stat(HEIC_FIXTURE)).size,
      mimetype: 'image/heic',
    }]);

    assert.equal(records.length, 1);
    assert.equal(records[0].name, 'IMG_9464.jpg');
    assert.equal(records[0].mimeType, 'image/jpeg');
    assert.equal(path.basename(records[0].path), '1796642528282-728998022-IMG_9464.jpg');

    const stored = await fs.readFile(records[0].path);
    assert.equal(stored.subarray(0, 3).toString('hex'), 'ffd8ff');
    assert.equal(records[0].size, stored.length);

    // The HEIC original is removed so the folder holds one readable file per photo.
    await assert.rejects(fs.access(path.join(assetsDir, storedName)));
  });
});

test('buildConvertedImageRecords stores an AVIF photo as JPEG', async () => {
  await withTempAssetsDir(async (assetsDir) => {
    const storedName = '1796642528282-728998022-IMG_9470.avif';
    await fs.copyFile(AVIF_FIXTURE, path.join(assetsDir, storedName));

    const records = await buildConvertedImageRecords([{
      originalname: 'IMG_9470.avif',
      filename: storedName,
      size: (await fs.stat(AVIF_FIXTURE)).size,
      mimetype: 'image/avif',
    }]);

    assert.equal(records.length, 1);
    assert.equal(records[0].name, 'IMG_9470.jpg');
    assert.equal(records[0].mimeType, 'image/jpeg');
    assert.equal(path.extname(records[0].path), '.jpg');

    const stored = await fs.readFile(records[0].path);
    assert.equal(stored.subarray(0, 3).toString('hex'), 'ffd8ff');
    assert.equal(records[0].size, stored.length);
    await assert.rejects(fs.access(path.join(assetsDir, storedName)));
  });
});

test('buildConvertedImageRecords reads every ftyp brand, not just the major one', async () => {
  await withTempAssetsDir(async (assetsDir) => {
    // Some writers mark an AVIF with the generic `mif1` major brand and put the
    // real `avif` brand in the compatible list; only the full list tells the
    // two formats apart.
    const bytes = Buffer.from(await fs.readFile(AVIF_FIXTURE));
    bytes.write('mif1', 8, 'latin1');
    const storedName = '1796642528282-728998022-IMG_9472.avif';
    await fs.writeFile(path.join(assetsDir, storedName), bytes);

    const records = await buildConvertedImageRecords([{
      originalname: 'IMG_9472.avif',
      filename: storedName,
      size: bytes.length,
      mimetype: 'application/octet-stream',
    }]);

    assert.equal(records[0].mimeType, 'image/jpeg');
    assert.equal((await fs.readFile(records[0].path)).subarray(0, 3).toString('hex'), 'ffd8ff');
  });
});

test('buildConvertedImageRecords picks the decoder from the brand, not the name', async () => {
  await withTempAssetsDir(async (assetsDir) => {
    // An AVIF photo the client labelled HEIC: the ftyp brand has to win.
    const storedName = '1796642528282-728998022-IMG_9471.HEIC';
    await fs.copyFile(AVIF_FIXTURE, path.join(assetsDir, storedName));

    const records = await buildConvertedImageRecords([{
      originalname: 'IMG_9471.HEIC',
      filename: storedName,
      size: (await fs.stat(AVIF_FIXTURE)).size,
      mimetype: 'image/heic',
    }]);

    assert.equal(records[0].mimeType, 'image/jpeg');
    assert.equal((await fs.readFile(records[0].path)).subarray(0, 3).toString('hex'), 'ffd8ff');
  });
});

test('buildConvertedImageRecords converts a HEIC payload that masquerades as a binary file', async () => {
  await withTempAssetsDir(async (assetsDir) => {
    const storedName = '1796642528282-728998022-upload.bin';
    await fs.copyFile(HEIC_FIXTURE, path.join(assetsDir, storedName));

    const records = await buildConvertedImageRecords([{
      originalname: 'upload.bin',
      filename: storedName,
      size: (await fs.stat(HEIC_FIXTURE)).size,
      mimetype: 'application/octet-stream',
    }]);

    assert.equal(records[0].mimeType, 'image/jpeg');
    assert.equal(path.extname(records[0].path), '.jpg');
  });
});

test('buildConvertedImageRecords leaves files in provider formats untouched', async () => {
  await withTempAssetsDir(async (assetsDir) => {
    const storedName = '1796642528282-728998022-notes.txt';
    await fs.writeFile(path.join(assetsDir, storedName), 'hello');

    const records = await buildConvertedImageRecords([{
      originalname: 'notes.txt',
      filename: storedName,
      size: 5,
      mimetype: 'text/plain',
    }]);

    assert.deepEqual(records[0], {
      name: 'notes.txt',
      path: path.join(assetsDir, storedName).replace(/\\/g, '/'),
      size: 5,
      mimeType: 'text/plain',
    });
    assert.equal(await fs.readFile(path.join(assetsDir, storedName), 'utf8'), 'hello');
  });
});

test('buildConvertedImageRecords keeps a renamed non-image as a plain file', async () => {
  await withTempAssetsDir(async (assetsDir) => {
    const storedName = '1796642528282-728998022-fake.heic';
    await fs.writeFile(path.join(assetsDir, storedName), 'not really a photo');

    const records = await buildConvertedImageRecords([{
      originalname: 'fake.heic',
      filename: storedName,
      size: 19,
      mimetype: 'application/octet-stream',
    }]);

    assert.equal(records[0].mimeType, 'application/octet-stream');
    assert.equal(records[0].name, 'fake.heic');
    assert.equal(await fs.readFile(path.join(assetsDir, storedName), 'utf8'), 'not really a photo');
  });
});
