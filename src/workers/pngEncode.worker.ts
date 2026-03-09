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

const workerScope = self as typeof self & {
  onmessage: ((event: MessageEvent<EncodeBitmapRequest>) => void) | null;
  postMessage: (message: EncodeBitmapResponse, transfer?: Transferable[]) => void;
};

function postWorkerError(requestId: number, error: unknown): void {
  workerScope.postMessage({
    type: 'encode_bitmap_error',
    requestId,
    reason: error instanceof Error ? error.message : String(error),
  });
}

workerScope.onmessage = async (event: MessageEvent<EncodeBitmapRequest>) => {
  const payload = event.data;
  if (payload.type !== 'encode_bitmap') {
    postWorkerError(payload.requestId, 'unsupported request');
    return;
  }

  let bitmapClosed = false;
  const closeBitmap = (): void => {
    if (bitmapClosed) {
      return;
    }
    bitmapClosed = true;
    payload.bitmap.close();
  };

  try {
    if (typeof OffscreenCanvas === 'undefined') {
      throw new Error('OffscreenCanvas is not available');
    }
    const canvas = new OffscreenCanvas(payload.width, payload.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Failed to create 2D context in PNG encode worker');
    }
    ctx.clearRect(0, 0, payload.width, payload.height);
    ctx.drawImage(payload.bitmap, 0, 0, payload.width, payload.height);
    closeBitmap();

    const blob = await canvas.convertToBlob({ type: 'image/png' });
    const bytes = await blob.arrayBuffer();
    workerScope.postMessage(
      {
        type: 'encode_bitmap_success',
        requestId: payload.requestId,
        bytes,
      },
      [bytes]
    );
  } catch (error) {
    closeBitmap();
    postWorkerError(payload.requestId, error);
  }
};

export {};
