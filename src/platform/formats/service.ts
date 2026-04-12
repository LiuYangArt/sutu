import type { FormatWorkerError, ProjectDataV2, ProjectFormat } from '@/platform/formats/types';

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

type PendingRequest =
  | {
      kind: 'load';
      resolve: (project: ProjectDataV2) => void;
      reject: (error: Error) => void;
    }
  | {
      kind: 'save';
      resolve: (bytes: Uint8Array) => void;
      reject: (error: Error) => void;
    };

let formatsWorker: Worker | null | undefined;
let requestSeq = 1;
const pendingRequests = new Map<number, PendingRequest>();
const WORKER_UNAVAILABLE_MESSAGE = '[formats] Worker is unavailable in this runtime';

function toError(error: FormatWorkerError): Error {
  const message = error.code ? `[${error.code}] ${error.message}` : error.message;
  return new Error(message);
}

function postWorkerRequest<T>(
  buildPending: (resolve: (value: T) => void, reject: (error: Error) => void) => PendingRequest,
  send: (requestId: number) => void
): Promise<T> {
  const requestId = requestSeq++;
  return new Promise<T>((resolve, reject) => {
    pendingRequests.set(requestId, buildPending(resolve, reject));
    send(requestId);
  });
}

function ensureFormatsWorker(): Worker {
  if (formatsWorker) return formatsWorker;
  if (formatsWorker === null) {
    throw new Error(WORKER_UNAVAILABLE_MESSAGE);
  }
  if (typeof Worker === 'undefined') {
    formatsWorker = null;
    throw new Error(WORKER_UNAVAILABLE_MESSAGE);
  }

  try {
    const worker = new Worker(new URL('../../workers/formats.worker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onmessage = (event: MessageEvent<FormatsWorkerResponse>) => {
      const payload = event.data;
      const pending = pendingRequests.get(payload.requestId);
      if (!pending) return;
      pendingRequests.delete(payload.requestId);

      if (payload.type === 'worker_error') {
        pending.reject(toError(payload.error));
        return;
      }

      if (payload.type === 'load_project_success' && pending.kind === 'load') {
        pending.resolve(payload.project);
        return;
      }

      if (payload.type === 'save_project_success' && pending.kind === 'save') {
        pending.resolve(new Uint8Array(payload.bytes));
        return;
      }

      pending.reject(new Error('[formats] Worker returned mismatched response payload'));
    };
    worker.onerror = (event) => {
      formatsWorker = null;
      const error = new Error(event.message || '[formats] Worker execution failed');
      for (const pending of pendingRequests.values()) {
        pending.reject(error);
      }
      pendingRequests.clear();
    };
    formatsWorker = worker;
  } catch (error) {
    formatsWorker = null;
    throw error instanceof Error ? error : new Error(String(error));
  }

  return formatsWorker;
}

export async function pickWebProjectFiles(accept = '.ora,.psd'): Promise<File[]> {
  if (typeof document === 'undefined') {
    return [];
  }

  return new Promise<File[]>((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = false;
    input.style.display = 'none';

    const cleanup = () => {
      input.remove();
    };

    input.addEventListener('change', () => {
      const files = input.files ? [...input.files] : [];
      cleanup();
      resolve(files);
    });

    document.body.appendChild(input);
    input.click();
  });
}

export async function loadProjectFromFile(file: File): Promise<ProjectDataV2> {
  const worker = ensureFormatsWorker();
  const bytes = await file.arrayBuffer();
  return postWorkerRequest(
    (resolve, reject) => ({
      kind: 'load',
      resolve,
      reject,
    }),
    (requestId) => {
      const payload: LoadProjectRequest = {
        type: 'load_project',
        requestId,
        bytes,
        fileNameHint: file.name,
      };
      worker.postMessage(payload, [bytes]);
    }
  );
}

export async function saveProjectToBytes(
  format: ProjectFormat,
  project: ProjectDataV2
): Promise<Uint8Array> {
  const worker = ensureFormatsWorker();
  return postWorkerRequest(
    (resolve, reject) => ({
      kind: 'save',
      resolve,
      reject,
    }),
    (requestId) => {
      const payload: SaveProjectRequest = {
        type: 'save_project',
        requestId,
        format,
        project,
      };
      worker.postMessage(payload);
    }
  );
}
