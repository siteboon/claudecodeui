import fsSync, { promises as fs } from 'node:fs';
import path from 'node:path';

import heicConvert from 'heic-convert';
import mime from 'mime-types';

import { getGlobalImageAssetsDir, toPosixPath } from '@/shared/image-attachments.js';

// iPhone photos: declared mime type, filename extension, and the ISO-BMFF
// `ftyp` brands that identify a HEIC/HEIF still image whatever the client
// declared. The extension list also covers `.hif`, which some cameras use.
const HEIC_MIME_TYPES = new Set([
  'image/heic',
  'image/heic-sequence',
  'image/heif',
  'image/heif-sequence',
]);
const HEIC_FILE_EXTENSIONS = new Set(['.heic', '.heif', '.hif']);
const HEIC_FTYP_BRANDS = new Set([
  'heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs', 'mif1', 'msf1',
]);

/**
 * Image mime types accepted for chat attachment uploads. SVG is allowed for
 * storage/preview even though some providers (Claude API) skip it at send time.
 * HEIC/HEIF is accepted as upload input only: those files are converted to JPEG
 * before they are stored, because no provider accepts HEIC.
 */
const ALLOWED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/svg+xml',
  ...HEIC_MIME_TYPES,
]);

// The Claude API rejects images above 5 MB, which only a very large (24 MP and
// up) iPhone still can reach at the default quality. The fallback pass shrinks
// those; a photo that stays above the limit is no worse off than today.
const HEIC_JPEG_QUALITY = 0.8;
const HEIC_JPEG_FALLBACK_QUALITY = 0.6;
const HEIC_JPEG_SIZE_LIMIT_BYTES = 4 * 1024 * 1024;

// Used only by this service and the assets routes via the barrel file.
type StoredImageAsset = {
  /** Original upload filename, for display. */
  name: string;
  /** Absolute posix-normalized path inside the global assets folder. */
  path: string;
  size: number;
  mimeType: string;
};

// Shape of one multer-stored file; kept local because only this module reads it.
type UploadedFile = {
  originalname: string;
  filename: string;
  size: number;
  mimetype: string;
};

/** Returns whether one uploaded mime type may be stored as a chat image asset. */
export function isAllowedImageMimeType(mimeType: string): boolean {
  return ALLOWED_IMAGE_MIME_TYPES.has(mimeType);
}

/**
 * Upload filter for the image route. Browsers declare HEIC photos as
 * `image/heic` on iOS but as `application/octet-stream` elsewhere, so a
 * `.heic`/`.heif`/`.hif` filename is accepted too; the stored bytes are checked
 * against their `ftyp` brand before they are converted, so a renamed non-image
 * is never treated as a photo.
 * Used by the assets routes through this service.
 */
export function isAllowedImageUpload(file: { originalname: string; mimetype: string }): boolean {
  if (isAllowedImageMimeType(file.mimetype.toLowerCase())) {
    return true;
  }
  return HEIC_FILE_EXTENSIONS.has(path.extname(file.originalname).toLowerCase());
}

/** Creates the global `~/.cloudcli/assets` folder if needed and returns it. */
export async function ensureImageAssetsDir(): Promise<string> {
  const assetsDir = getGlobalImageAssetsDir();
  await fs.mkdir(assetsDir, { recursive: true });
  return assetsDir;
}

/** Storage record for one uploaded file, in the assets folder the caller resolved. */
function recordForStoredFile(file: UploadedFile, assetsDir: string): StoredImageAsset {
  return {
    name: file.originalname,
    path: toPosixPath(path.join(assetsDir, file.filename)),
    size: file.size,
    mimeType: file.mimetype,
  };
}

/** Swaps the extension of a stored filename, keeping the rest of it intact. */
function replaceExtension(filename: string, extension: string): string {
  const lastDot = filename.lastIndexOf('.');
  const base = lastDot > 0 ? filename.slice(0, lastDot) : filename;
  return `${base}${extension}`;
}

/**
 * Detects an iPhone HEIC/HEIF upload. The declared mime type and the filename
 * are checked first; the stored bytes are the final answer, because clients send
 * HEIC as `application/octet-stream` and a renamed text file must not be treated
 * as a photo. Used by {@link buildConvertedImageRecords}.
 */
async function isHeicUpload(file: UploadedFile, absolutePath: string): Promise<boolean> {
  if (HEIC_MIME_TYPES.has(file.mimetype.toLowerCase())) {
    return true;
  }
  if (HEIC_FILE_EXTENSIONS.has(path.extname(file.originalname).toLowerCase())) {
    return true;
  }
  if (HEIC_FILE_EXTENSIONS.has(path.extname(file.filename).toLowerCase())) {
    return true;
  }

  try {
    const handle = await fs.open(absolutePath, 'r');
    try {
      const header = Buffer.alloc(12);
      const { bytesRead } = await handle.read(header, 0, header.length, 0);
      if (bytesRead < header.length || header.toString('latin1', 4, 8) !== 'ftyp') {
        return false;
      }
      return HEIC_FTYP_BRANDS.has(header.toString('latin1', 8, 12).trim().toLowerCase());
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

/**
 * Converts HEIC bytes to JPEG. heic-convert is a WASM build of libheif, so this
 * needs no ImageMagick or other system binary on Linux, macOS or Windows.
 * libheif applies the HEIF rotation during the decode, so the JPEG is upright;
 * re-encoding also drops the EXIF block, including the GPS tags of the original.
 * The second pass exists only to keep an unusually large photo under the
 * provider image limit. Used by {@link buildConvertedImageRecords}.
 */
async function convertHeicBufferToJpeg(buffer: Buffer): Promise<Buffer> {
  const jpeg = Buffer.from(await heicConvert({
    buffer, format: 'JPEG', quality: HEIC_JPEG_QUALITY,
  }));

  if (jpeg.length <= HEIC_JPEG_SIZE_LIMIT_BYTES) {
    return jpeg;
  }

  return Buffer.from(await heicConvert({
    buffer, format: 'JPEG', quality: HEIC_JPEG_FALLBACK_QUALITY,
  }));
}

/**
 * Stores uploaded chat images, converting HEIC/HEIF photos to JPEG first.
 *
 * Every provider runtime the app talks to reads JPEG and none of them reads
 * HEIC (the Claude API skips it, Codex `local_image` and the Cursor/OpenCode
 * file tools cannot decode it), so the conversion belongs at the upload
 * boundary: past this point an iPhone photo is an ordinary image attachment.
 * A photo that fails to convert stays attached as a plain file, which is what
 * happened to every HEIC upload before this step existed.
 * Used by the assets routes through this service.
 */
export async function buildConvertedImageRecords(
  files: UploadedFile[],
): Promise<StoredImageAsset[]> {
  const assetsDir = getGlobalImageAssetsDir();
  const records: StoredImageAsset[] = [];

  for (const file of files) {
    const sourcePath = path.join(assetsDir, file.filename);
    if (!(await isHeicUpload(file, sourcePath))) {
      records.push(recordForStoredFile(file, assetsDir));
      continue;
    }

    const jpegPath = path.join(assetsDir, replaceExtension(file.filename, '.jpg'));
    try {
      const jpeg = await convertHeicBufferToJpeg(await fs.readFile(sourcePath));
      await fs.writeFile(jpegPath, jpeg);
      await fs.rm(sourcePath, { force: true });
      records.push({
        name: replaceExtension(file.originalname, '.jpg'),
        path: toPosixPath(jpegPath),
        size: jpeg.length,
        mimeType: 'image/jpeg',
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[Attachments] HEIC conversion failed for ${file.filename}: ${message}`);
      await fs.rm(jpegPath, { force: true }).catch(() => undefined);
      records.push(recordForStoredFile(file, assetsDir));
    }
  }

  return records;
}

/**
 * Resolves one asset filename to its absolute path inside the global assets
 * folder, or null when the name is empty, contains path separators/traversal,
 * or would escape the folder. This is the only lookup the serving route uses,
 * so nothing outside `~/.cloudcli/assets` can ever be read through it.
 */
export function resolveImageAssetFile(filename: string): string | null {
  const trimmed = typeof filename === 'string' ? filename.trim() : '';
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    return null;
  }

  const assetsDir = path.resolve(getGlobalImageAssetsDir());
  const resolved = path.resolve(assetsDir, trimmed);
  if (!resolved.startsWith(assetsDir + path.sep)) {
    return null;
  }

  return resolved;
}

/**
 * Resolves a general chat attachment for the assets serving route. It shares
 * the image resolver's strict direct-child containment boundary.
 */
export function resolveAttachmentAssetFile(filename: string): string | null {
  return resolveImageAssetFile(filename);
}

/**
 * Opens one stored chat asset for the assets route without exposing arbitrary
 * filesystem reads. The route translates the lookup status and streams the
 * returned direct-child file to the authenticated client.
 */
export async function openStoredAttachmentAsset(filename: string) {
  const resolved = resolveAttachmentAssetFile(filename);
  if (!resolved) {
    return { status: 'invalid' as const };
  }

  try {
    await fs.access(resolved);
  } catch {
    return { status: 'missing' as const };
  }

  return {
    status: 'found' as const,
    contentType: mime.lookup(resolved) || 'application/octet-stream',
    stream: fsSync.createReadStream(resolved),
  };
}
