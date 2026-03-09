import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  encodeCanvasToPngBytes,
  encodeImageDataToPngBytes,
  resetPngEncodeWorkerForTests,
} from '../pngEncode';

describe('pngEncode', () => {
  const originalWorker = globalThis.Worker;
  const originalCreateImageBitmap = globalThis.createImageBitmap;

  beforeEach(() => {
    resetPngEncodeWorkerForTests();
  });

  afterEach(() => {
    resetPngEncodeWorkerForTests();
    globalThis.Worker = originalWorker;
    globalThis.createImageBitmap = originalCreateImageBitmap;
    vi.restoreAllMocks();
  });

  it('falls back to canvas.toBlob when worker encoding is unavailable', async () => {
    globalThis.Worker = undefined as unknown as typeof Worker;

    const canvas = document.createElement('canvas');
    canvas.width = 2;
    canvas.height = 2;
    canvas.toBlob = vi.fn((callback: BlobCallback) => {
      callback(new Blob([Uint8Array.from([1, 2, 3])], { type: 'image/png' }));
    });

    const bytes = await encodeCanvasToPngBytes(canvas);

    expect(Array.from(bytes ?? [])).toEqual([1, 2, 3]);
  });

  it('uses the PNG worker when worker and createImageBitmap are available', async () => {
    const bitmap = {
      width: 4,
      height: 5,
      close: vi.fn(),
    } as unknown as ImageBitmap;

    globalThis.createImageBitmap = vi.fn().mockResolvedValue(bitmap);

    class MockWorker {
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;

      postMessage(message: { requestId: number }): void {
        queueMicrotask(() => {
          this.onmessage?.({
            data: {
              type: 'encode_bitmap_success',
              requestId: message.requestId,
              bytes: Uint8Array.from([9, 8, 7]).buffer,
            },
          } as MessageEvent);
        });
      }

      terminate(): void {}
    }

    globalThis.Worker = MockWorker as unknown as typeof Worker;

    const canvas = document.createElement('canvas');
    const bytes = await encodeCanvasToPngBytes(canvas);

    expect(Array.from(bytes ?? [])).toEqual([9, 8, 7]);
    expect(globalThis.createImageBitmap).toHaveBeenCalledWith(canvas);
  });

  it('encodes image data through the same worker path', async () => {
    const bitmap = {
      width: 1,
      height: 1,
      close: vi.fn(),
    } as unknown as ImageBitmap;

    globalThis.createImageBitmap = vi.fn().mockResolvedValue(bitmap);

    class MockWorker {
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;

      postMessage(message: { requestId: number }): void {
        queueMicrotask(() => {
          this.onmessage?.({
            data: {
              type: 'encode_bitmap_success',
              requestId: message.requestId,
              bytes: Uint8Array.from([5, 4, 3]).buffer,
            },
          } as MessageEvent);
        });
      }

      terminate(): void {}
    }

    globalThis.Worker = MockWorker as unknown as typeof Worker;

    const bytes = await encodeImageDataToPngBytes(
      new ImageData(new Uint8ClampedArray([255, 0, 0, 255]), 1, 1)
    );

    expect(Array.from(bytes ?? [])).toEqual([5, 4, 3]);
  });
});
