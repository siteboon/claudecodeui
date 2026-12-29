import fsSync, { promises as fs } from 'node:fs';
import path from 'node:path';

import heicConvert from 'heic-convert';
import mime from 'mime-types';
import sharp from 'sharp';

import { getGlobalImageAssetsDir, toPosixPath } from '@/shared/image-attachments.js';

// Formats no provider accepts, and the decoder that handles each one. HEIC is
// what iPhone cameras write; AVIF comes from Android cameras and web exports.
type ConvertibleImageFormat = 'heic' | 'avif';

// The ISO-BMFF `ftyp` brands are the final answer on what a file really is, so
// they are checked before the declared mime type and the filename, which clients
// get wrong (iOS sends HEIC as `application/octet-stream`, and a file can be
// renamed). `mif1`/`msf1` are the generic HEIF brands that both HEIC and AVIF
// carry, so the format-specific brand wins whenever the file lists one.
const AVIF_FTYP_BRANDS = new Set(['avif', 'avis']);
const HEIC_FTYP_BRANDS = new Set([
  'heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs', 'mif1', 'msf1',
]);
const CONVERTIBLE_MIME_TYPES = new Map<string, ConvertibleImageFormat>([
  ['image/heic', 'heic'], ['image/heic-sequence', 'heic'],
  ['image/heif', 'heic'], ['image/heif-sequence', 'heic'],
  ['image/avif', 'avif'], ['image/avif-sequence', 'avif'],
]);
const CONVERTIBLE_EXTENSIONS = new Map<string, ConvertibleImageFormat>([
  ['.heic', 'heic'], ['.heif', 'heic'],
  // `.hif` is what some cameras write for the same HEVC still image.
  ['.hif', 'heic'],
  ['.avif', 'avif'],
]);

/**
 * Image mime types accepted for chat attachment uploads. SVG is allowed for
 * storage/preview even though some providers (Claude API) skip it at send time.
 * HEIC/HEIF and AVIF are accepted as upload input only: those files are
 * converted to JPEG before they are stored, because no provider accepts them.
 */
const ALLOWED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/svg+xml',
  ...CONVERTIBLE_MIME_TYPES.keys(),
]);

// The Claude API rejects images above 5 MB, which only a very large (24 MP and
// up) still can reach at the default quality. The fallback pass shrinks those;
// a photo that stays above the limit is no worse off than today.
// The `ftyp` box is a handful of brands in every real photo; anything longer is
// malformed, so only this much is ever read from the file.
const MAX_FTYP_BOX_BYTES = 256;

const CONVERTED_JPEG_QUALITY = 0.8;
const CONVERTED_JPEG_FALLBACK_QUALITY = 0.6;
const CONVERTED_JPEG_SIZE_LIMIT_BYTES = 4 * 1024 * 1024;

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
 * convertible filename is accepted too; the stored bytes are checked against
 * their `ftyp` brand before they are converted, so a renamed non-image is never
 * treated as a photo.
 * Used by the assets routes through this service.
 */
export function isAllowedImageUpload(file: { originalname: string; mimetype: string }): boolean {
  if (isAllowedImageMimeType(file.mimetype.toLowerCase())) {
    return true;
  }
  return CONVERTIBLE_EXTENSIONS.has(path.extname(file.originalname).toLowerCase());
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
 * Reads the ISO-BMFF `ftyp` brands of a stored upload: the major brand followed
 * by the compatible ones. The box is a length-prefixed list of four-character
 * codes, and the whole thing is capped so a corrupt length cannot be used to
 * read or allocate an arbitrary amount.
 */
async function readFtypBrands(absolutePath: string): Promise<string[]> {
  try {
    const handle = await fs.open(absolutePath, 'r');
    try {
      const header = Buffer.alloc(12);
      const { bytesRead } = await handle.read(header, 0, header.length, 0);
      if (bytesRead < header.length || header.toString('latin1', 4, 8) !== 'ftyp') {
        return [];
      }

      const declaredSize = header.readUInt32BE(0);
      const boxSize = Math.min(Math.max(declaredSize, header.length), MAX_FTYP_BOX_BYTES);
      const box = Buffer.alloc(boxSize);
      header.copy(box);
      if (boxSize > header.length) {
        const { bytesRead: read } = await handle.read(box, header.length, boxSize - header.length, header.length);
        if (read < boxSize - header.length) {
          return [];
        }
      }

      // Bytes 0-3 are the box length, 4-7 the box type, 8-11 the major brand,
      // 12-15 the minor version (a number, not a brand), and the compatible
      // brands follow. Anything that is not four printable characters is skipped.
      const readBrand = (offset: number): string | null => {
        if (offset + 4 > box.length) {
          return null;
        }
        const brand = box.toString('latin1', offset, offset + 4);
        return /^[\x20-\x7e]{4}$/.test(brand) ? brand.trim().toLowerCase() : null;
      };

      const brands: string[] = [];
      const majorBrand = readBrand(8);
      if (majorBrand) {
        brands.push(majorBrand);
      }
      for (let offset = 16; offset + 4 <= box.length; offset += 4) {
        const brand = readBrand(offset);
        if (brand) {
          brands.push(brand);
        }
      }
      return brands;
    } finally {
      await handle.close();
    }
  } catch {
    return [];
  }
}

/** Tells which convertible format a list of `ftyp` brands belongs to, if any. */
function formatFromFtypBrands(brands: string[]): ConvertibleImageFormat | null {
  if (brands.some((brand) => AVIF_FTYP_BRANDS.has(brand))) {
    return 'avif';
  }
  if (brands.some((brand) => HEIC_FTYP_BRANDS.has(brand))) {
    return 'heic';
  }
  return null;
}

/**
 * Tells whether a stored upload is a format that has to be converted, and which
 * decoder handles it. Used by {@link buildConvertedImageRecords}.
 */
async function detectConvertibleFormat(
  file: UploadedFile,
  absolutePath: string,
): Promise<ConvertibleImageFormat | null> {
  const byBrand = formatFromFtypBrands(await readFtypBrands(absolutePath));
  if (byBrand) {
    return byBrand;
  }

  const byMimeType = CONVERTIBLE_MIME_TYPES.get(file.mimetype.toLowerCase());
  if (byMimeType) {
    return byMimeType;
  }

  return CONVERTIBLE_EXTENSIONS.get(path.extname(file.originalname).toLowerCase())
    ?? CONVERTIBLE_EXTENSIONS.get(path.extname(file.filename).toLowerCase())
    ?? null;
}

/**
 * Encodes the pixels of one convertible image as JPEG.
 *
 * Two decoders are in play because each covers what the other cannot: the WASM
 * libheif build in heic-convert decodes HEVC (HEIC) but not AV1, and sharp's
 * prebuilt libvips decodes AV1 (AVIF) but not HEVC. Neither needs a system
 * ImageMagick binary, and both apply the container rotation, so the JPEG is
 * upright. Re-encoding also drops the EXIF block, including the GPS tags of the
 * original. Used by {@link convertToJpegBelowLimit}.
 */
async function encodeJpeg(
  buffer: Buffer,
  format: ConvertibleImageFormat,
  quality: number,
): Promise<Buffer> {
  if (format === 'heic') {
    return Buffer.from(await heicConvert({ buffer, format: 'JPEG', quality }));
  }

  return await sharp(buffer)
    .rotate()
    // AVIF can carry transparency; JPEG cannot, so compose it onto white
    // instead of letting sharp's default black show through.
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: Math.round(quality * 100) })
    .toBuffer();
}

/**
 * Converts one photo to JPEG, re-encoding at the lower quality only when the
 * first pass lands above the provider image limit (see the constants above).
 * Used by {@link buildConvertedImageRecords}.
 */
async function convertToJpegBelowLimit(
  buffer: Buffer,
  format: ConvertibleImageFormat,
): Promise<Buffer> {
  const jpeg = await encodeJpeg(buffer, format, CONVERTED_JPEG_QUALITY);
  if (jpeg.length <= CONVERTED_JPEG_SIZE_LIMIT_BYTES) {
    return jpeg;
  }

  return await encodeJpeg(buffer, format, CONVERTED_JPEG_FALLBACK_QUALITY);
}

/**
 * Stores uploaded chat images, converting HEIC/HEIF and AVIF photos to JPEG first.
 *
 * Every provider runtime the app talks to reads JPEG and none of them reads
 * these formats (the Claude API skips them, Codex `local_image` and the
 * Cursor/OpenCode file tools cannot decode them), so the conversion belongs at
 * the upload boundary: past this point a phone photo is an ordinary image
 * attachment. A photo that fails to convert stays attached as a plain file,
 * which is what happened to every such upload before this step existed.
 * Used by the assets routes through this service.
 */
export async function buildConvertedImageRecords(
  files: UploadedFile[],
): Promise<StoredImageAsset[]> {
  const assetsDir = getGlobalImageAssetsDir();
  const records: StoredImageAsset[] = [];

  for (const file of files) {
    const sourcePath = path.join(assetsDir, file.filename);
    const format = await detectConvertibleFormat(file, sourcePath);
    if (!format) {
      records.push(recordForStoredFile(file, assetsDir));
      continue;
    }

    const jpegPath = path.join(assetsDir, replaceExtension(file.filename, '.jpg'));
    try {
      const jpeg = await convertToJpegBelowLimit(await fs.readFile(sourcePath), format);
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
      console.warn(`[Attachments] ${format} conversion failed for ${file.filename}: ${message}`);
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
