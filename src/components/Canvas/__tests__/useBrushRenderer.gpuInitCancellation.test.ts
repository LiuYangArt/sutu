import { act, renderHook, waitFor } from '@testing-library/react';
import { useBrushRenderer } from '../useBrushRenderer';

const gpuState = vi.hoisted(() => ({
  instances: [] as Array<{
    destroy: ReturnType<typeof vi.fn>;
    resolvePrewarm: () => void;
    prewarmDualStroke: ReturnType<typeof vi.fn<[], Promise<void>>>;
  }>,
  initializePromise: null as Promise<boolean> | null,
}));

vi.mock('@/gpu', () => {
  class MockGPUContext {
    static instance = new MockGPUContext();
    device: GPUDevice | null = {} as GPUDevice;

    static getInstance(): MockGPUContext {
      return MockGPUContext.instance;
    }

    async initialize(): Promise<boolean> {
      return gpuState.initializePromise ?? true;
    }
  }

  class MockGPUStrokeAccumulator {
    readonly destroy = vi.fn();
    private readonly prewarmPromise: Promise<void>;
    private readonly resolvePrewarmInternal: () => void;

    constructor() {
      let resolvePrewarm: (() => void) | null = null;
      this.prewarmPromise = new Promise<void>((resolve) => {
        resolvePrewarm = () => resolve();
      });
      this.resolvePrewarmInternal = () => resolvePrewarm?.();
      gpuState.instances.push({
        destroy: this.destroy,
        resolvePrewarm: this.resolvePrewarmInternal,
        prewarmDualStroke: this.prewarmDualStroke,
      });
    }

    prewarmDualStroke = vi.fn(async (): Promise<void> => {
      await this.prewarmPromise;
    });

    prewarmDualBrushTexture(): void {}
    resize(): void {}
    beginStroke(): void {}
    setDualBrushState(): void {}
    stampSecondaryDab(): void {}
    stampDab(): void {}
    flush(): void {}
    consumeFallbackRequest(): string | null {
      return null;
    }
    async prepareEndStroke(): Promise<void> {}
    async finishPreviewStroke(): Promise<void> {}
    compositeToLayer(): void {}
    clear(): void {}
    getCanvas(): HTMLCanvasElement {
      return document.createElement('canvas');
    }
    isActive(): boolean {
      return false;
    }
    getDebugRects(): null {
      return null;
    }
    setPreviewReadbackEnabled(): void {}
    getScratchTexture(): GPUTexture {
      return {} as GPUTexture;
    }
    getRenderScale(): number {
      return 1;
    }
    getDirtyRect(): { left: number; top: number; right: number; bottom: number } {
      return { left: 0, top: 0, right: 1, bottom: 1 };
    }
    getDiagnosticSnapshot(): null {
      return null;
    }
    resetDiagnostics(): void {}
    abortStroke(): void {}
  }

  return {
    GPUContext: MockGPUContext,
    GPUStrokeAccumulator: MockGPUStrokeAccumulator,
    shouldUseGPU: () => true,
    reportGPUFallback: vi.fn(),
  };
});

describe('useBrushRenderer GPU init lifecycle', () => {
  beforeEach(() => {
    gpuState.instances.length = 0;
    gpuState.initializePromise = null;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    gpuState.instances.length = 0;
    gpuState.initializePromise = null;
  });

  it('does not create GPU resources after unmount cancels pending context initialization', async () => {
    let resolveInitialize: ((supported: boolean) => void) | null = null;
    gpuState.initializePromise = new Promise<boolean>((resolve) => {
      resolveInitialize = resolve;
    });

    const { unmount } = renderHook(() =>
      useBrushRenderer({
        width: 128,
        height: 128,
        renderMode: 'gpu',
      })
    );

    unmount();
    await act(async () => {
      resolveInitialize?.(true);
      await gpuState.initializePromise;
    });

    expect(gpuState.instances).toHaveLength(0);
  });

  it('publishes the GPU buffer without prewarming disabled dual brush resources', async () => {
    const { unmount } = renderHook(() =>
      useBrushRenderer({
        width: 128,
        height: 128,
        renderMode: 'gpu',
      })
    );

    await waitFor(() => {
      expect(gpuState.instances).toHaveLength(1);
    });

    const instance = gpuState.instances[0];
    if (!instance) {
      throw new Error('expected pending GPU instance');
    }

    expect(instance.prewarmDualStroke).not.toHaveBeenCalled();
    unmount();
    expect(instance.destroy).toHaveBeenCalledTimes(1);
  });
});
