const COMPRESS_PNG_MIN_BYTES = 500 * 1024;
const COMPRESS_MAX_DIMENSION = 2048;
const COMPRESS_QUALITY = 0.88;
const MIN_SAVINGS_RATIO = 0.85;

type DecodedImage = {
  source: CanvasImageSource;
  width: number;
  height: number;
  cleanup: () => void;
};

const isLargePng = (file: File): boolean => {
  if (file.size < COMPRESS_PNG_MIN_BYTES) {
    return false;
  }
  if (file.type === 'image/png') {
    return true;
  }
  return !file.type && /\.png$/i.test(file.name);
};

const replaceImageExtension = (filename: string, nextExt: string): string => {
  if (/\.png$/i.test(filename)) {
    return filename.replace(/\.png$/i, nextExt);
  }
  return `${filename}${nextExt}`;
};

const computeTargetDimensions = (width: number, height: number): { width: number; height: number } => {
  const longest = Math.max(width, height);
  if (longest <= COMPRESS_MAX_DIMENSION) {
    return { width, height };
  }
  const scale = COMPRESS_MAX_DIMENSION / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
};

const decodeImage = async (file: File): Promise<DecodedImage | null> => {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(file);
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      cleanup: () => bitmap.close(),
    };
  }

  if (typeof Image === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return null;
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error('Failed to decode PNG image'));
      element.src = objectUrl;
    });
    return {
      source: image,
      width: image.naturalWidth || image.width,
      height: image.naturalHeight || image.height,
      cleanup: () => URL.revokeObjectURL(objectUrl),
    };
  } catch {
    URL.revokeObjectURL(objectUrl);
    return null;
  }
};

const encodeCanvasBlob = (
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality: number,
): Promise<Blob | null> =>
  new Promise((resolve) => {
    if (typeof canvas.toBlob !== 'function') {
      resolve(null);
      return;
    }
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });

/**
 * Used by `uploadAttachmentFiles` to shrink large PNG screenshots (500 KB+)
 * into high-quality WebP (or JPEG fallback) before uploading, cutting multi-megabyte
 * cross-border upload latency while preserving sharp 2K readability.
 * Any unsupported environment or failure falls back to the original file untouched.
 */
export async function compressImageAttachment(file: File): Promise<File> {
  if (!isLargePng(file) || typeof document === 'undefined') {
    return file;
  }

  let decoded: DecodedImage | null = null;
  try {
    decoded = await decodeImage(file);
    if (!decoded || decoded.width <= 0 || decoded.height <= 0) {
      return file;
    }

    const target = computeTargetDimensions(decoded.width, decoded.height);
    const canvas = document.createElement('canvas');
    canvas.width = target.width;
    canvas.height = target.height;
    const context = canvas.getContext('2d');
    if (!context) {
      return file;
    }

    context.drawImage(decoded.source, 0, 0, target.width, target.height);
    let encoded = await encodeCanvasBlob(canvas, 'image/webp', COMPRESS_QUALITY);
    let extension = '.webp';

    // Some browsers silently fall back to image/png when WebP encoding is unsupported.
    if (!encoded || encoded.type !== 'image/webp') {
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, target.width, target.height);
      context.drawImage(decoded.source, 0, 0, target.width, target.height);
      encoded = await encodeCanvasBlob(canvas, 'image/jpeg', COMPRESS_QUALITY);
      extension = '.jpg';
      if (!encoded || encoded.type !== 'image/jpeg') {
        return file;
      }
    }

    if (encoded.size <= 0 || encoded.size >= file.size * MIN_SAVINGS_RATIO) {
      return file;
    }

    return new File([encoded], replaceImageExtension(file.name, extension), {
      type: encoded.type,
      lastModified: file.lastModified,
    });
  } catch {
    return file;
  } finally {
    decoded?.cleanup();
  }
}
