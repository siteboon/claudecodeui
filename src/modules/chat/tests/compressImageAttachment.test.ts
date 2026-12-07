import { afterEach, describe, expect, it, vi } from 'vitest';

import { compressImageAttachment } from '@/modules/chat/utils/compressImageAttachment';

const makeFile = (size: number, name: string, type: string) =>
  new File([new Uint8Array(size)], name, { type, lastModified: 1700000000000 });

const stubBrowserCanvas = ({
  sourceWidth,
  sourceHeight,
  toBlobImpl,
}: {
  sourceWidth: number;
  sourceHeight: number;
  toBlobImpl: (cb: BlobCallback, mimeType?: string, quality?: number) => void;
}) => {
  const close = vi.fn();
  const drawImage = vi.fn();
  const fillRect = vi.fn();
  const createdCanvases: Array<{ width: number; height: number }> = [];

  vi.stubGlobal(
    'createImageBitmap',
    vi.fn().mockResolvedValue({ width: sourceWidth, height: sourceHeight, close }),
  );

  const originalCreateElement = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
    if (tagName === 'canvas') {
      const fakeCanvas = {
        width: 0,
        height: 0,
        getContext: vi.fn().mockReturnValue({
          drawImage,
          fillRect,
          fillStyle: '',
        }),
        toBlob: vi.fn(toBlobImpl),
      };
      createdCanvases.push(fakeCanvas);
      return fakeCanvas as unknown as HTMLCanvasElement;
    }
    return originalCreateElement(tagName);
  }) as typeof document.createElement);

  return { close, drawImage, fillRect, createdCanvases };
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('compressImageAttachment', () => {
  it('leaves non-PNG files and PNGs under 500 KB untouched', async () => {
    const createBitmap = vi.fn();
    vi.stubGlobal('createImageBitmap', createBitmap);

    const smallPng = makeFile(200 * 1024, 'small.png', 'image/png');
    const largeJpg = makeFile(2 * 1024 * 1024, 'photo.jpg', 'image/jpeg');
    const largeText = makeFile(1024 * 1024, 'log.txt', 'text/plain');

    expect(await compressImageAttachment(smallPng)).toBe(smallPng);
    expect(await compressImageAttachment(largeJpg)).toBe(largeJpg);
    expect(await compressImageAttachment(largeText)).toBe(largeText);
    expect(createBitmap).not.toHaveBeenCalled();
  });

  it('scales oversized PNG screenshots down to 2048px max side and encodes as WebP', async () => {
    const { close, createdCanvases } = stubBrowserCanvas({
      sourceWidth: 4096,
      sourceHeight: 2048,
      toBlobImpl: (cb, mimeType) => {
        cb(new Blob([new Uint8Array(180 * 1024)], { type: mimeType ?? 'image/webp' }));
      },
    });

    const original = makeFile(2_600_000, 'screenshot.png', 'image/png');
    const result = await compressImageAttachment(original);

    expect(result).not.toBe(original);
    expect(result.name).toBe('screenshot.webp');
    expect(result.type).toBe('image/webp');
    expect(result.size).toBe(180 * 1024);
    expect(result.lastModified).toBe(original.lastModified);
    expect(createdCanvases[0]?.width).toBe(2048);
    expect(createdCanvases[0]?.height).toBe(1024);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('falls back to JPEG with a white fill when WebP encoding is not supported', async () => {
    const { fillRect, close } = stubBrowserCanvas({
      sourceWidth: 1600,
      sourceHeight: 900,
      toBlobImpl: (cb, mimeType) => {
        if (mimeType === 'image/webp') {
          // Browsers without WebP encoder return PNG instead.
          cb(new Blob([new Uint8Array(900 * 1024)], { type: 'image/png' }));
          return;
        }
        cb(new Blob([new Uint8Array(220 * 1024)], { type: 'image/jpeg' }));
      },
    });

    const original = makeFile(1_800_000, 'capture.PNG', 'image/png');
    const result = await compressImageAttachment(original);

    expect(result.name).toBe('capture.jpg');
    expect(result.type).toBe('image/jpeg');
    expect(result.size).toBe(220 * 1024);
    expect(fillRect).toHaveBeenCalledWith(0, 0, 1600, 900);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('keeps the original PNG when re-encoding does not save enough bytes or decode fails', async () => {
    stubBrowserCanvas({
      sourceWidth: 1200,
      sourceHeight: 800,
      toBlobImpl: (cb, mimeType) => {
        cb(new Blob([new Uint8Array(950 * 1024)], { type: mimeType ?? 'image/webp' }));
      },
    });

    const original = makeFile(1_000_000, 'dense.png', 'image/png');
    expect(await compressImageAttachment(original)).toBe(original);

    vi.stubGlobal('createImageBitmap', vi.fn().mockRejectedValue(new Error('corrupt')));
    expect(await compressImageAttachment(original)).toBe(original);
  });
});
