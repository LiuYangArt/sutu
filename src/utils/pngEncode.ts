interface EncodeBitmapRequest {
  type: 'encode_bitmap';
  requestId: number;
  bitmap: ImageBitmap;
  width: number;
  height: number;
}

interface EncodeBitmapSuccessResponse {
  type: 'encode_bitmap_success';
  requestId: number;
  bytes: ArrayBuffer;
}

interface EncodeBitmapErrorResponse {
  type: 'encode_bitmap_error';
  requestId: number;
  reason?: string;
}

type EncodeBitmapResponse = EncodeBitmapSuccessResponse | EncodeBitmapErrorResponse;

interface PendingEncodeRequest {
  resolve: (bytes: Uint8Array | null) => void;
}

export interface PngEncodeTimingMetrics {
  imageBitmapMs: number;
  pngEncodeMs: number;
  path: 'worker' | 'toBlob' | 'dataUrl';
}

export interface PngEncodeTimedResult {
  bytes: Uint8Array;
  timing: PngEncodeTimingMetrics;
}

const TO_BLOB_TIMEOUT_MS = 200;

let pngEncodeWorker: Worker | null | undefined;
let pngEncodeRequestSeq = 1;
const pendingRequests = new Map<number, PendingEncodeRequest>();

function dataUrlToPngBytes(dataUrl: string): Uint8Array | undefined {
  const base64Index = dataUrl.indexOf('base64,');
  if (base64Index < 0) return undefined;
  const base64 = dataUrl.slice(base64Index + 'base64,'.length);
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return undefined;
  }
}

function clearPendingRequests(): void {
  const pending = Array.from(pendingRequests.values());
  pendingRequests.clear();
  for (const entry of pending) {
    entry.resolve(null);
  }
}

function shouldSkipCanvasToBlob(canvas: HTMLCanvasElement): boolean {
  if (typeof navigator === 'undefined') {
    return false;
  }

  if (!/\bjsdom\b/i.test(navigator.userAgent)) {
    return false;
  }

  return canvas.toBlob.name === 'toBlob';
}

function ensurePngEncodeWorker(): Worker | null {
  if (pngEncodeWorker !== undefined) {
    return pngEncodeWorker;
  }
  if (typeof Worker === 'undefined') {
    pngEncodeWorker = null;
    return null;
  }

  try {
    const worker = new Worker(new URL('../workers/pngEncode.worker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onmessage = (event: MessageEvent<EncodeBitmapResponse>) => {
      const payload = event.data;
      const pending = pendingRequests.get(payload.requestId);
      if (!pending) {
        return;
      }
      pendingRequests.delete(payload.requestId);
      if (payload.type === 'encode_bitmap_success') {
        pending.resolve(new Uint8Array(payload.bytes));
        return;
      }
      pending.resolve(null);
    };
    worker.onerror = () => {
      pngEncodeWorker = null;
      clearPendingRequests();
    };
    pngEncodeWorker = worker;
  } catch {
    pngEncodeWorker = null;
  }
  return pngEncodeWorker;
}

async function blobToUint8Array(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') {
    return new Uint8Array(await blob.arrayBuffer());
  }

  return await new Promise<Uint8Array>((resolve, reject) => {
    if (typeof FileReader === 'undefined') {
      reject(new Error('FileReader is not available'));
      return;
    }

    const reader = new FileReader();
    reader.onerror = () => {
      reject(reader.error ?? new Error('Failed to read PNG blob'));
    };
    reader.onload = () => {
      const result = reader.result;
      if (!(result instanceof ArrayBuffer)) {
        reject(new Error('PNG blob reader did not return an ArrayBuffer'));
        return;
      }
      resolve(new Uint8Array(result));
    };
    reader.readAsArrayBuffer(blob);
  });
}

async function encodeCanvasWithToBlob(canvas: HTMLCanvasElement): Promise<Uint8Array | undefined> {
  if (typeof canvas.toBlob !== 'function') {
    return undefined;
  }
  if (shouldSkipCanvasToBlob(canvas)) {
    return undefined;
  }

  let blob: Blob | null = null;
  try {
    blob = await new Promise<Blob | null>((resolve) => {
      let settled = false;
      const settle = (value: Blob | null): void => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(value);
      };
      const timeoutHandle = window.setTimeout(() => {
        settle(null);
      }, TO_BLOB_TIMEOUT_MS);

      try {
        canvas.toBlob((value) => {
          window.clearTimeout(timeoutHandle);
          settle(value);
        }, 'image/png');
      } catch {
        window.clearTimeout(timeoutHandle);
        settle(null);
      }
    });
  } catch {
    return undefined;
  }

  if (!blob) {
    return undefined;
  }

  try {
    return await blobToUint8Array(blob);
  } catch {
    return undefined;
  }
}

function encodeCanvasWithDataUrl(canvas: HTMLCanvasElement): Uint8Array | undefined {
  try {
    const dataUrl = canvas.toDataURL('image/png');
    return typeof dataUrl === 'string' ? dataUrlToPngBytes(dataUrl) : undefined;
  } catch {
    return undefined;
  }
}

async function encodeBitmapWithWorker(bitmap: ImageBitmap): Promise<Uint8Array | null> {
  const worker = ensurePngEncodeWorker();
  if (!worker) {
    bitmap.close();
    return null;
  }

  return await new Promise<Uint8Array | null>((resolve) => {
    const requestId = pngEncodeRequestSeq++;
    pendingRequests.set(requestId, { resolve });
    const payload: EncodeBitmapRequest = {
      type: 'encode_bitmap',
      requestId,
      bitmap,
      width: bitmap.width,
      height: bitmap.height,
    };
    worker.postMessage(payload, [bitmap]);
  });
}

async function encodeCanvasWithWorker(canvas: HTMLCanvasElement): Promise<Uint8Array | null> {
  if (typeof createImageBitmap !== 'function') {
    return null;
  }
  try {
    const bitmap = await createImageBitmap(canvas);
    return await encodeBitmapWithWorker(bitmap);
  } catch {
    return null;
  }
}

async function encodeImageDataWithWorkerTimed(
  imageData: ImageData
): Promise<PngEncodeTimedResult | null> {
  if (typeof createImageBitmap !== 'function') {
    return null;
  }
  try {
    const bitmapStart = performance.now();
    const bitmap = await createImageBitmap(imageData);
    const imageBitmapMs = Math.max(0, performance.now() - bitmapStart);
    const encodeStart = performance.now();
    const bytes = await encodeBitmapWithWorker(bitmap);
    const pngEncodeMs = Math.max(0, performance.now() - encodeStart);
    if (!bytes) {
      return null;
    }
    return {
      bytes,
      timing: {
        imageBitmapMs,
        pngEncodeMs,
        path: 'worker',
      },
    };
  } catch {
    return null;
  }
}

function imageDataToCanvas(imageData: ImageData): HTMLCanvasElement | null {
  if (typeof document === 'undefined') {
    return null;
  }
  const canvas = document.createElement('canvas');
  canvas.width = imageData.width;
  canvas.height = imageData.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return null;
  }
  ctx.putImageData(imageData, 0, 0);
  return canvas;
}

export async function encodeCanvasToPngBytes(
  canvas: HTMLCanvasElement
): Promise<Uint8Array | undefined> {
  const workerBytes = await encodeCanvasWithWorker(canvas);
  if (workerBytes) {
    return workerBytes;
  }

  const blobBytes = await encodeCanvasWithToBlob(canvas);
  if (blobBytes) {
    return blobBytes;
  }

  return encodeCanvasWithDataUrl(canvas);
}

export async function encodeImageDataToPngBytesWithTiming(
  imageData: ImageData
): Promise<PngEncodeTimedResult | undefined> {
  const workerResult = await encodeImageDataWithWorkerTimed(imageData);
  if (workerResult) {
    return workerResult;
  }

  const fallbackStart = performance.now();
  const canvas = imageDataToCanvas(imageData);
  if (!canvas) {
    return undefined;
  }
  const blobBytes = await encodeCanvasWithToBlob(canvas);
  if (blobBytes) {
    return {
      bytes: blobBytes,
      timing: {
        imageBitmapMs: 0,
        pngEncodeMs: Math.max(0, performance.now() - fallbackStart),
        path: 'toBlob',
      },
    };
  }
  const dataUrlBytes = encodeCanvasWithDataUrl(canvas);
  if (!dataUrlBytes) {
    return undefined;
  }
  return {
    bytes: dataUrlBytes,
    timing: {
      imageBitmapMs: 0,
      pngEncodeMs: Math.max(0, performance.now() - fallbackStart),
      path: 'dataUrl',
    },
  };
}

export async function encodeImageDataToPngBytes(
  imageData: ImageData
): Promise<Uint8Array | undefined> {
  const result = await encodeImageDataToPngBytesWithTiming(imageData);
  return result?.bytes;
}

export function resetPngEncodeWorkerForTests(): void {
  if (pngEncodeWorker) {
    pngEncodeWorker.terminate();
  }
  pngEncodeWorker = undefined;
  clearPendingRequests();
}
