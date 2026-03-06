import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectDataV2 } from '@/platform/formats/types';

class MockWorker {
  static instances: MockWorker[] = [];

  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  postedMessages: Array<{ message: unknown; transfer: Transferable[] }> = [];

  constructor(
    readonly scriptUrl: URL | string,
    readonly options?: WorkerOptions
  ) {
    MockWorker.instances.push(this);
  }

  postMessage(message: unknown, transfer: Transferable[] = []): void {
    this.postedMessages.push({ message, transfer });
  }

  terminate(): void {}

  dispatchMessage(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }

  dispatchError(message = '[formats] worker failed'): void {
    this.onerror?.({ message } as ErrorEvent);
  }

  static latest(): MockWorker {
    const worker = MockWorker.instances[MockWorker.instances.length - 1];
    if (!worker) {
      throw new Error('Expected formats worker to be created');
    }
    return worker;
  }
}

function createProject(): ProjectDataV2 {
  return {
    width: 640,
    height: 480,
    dpi: 72,
    layers: [
      {
        id: 'layer_1',
        name: 'Layer 1',
        type: 'raster',
        visible: true,
        locked: false,
        opacity: 1,
        blendMode: 'normal',
        isBackground: true,
        offsetX: 0,
        offsetY: 0,
        layerPngBytes: [1, 2, 3, 4],
      },
    ],
    flattenedPngBytes: [5, 6, 7, 8],
    thumbnailPngBytes: [9, 10, 11, 12],
  };
}

function createMockFile(name: string, bytes: Uint8Array): File {
  return {
    name,
    arrayBuffer: vi.fn().mockResolvedValue(bytes.buffer.slice(0)),
  } as unknown as File;
}

describe('formats worker service', () => {
  beforeEach(() => {
    vi.resetModules();
    MockWorker.instances = [];
    Object.defineProperty(globalThis, 'Worker', {
      configurable: true,
      writable: true,
      value: MockWorker as unknown as typeof Worker,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(globalThis, 'Worker');
  });

  it('posts load requests to the worker and resolves the returned project', async () => {
    const service = await import('@/platform/formats/service');
    const inputBytes = new Uint8Array([1, 2, 3, 4]);
    const file = createMockFile('sample.ora', inputBytes);
    const project = createProject();

    const loadPromise = service.loadProjectFromFile(file);

    const worker = MockWorker.latest();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(worker.options).toMatchObject({ type: 'module' });
    expect(worker.postedMessages).toHaveLength(1);

    const posted = worker.postedMessages[0];
    const payload = posted?.message as {
      type: string;
      requestId: number;
      bytes: ArrayBuffer;
      fileNameHint?: string;
    };
    expect(payload.type).toBe('load_project');
    expect(payload.fileNameHint).toBe('sample.ora');
    expect(payload.bytes).toBeInstanceOf(ArrayBuffer);
    expect(posted?.transfer).toEqual([payload.bytes]);

    worker.dispatchMessage({
      type: 'load_project_success',
      requestId: payload.requestId,
      project,
    });

    await expect(loadPromise).resolves.toEqual(project);
  });

  it('posts save requests to the worker and returns encoded bytes', async () => {
    const service = await import('@/platform/formats/service');
    const project = createProject();

    const savePromise = service.saveProjectToBytes('psd', project);

    const worker = MockWorker.latest();
    expect(worker.postedMessages).toHaveLength(1);

    const posted = worker.postedMessages[0];
    const payload = posted?.message as {
      type: string;
      requestId: number;
      format: string;
      project: ProjectDataV2;
    };
    expect(payload).toMatchObject({
      type: 'save_project',
      format: 'psd',
      project,
    });

    const encodedBytes = Uint8Array.from([9, 8, 7, 6]);
    worker.dispatchMessage({
      type: 'save_project_success',
      requestId: payload.requestId,
      bytes: encodedBytes.buffer,
    });

    await expect(savePromise).resolves.toEqual(encodedBytes);
  });

  it('maps worker errors into user-facing Error objects', async () => {
    const service = await import('@/platform/formats/service');
    const project = createProject();

    const savePromise = service.saveProjectToBytes('ora', project);

    const worker = MockWorker.latest();
    const payload = worker.postedMessages[0]?.message as { requestId: number };
    worker.dispatchMessage({
      type: 'worker_error',
      requestId: payload.requestId,
      error: {
        code: 'invalid_file',
        message: 'Corrupted ORA payload',
      },
    });

    await expect(savePromise).rejects.toThrow('[invalid_file] Corrupted ORA payload');
  });
});
