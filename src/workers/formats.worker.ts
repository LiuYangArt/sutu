import type { FormatWorkerError, ProjectDataV2, ProjectFormat } from '@/platform/formats/types';
import initFormatsWasm, {
  load_project_core_from_bytes,
  save_project_core_to_bytes,
} from '@/wasm/sutu-formats-wasm/pkg/sutu_formats_wasm';

interface LoadProjectRequest {
  type: 'load_project';
  requestId: number;
  bytes: ArrayBuffer;
  fileNameHint?: string;
}

interface SaveProjectRequest {
  type: 'save_project';
  requestId: number;
  format: ProjectFormat;
  project: ProjectDataV2;
}

type FormatsWorkerRequest = LoadProjectRequest | SaveProjectRequest;

interface LoadProjectSuccessResponse {
  type: 'load_project_success';
  requestId: number;
  project: ProjectDataV2;
}

interface SaveProjectSuccessResponse {
  type: 'save_project_success';
  requestId: number;
  bytes: ArrayBuffer;
}

interface WorkerErrorResponse {
  type: 'worker_error';
  requestId: number;
  error: FormatWorkerError;
}

type FormatsWorkerResponse =
  | LoadProjectSuccessResponse
  | SaveProjectSuccessResponse
  | WorkerErrorResponse;
let wasmInitPromise: Promise<unknown> | null = null;

function normalizeError(error: unknown): FormatWorkerError {
  if (error && typeof error === 'object') {
    const maybeError = error as { code?: unknown; message?: unknown };
    if (typeof maybeError.message === 'string') {
      return {
        ...(typeof maybeError.code === 'string' ? { code: maybeError.code } : {}),
        message: maybeError.message,
      };
    }
  }

  if (error instanceof Error) {
    return { message: error.message };
  }

  return { message: String(error) };
}

async function ensureFormatsWasmInitialized(): Promise<void> {
  if (!wasmInitPromise) {
    wasmInitPromise = initFormatsWasm();
  }
  await wasmInitPromise;
}

function postWorkerError(requestId: number, error: unknown): void {
  const response: WorkerErrorResponse = {
    type: 'worker_error',
    requestId,
    error: normalizeError(error),
  };
  workerScope.postMessage(response);
}

const workerScope = self as typeof self & {
  onmessage: ((event: MessageEvent<FormatsWorkerRequest>) => void) | null;
  postMessage: (message: FormatsWorkerResponse, transfer?: Transferable[]) => void;
};

workerScope.onmessage = async (event: MessageEvent<FormatsWorkerRequest>) => {
  const payload = event.data;

  try {
    await ensureFormatsWasmInitialized();
    if (payload.type === 'load_project') {
      const project = load_project_core_from_bytes(
        new Uint8Array(payload.bytes),
        payload.fileNameHint ?? null
      ) as ProjectDataV2;
      const response: LoadProjectSuccessResponse = {
        type: 'load_project_success',
        requestId: payload.requestId,
        project,
      };
      workerScope.postMessage(response);
      return;
    }

    const bytes = save_project_core_to_bytes(payload.format, payload.project);
    const uint8 = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
    const response: SaveProjectSuccessResponse = {
      type: 'save_project_success',
      requestId: payload.requestId,
      bytes: Uint8Array.from(uint8).buffer,
    };
    workerScope.postMessage(response, [response.bytes]);
  } catch (error) {
    postWorkerError(payload.requestId, error);
  }
};
