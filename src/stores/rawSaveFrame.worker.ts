import type { ProjectDataV2, ProjectFormat } from '@/platform/formats/types';
import type { RawSaveWorkspaceCheckpoint } from './rawSaveFrameCore';
import { buildRawSaveFrame } from './rawSaveFrameCore';

interface RawSaveFrameWorkerImageData {
  layerId?: string;
  width: number;
  height: number;
  buffer: ArrayBuffer;
}

interface RawSaveFrameWorkerRequest {
  type: 'build_raw_save_frame';
  requestId: number;
  path: string;
  format: ProjectFormat;
  workspaceCheckpoint: RawSaveWorkspaceCheckpoint | null;
  project: ProjectDataV2;
  layers: Array<RawSaveFrameWorkerImageData & { layerId: string }>;
  flattened: RawSaveFrameWorkerImageData | null;
  compress: boolean;
}

interface RawSaveFrameWorkerSuccessResponse {
  type: 'build_raw_save_frame_success';
  requestId: number;
  frame: ArrayBuffer;
}

interface RawSaveFrameWorkerErrorResponse {
  type: 'build_raw_save_frame_error';
  requestId: number;
  error: string;
}

type RawSaveFrameWorkerResponse =
  | RawSaveFrameWorkerSuccessResponse
  | RawSaveFrameWorkerErrorResponse;

const workerScope = self as typeof self & {
  onmessage: ((event: MessageEvent<RawSaveFrameWorkerRequest>) => void) | null;
  postMessage: (message: RawSaveFrameWorkerResponse, transfer?: Transferable[]) => void;
};

function postWorkerError(requestId: number, error: unknown): void {
  workerScope.postMessage({
    type: 'build_raw_save_frame_error',
    requestId,
    error: error instanceof Error ? error.message : String(error),
  });
}

workerScope.onmessage = (event: MessageEvent<RawSaveFrameWorkerRequest>) => {
  const payload = event.data;
  if (payload.type !== 'build_raw_save_frame') {
    postWorkerError(payload.requestId, 'unsupported request');
    return;
  }

  try {
    const frame = buildRawSaveFrame(
      {
        path: payload.path,
        format: payload.format,
        workspaceCheckpoint: payload.workspaceCheckpoint,
        project: payload.project,
        layerImages: payload.layers.map((layer) => ({
          layerId: layer.layerId,
          imageData: {
            data: new Uint8Array(layer.buffer),
            width: layer.width,
            height: layer.height,
          },
        })),
        flattenedImageData: payload.flattened
          ? {
              data: new Uint8Array(payload.flattened.buffer),
              width: payload.flattened.width,
              height: payload.flattened.height,
            }
          : null,
      },
      { compress: payload.compress }
    );
    if (!(frame.buffer instanceof ArrayBuffer)) {
      throw new Error('Raw save frame is not backed by an ArrayBuffer');
    }
    workerScope.postMessage(
      { type: 'build_raw_save_frame_success', requestId: payload.requestId, frame: frame.buffer },
      [frame.buffer]
    );
  } catch (error) {
    postWorkerError(payload.requestId, error);
  }
};

export {};
