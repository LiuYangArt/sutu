import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SelectionPoint } from '@/stores/selection';
import type {
  LassoTextureSessionCancelledPayload,
  LassoTextureSessionPathPayload,
  LassoTextureSessionStartedPayload,
} from '../selectionHandlerTypes';
import {
  useLassoTextureStrokeSession,
  type UseLassoTextureStrokeSessionParams,
} from './useLassoTextureStrokeSession';

interface Deferred<Value> {
  promise: Promise<Value>;
  resolve: (value: Value) => void;
  reject: (reason?: unknown) => void;
}

const firstPoint: SelectionPoint = { x: 1, y: 1, type: 'freehand' };
const pathA: SelectionPoint[] = [
  firstPoint,
  { x: 5, y: 1, type: 'freehand' },
  { x: 5, y: 5, type: 'freehand' },
];
const pathB: SelectionPoint[] = [...pathA, { x: 1, y: 5, type: 'freehand' }];
const pathC: SelectionPoint[] = [...pathB, { x: 1, y: 1, type: 'freehand' }];

function deferred<Value>(): Deferred<Value> {
  let resolve!: (value: Value) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<Value>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function started(
  sessionId = 1,
  layerId = 'layer-1',
  pointerId: number | null = 7
): LassoTextureSessionStartedPayload {
  return {
    sessionId,
    pointerId,
    layerId,
    point: firstPoint,
  };
}

function pathPayload(
  path: SelectionPoint[],
  sessionId = 1,
  layerId = 'layer-1',
  pointerId: number | null = 7
): LassoTextureSessionPathPayload {
  return { sessionId, pointerId, layerId, path };
}

function cancelled(
  sessionId = 1,
  layerId = 'layer-1',
  pointerId: number | null = 7
): LassoTextureSessionCancelledPayload {
  return { sessionId, pointerId, layerId, reason: 'pointercancel' };
}

function createParams(
  overrides: Partial<UseLassoTextureStrokeSessionParams> = {}
): UseLassoTextureStrokeSessionParams {
  return {
    enabled: true,
    activeLayerId: 'layer-1',
    prewarm: vi.fn(),
    capture: vi.fn(),
    begin: vi.fn(),
    render: vi.fn(),
    renderGpuFrame: vi.fn(),
    waitForRenderWork: vi.fn(async () => undefined),
    commit: vi.fn(() => ({ committed: true })),
    abort: vi.fn(),
    discard: vi.fn(),
    save: vi.fn(),
    composite: vi.fn(),
    updateThumbnail: vi.fn(),
    onError: vi.fn(),
    ...overrides,
  };
}

async function flushAsyncWork(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 12; index += 1) {
      await Promise.resolve();
    }
  });
}

describe('useLassoTextureStrokeSession', () => {
  let nextFrameId: number;
  let frames: Map<number, FrameRequestCallback>;

  beforeEach(() => {
    nextFrameId = 1;
    frames = new Map();
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      const frameId = nextFrameId;
      nextFrameId += 1;
      frames.set(frameId, callback);
      return frameId;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((frameId) => {
      frames.delete(frameId);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps only the newest starting path and schedules one RAF', async () => {
    const prewarm = deferred<void>();
    const params = createParams({ prewarm: vi.fn(() => prewarm.promise) });
    const { result } = renderHook(() => useLassoTextureStrokeSession(params));

    act(() => {
      result.current.start(started());
      result.current.update(pathPayload(pathA));
      result.current.update(pathPayload(pathB));
      result.current.update(pathPayload(pathC));
    });

    expect(params.capture).not.toHaveBeenCalled();
    expect(params.render).not.toHaveBeenCalled();
    expect(frames.size).toBe(0);

    prewarm.resolve();
    await flushAsyncWork();

    expect(params.capture).not.toHaveBeenCalled();
    expect(params.begin).toHaveBeenCalledOnce();
    expect(frames.size).toBe(1);

    act(() => {
      result.current.update(pathPayload([...pathC, { x: 3, y: 3 }]));
      result.current.update(pathPayload(pathB));
    });
    expect(frames.size).toBe(1);

    const frame = [...frames.values()][0];
    expect(frame).toBeDefined();
    act(() => frame?.(16));

    expect(params.render).toHaveBeenCalledOnce();
    expect(params.renderGpuFrame).toHaveBeenCalledOnce();
    expect(params.render).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 1,
        pointerId: 7,
        layerId: 'layer-1',
        path: pathB,
        frameIndex: 0,
      })
    );
    expect(params.render).toHaveBeenCalledWith(
      expect.not.objectContaining({ token: expect.anything() })
    );
  });

  it('renders the newest path on every available animation frame', async () => {
    const params = createParams();
    const { result } = renderHook(() => useLassoTextureStrokeSession(params));

    act(() => {
      result.current.start(started());
      result.current.update(pathPayload(pathA));
    });
    await flushAsyncWork();

    const [firstFrameId, firstFrame] = [...frames.entries()][0] ?? [];
    expect(firstFrame).toBeDefined();
    if (firstFrameId !== undefined) frames.delete(firstFrameId);
    act(() => firstFrame?.(16));
    expect(params.render).toHaveBeenNthCalledWith(1, expect.objectContaining({ path: pathA }));
    await flushAsyncWork();

    act(() => result.current.update(pathPayload(pathB)));
    const secondFrame = [...frames.values()][0];
    expect(secondFrame).toBeDefined();
    act(() => secondFrame?.(32));

    expect(params.render).toHaveBeenNthCalledWith(2, expect.objectContaining({ path: pathB }));
    expect(params.renderGpuFrame).toHaveBeenCalledTimes(2);
  });

  it('keeps at most one GPU frame in flight and renders only the latest queued path', async () => {
    const gpuWork = deferred<void>();
    const params = createParams({ waitForRenderWork: vi.fn(() => gpuWork.promise) });
    const { result } = renderHook(() => useLassoTextureStrokeSession(params));

    act(() => {
      result.current.start(started());
      result.current.update(pathPayload(pathA));
    });
    await flushAsyncWork();

    const [firstFrameId, firstFrame] = [...frames.entries()][0] ?? [];
    expect(firstFrame).toBeDefined();
    if (firstFrameId !== undefined) frames.delete(firstFrameId);
    act(() => firstFrame?.(16));
    expect(params.render).toHaveBeenCalledOnce();

    act(() => {
      result.current.update(pathPayload(pathB));
      result.current.update(pathPayload(pathC));
    });
    expect(frames.size).toBe(0);
    expect(params.render).toHaveBeenCalledOnce();

    gpuWork.resolve();
    await flushAsyncWork();
    expect(frames.size).toBe(1);

    const latestFrame = [...frames.values()][0];
    act(() => latestFrame?.(32));
    expect(params.render).toHaveBeenCalledTimes(2);
    expect(params.render).toHaveBeenLastCalledWith(expect.objectContaining({ path: pathC }));
  });

  it('reports an uncommitted GPU result instead of silently discarding it', async () => {
    const params = createParams({ commit: vi.fn(() => ({ committed: false })) });
    const { result } = renderHook(() => useLassoTextureStrokeSession(params));

    act(() => result.current.start(started()));
    await flushAsyncWork();

    await expect(result.current.finish(pathPayload(pathC))).resolves.toBe(false);
    expect(params.onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Lasso Texture GPU commit produced no output' }),
      'commit',
      expect.objectContaining({ sessionId: 1 })
    );
    expect(params.abort).toHaveBeenCalledOnce();
    expect(params.discard).toHaveBeenCalledOnce();
  });

  it('drains the final path once and shares duplicate finish work', async () => {
    const commit = deferred<{ committed: boolean }>();
    const params = createParams({ commit: vi.fn(() => commit.promise) });
    const { result } = renderHook(() => useLassoTextureStrokeSession(params));

    act(() => {
      result.current.start(started());
      result.current.update(pathPayload(pathA));
    });
    await flushAsyncWork();
    expect(frames.size).toBe(1);

    let firstFinish!: Promise<boolean>;
    let duplicateFinish!: Promise<boolean>;
    act(() => {
      firstFinish = result.current.finish(pathPayload(pathC));
      duplicateFinish = result.current.finish(pathPayload(pathC));
    });
    expect(firstFinish).toBe(duplicateFinish);
    await flushAsyncWork();

    expect(frames.size).toBe(0);
    expect(params.render).toHaveBeenCalledOnce();
    expect(params.render).toHaveBeenCalledWith(expect.objectContaining({ path: pathC }));
    expect(params.renderGpuFrame).toHaveBeenCalledOnce();
    expect(params.capture).toHaveBeenCalledOnce();
    expect(params.commit).toHaveBeenCalledOnce();

    commit.resolve({ committed: true });
    await expect(firstFinish).resolves.toBe(true);
    await expect(duplicateFinish).resolves.toBe(true);

    expect(params.save).toHaveBeenCalledOnce();
    expect(params.updateThumbnail).toHaveBeenCalledWith('layer-1');
    expect(params.composite).toHaveBeenCalledOnce();
    expect(params.abort).not.toHaveBeenCalled();
    expect(params.discard).not.toHaveBeenCalled();
  });

  it('invalidates an async begin before starting the replacement session', async () => {
    const firstBegin = deferred<void>();
    const begin = vi.fn((context) => (context.sessionId === 1 ? firstBegin.promise : undefined));
    const params = createParams({ begin });
    const { result } = renderHook(() => useLassoTextureStrokeSession(params));

    act(() => result.current.start(started(1)));
    await flushAsyncWork();
    expect(begin).toHaveBeenCalledOnce();

    act(() => {
      result.current.cancel(cancelled(1));
      result.current.start(started(2));
      result.current.update(pathPayload(pathC, 2));
    });

    expect(begin).toHaveBeenCalledOnce();
    expect(params.abort).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 1 }));
    expect(params.discard).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 1 }));

    firstBegin.resolve();
    await flushAsyncWork();

    expect(begin).toHaveBeenCalledTimes(2);
    expect(begin).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 2 }));
    expect(params.render).not.toHaveBeenCalled();
    expect(frames.size).toBe(1);

    const frame = [...frames.values()][0];
    act(() => frame?.(32));
    expect(params.render).toHaveBeenCalledOnce();
    expect(params.render).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 2 }));
  });

  it('ignores foreign identities and safely cancels on layer change and unmount', async () => {
    const initialParams = createParams();
    const { result, rerender, unmount } = renderHook(
      ({ params }) => useLassoTextureStrokeSession(params),
      { initialProps: { params: initialParams } }
    );

    act(() => result.current.start(started()));
    await flushAsyncWork();
    act(() => {
      result.current.update(pathPayload(pathC, 99));
      result.current.cancel(cancelled(99));
    });
    await expect(result.current.finish(pathPayload(pathC, 99))).resolves.toBe(false);
    expect(initialParams.abort).not.toHaveBeenCalled();
    expect(frames.size).toBe(0);

    rerender({ params: { ...initialParams, activeLayerId: 'layer-2' } });
    expect(initialParams.abort).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 1 }));
    expect(initialParams.discard).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 1 }));
    expect(initialParams.composite).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 1 }));

    rerender({ params: { ...initialParams, activeLayerId: 'layer-2' } });
    act(() => {
      result.current.start(started(2, 'layer-2'));
      result.current.update(pathPayload(pathC, 2, 'layer-2'));
    });
    await flushAsyncWork();
    expect(frames.size).toBe(1);

    unmount();
    expect(frames.size).toBe(0);
    expect(initialParams.abort).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 2 }));
    expect(initialParams.discard).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 2 }));
    expect(initialParams.composite).toHaveBeenCalledTimes(1);
  });

  it('reports startup errors and releases partial work', async () => {
    const failure = new Error('prewarm failed');
    const params = createParams({ prewarm: vi.fn(() => Promise.reject(failure)) });
    const { result } = renderHook(() => useLassoTextureStrokeSession(params));

    act(() => result.current.start(started()));
    await flushAsyncWork();

    expect(params.onError).toHaveBeenCalledWith(
      failure,
      'prewarm',
      expect.objectContaining({ sessionId: 1, layerId: 'layer-1' })
    );
    expect(params.abort).toHaveBeenCalledOnce();
    expect(params.discard).toHaveBeenCalledOnce();
    expect(params.composite).toHaveBeenCalledOnce();
    expect(params.begin).not.toHaveBeenCalled();
    expect(params.render).not.toHaveBeenCalled();
  });
});
