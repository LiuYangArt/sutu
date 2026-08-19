import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSelectionStore } from '../selection';

describe('SelectionStore commitSelection', () => {
  beforeEach(() => {
    const store = useSelectionStore.getState();
    store.deselectAll();
    store.setSelectionMode('new');
    store.setLassoMode('freehand');
    store.setSelectionShape('rect');

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
      this: HTMLCanvasElement
    ) {
      const canvas = this as HTMLCanvasElement;
      return {
        fillStyle: '#ffffff',
        beginPath: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        quadraticCurveTo: vi.fn(),
        bezierCurveTo: vi.fn(),
        closePath: vi.fn(),
        fill: vi.fn(),
        getImageData: vi.fn((_x = 0, _y = 0, w?: number, h?: number) => {
          const width = Math.max(1, Math.floor(w ?? canvas.width ?? 1));
          const height = Math.max(1, Math.floor(h ?? canvas.height ?? 1));
          return new ImageData(new Uint8ClampedArray(width * height * 4), width, height);
        }),
      } as unknown as CanvasRenderingContext2D;
    } as unknown as typeof HTMLCanvasElement.prototype.getContext);
  });

  afterEach(() => {
    useSelectionStore.getState().deselectAll();
    vi.restoreAllMocks();
  });

  it('新建矩形选区时复用创建路径', () => {
    const store = useSelectionStore.getState();
    store.beginSelection({ x: 10, y: 20, type: 'polygonal' });
    store.updateCreationRect(
      { x: 10, y: 20, type: 'polygonal' },
      { x: 60, y: 80, type: 'polygonal' }
    );

    void store.commitSelection(128, 128, 0);

    const state = useSelectionStore.getState();
    expect(state.hasSelection).toBe(true);
    expect(state.selectionPath).toHaveLength(1);
    expect(state.selectionPath[0]).toHaveLength(5);
    expect(state.bounds).toEqual({ x: 10, y: 20, width: 50, height: 60 });
  });

  it('异步 mask 完成后保留矩形选区 polygonal 语义', async () => {
    const store = useSelectionStore.getState();
    store.beginSelection({ x: 10, y: 20, type: 'polygonal' });
    store.updateCreationRect(
      { x: 10, y: 20, type: 'polygonal' },
      { x: 60, y: 80, type: 'polygonal' }
    );

    void store.commitSelection(128, 128, 0);

    for (let i = 0; i < 20; i += 1) {
      if (!useSelectionStore.getState().selectionMaskPending) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }

    const state = useSelectionStore.getState();
    expect(state.selectionMaskPending).toBe(false);
    expect(state.selectionMask).not.toBeNull();
    expect(state.selectionPath).toHaveLength(1);
    expect(state.selectionPath[0]).toHaveLength(5);
    expect(state.selectionPath[0]?.every((point) => point.type === 'polygonal')).toBe(true);
    expect(state.bounds).toEqual({ x: 10, y: 20, width: 50, height: 60 });
  });

  it('椭圆选区模式会生成椭圆路径并提交选区', () => {
    const store = useSelectionStore.getState();
    store.setSelectionShape('circle');
    store.beginSelection({ x: 10, y: 20, type: 'polygonal' });
    store.updateCreationRect(
      { x: 10, y: 20, type: 'polygonal' },
      { x: 70, y: 90, type: 'polygonal' }
    );

    const creatingState = useSelectionStore.getState();
    expect(creatingState.creationPoints.length).toBeGreaterThan(20);

    void store.commitSelection(128, 128, 0);

    const state = useSelectionStore.getState();
    expect(state.hasSelection).toBe(true);
    expect(state.selectionPath).toHaveLength(1);
    expect(state.selectionPath[0]).toBeDefined();
    expect(state.selectionPath[0]!.length).toBeGreaterThan(20);
    expect(state.bounds).toEqual({ x: 10, y: 20, width: 60, height: 70 });
  });

  it('大尺寸椭圆会使用更高采样点数，避免多边形边缘', () => {
    const store = useSelectionStore.getState();
    store.setSelectionShape('circle');
    store.beginSelection({ x: 10, y: 10, type: 'polygonal' });
    store.updateCreationRect(
      { x: 10, y: 10, type: 'polygonal' },
      { x: 1210, y: 810, type: 'polygonal' }
    );

    const creatingState = useSelectionStore.getState();
    // 48 segments => 49 points. Large ellipse should be significantly higher.
    expect(creatingState.creationPoints.length).toBeGreaterThan(120);
  });

  it('大画布新建选区时优先返回路径并进入异步 mask 构建', () => {
    const store = useSelectionStore.getState();
    store.beginSelection({ x: 120, y: 130, type: 'polygonal' });
    store.updateCreationRect(
      { x: 120, y: 130, type: 'polygonal' },
      { x: 180, y: 210, type: 'polygonal' }
    );

    const getContext = vi.mocked(HTMLCanvasElement.prototype.getContext);
    getContext.mockClear();
    void store.commitSelection(5000, 5000, 0);

    const state = useSelectionStore.getState();
    expect(state.hasSelection).toBe(true);
    expect(state.selectionPath).toHaveLength(1);
    expect(state.selectionMaskPending).toBe(true);
    expect(state.bounds).toEqual({ x: 120, y: 130, width: 60, height: 80 });
    expect(getContext).not.toHaveBeenCalled();
  });

  it('mask 未就绪时按 selectionPath 命中测试', () => {
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: null,
      selectionPath: [
        [
          { x: 10, y: 10, type: 'polygonal' },
          { x: 40, y: 10, type: 'polygonal' },
          { x: 40, y: 40, type: 'polygonal' },
          { x: 10, y: 40, type: 'polygonal' },
          { x: 10, y: 10, type: 'polygonal' },
        ],
      ],
      bounds: { x: 10, y: 10, width: 30, height: 30 },
    } as Partial<ReturnType<typeof useSelectionStore.getState>>);

    const state = useSelectionStore.getState();
    expect(state.isPointInSelection(20, 20)).toBe(true);
    expect(state.isPointInSelection(60, 60)).toBe(false);
  });

  it('布尔选区提交时先进入 pending 再异步回填最终 mask/path', async () => {
    const width = 64;
    const height = 64;
    const baseMask = new ImageData(new Uint8ClampedArray(width * height * 4), width, height);
    for (let y = 8; y < 24; y += 1) {
      for (let x = 8; x < 24; x += 1) {
        const idx = (y * width + x) * 4;
        baseMask.data[idx] = 255;
        baseMask.data[idx + 1] = 255;
        baseMask.data[idx + 2] = 255;
        baseMask.data[idx + 3] = 255;
      }
    }

    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: baseMask,
      selectionPath: [
        [
          { x: 8, y: 8, type: 'polygonal' },
          { x: 24, y: 8, type: 'polygonal' },
          { x: 24, y: 24, type: 'polygonal' },
          { x: 8, y: 24, type: 'polygonal' },
          { x: 8, y: 8, type: 'polygonal' },
        ],
      ],
      bounds: { x: 8, y: 8, width: 16, height: 16 },
    } as Partial<ReturnType<typeof useSelectionStore.getState>>);

    const store = useSelectionStore.getState();
    store.setSelectionMode('add');
    store.beginSelection({ x: 20, y: 20, type: 'polygonal' });
    store.updateCreationRect(
      { x: 20, y: 20, type: 'polygonal' },
      { x: 40, y: 40, type: 'polygonal' }
    );
    void store.commitSelection(width, height, 0);

    const pendingState = useSelectionStore.getState();
    expect(pendingState.selectionMaskPending).toBe(true);
    expect(pendingState.isCreating).toBe(false);
    expect(pendingState.creationPoints).toHaveLength(0);

    for (let i = 0; i < 20; i += 1) {
      if (!useSelectionStore.getState().selectionMaskPending) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }

    const doneState = useSelectionStore.getState();
    expect(doneState.selectionMaskPending).toBe(false);
    expect(doneState.hasSelection).toBe(true);
    expect(doneState.selectionMask).not.toBeNull();
    expect(doneState.selectionPath.length).toBeGreaterThan(0);
  });

  it('lasso 贴边时会补入文档边界交点而不是逐点硬截断', () => {
    const store = useSelectionStore.getState();
    store.beginSelection({ x: 12, y: 32, type: 'freehand' });
    store.addCreationPoint({ x: 12, y: 32, type: 'freehand' });
    store.addCreationPoint({ x: -24, y: 60, type: 'freehand' });
    store.addCreationPoint({ x: -18, y: 128, type: 'freehand' });
    store.addCreationPoint({ x: 36, y: 180, type: 'freehand' });
    store.addCreationPoint({ x: 92, y: 140, type: 'freehand' });

    void store.commitSelection(128, 192, 0);

    const state = useSelectionStore.getState();
    expect(state.hasSelection).toBe(true);
    expect(state.selectionPath).toHaveLength(1);
    const contour = state.selectionPath[0] ?? [];
    expect(contour.some((point) => point.x === 0)).toBe(true);
    expect(contour.every((point) => point.x >= 0 && point.x <= 128)).toBe(true);
    expect(state.bounds?.x).toBe(0);
  });

  it('椭圆选区提交时允许越界创建，但最终 path 会裁到文档范围', () => {
    const store = useSelectionStore.getState();
    store.setSelectionShape('circle');
    store.beginSelection({ x: 96, y: 48, type: 'polygonal' });
    store.updateCreationRect(
      { x: 96, y: 48, type: 'polygonal' },
      { x: 180, y: 210, type: 'polygonal' }
    );

    const creatingState = useSelectionStore.getState();
    expect(creatingState.creationPoints.some((point) => point.x > 128 || point.y > 192)).toBe(true);

    void store.commitSelection(128, 192, 0);

    const state = useSelectionStore.getState();
    expect(state.hasSelection).toBe(true);
    const contour = state.selectionPath[0] ?? [];
    expect(contour.every((point) => point.x >= 0 && point.x <= 128)).toBe(true);
    expect(contour.every((point) => point.y >= 0 && point.y <= 192)).toBe(true);
    expect((state.bounds?.x ?? 0) + (state.bounds?.width ?? 0)).toBeLessThanOrEqual(128);
    expect((state.bounds?.y ?? 0) + (state.bounds?.height ?? 0)).toBeLessThanOrEqual(192);
  });

  it('commitMoveByOffset 会原子更新 path、bounds 和 mask', () => {
    const originalMask = new ImageData(128, 128);
    const originalPath = [
      [
        { x: 24, y: 24, type: 'polygonal' as const },
        { x: 72, y: 24, type: 'polygonal' as const },
        { x: 72, y: 72, type: 'polygonal' as const },
        { x: 24, y: 72, type: 'polygonal' as const },
        { x: 24, y: 24, type: 'polygonal' as const },
      ],
    ];
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: originalMask,
      selectionPath: originalPath,
      bounds: { x: 24, y: 24, width: 48, height: 48 },
    } as Partial<ReturnType<typeof useSelectionStore.getState>>);

    useSelectionStore.getState().commitMoveByOffset(12, 16, 128, 128);

    const state = useSelectionStore.getState();
    expect(state.selectionPath).not.toBe(originalPath);
    expect(state.selectionPath[0]?.[0]).toEqual({ x: 36, y: 40, type: 'polygonal' });
    expect(state.selectionPath[0]?.every((point) => point.type === 'polygonal')).toBe(true);
    expect(state.bounds).toEqual({ x: 36, y: 40, width: 48, height: 48 });
    expect(state.selectionMask).not.toBe(originalMask);
    expect(state.selectionMask).toBeInstanceOf(ImageData);
  });

  it('commitMoveByOffset 从 beginMove 捕获的原始 path 提交且不裁切越界几何', () => {
    const originalPath = [
      [
        { x: 24, y: 24, type: 'polygonal' as const },
        { x: 72, y: 24, type: 'polygonal' as const },
        { x: 72, y: 72, type: 'polygonal' as const },
        { x: 24, y: 72, type: 'polygonal' as const },
        { x: 24, y: 24, type: 'polygonal' as const },
      ],
    ];
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: new ImageData(128, 128),
      selectionPath: originalPath,
      bounds: { x: 24, y: 24, width: 48, height: 48 },
    } as Partial<ReturnType<typeof useSelectionStore.getState>>);

    const store = useSelectionStore.getState();
    store.beginMove({ x: 40, y: 40, type: 'freehand' });
    const pathDuringMove = useSelectionStore.getState().selectionPath;
    store.commitMoveByOffset(-60, -8, 128, 128);

    const state = useSelectionStore.getState();
    expect(pathDuringMove).toBe(originalPath);
    expect(state.isMoving).toBe(false);
    expect(state.selectionPath[0]?.some((point) => point.x < 0)).toBe(true);
    expect(state.bounds).toEqual({ x: -36, y: 16, width: 48, height: 48 });
    expect(state.selectionMask).toBeInstanceOf(ImageData);
  });
  it('commitMoveByOffset keeps off-canvas geometry restorable after moving back in bounds', () => {
    const originalPath = [
      [
        { x: 24, y: 24, type: 'polygonal' as const },
        { x: 72, y: 24, type: 'polygonal' as const },
        { x: 72, y: 72, type: 'polygonal' as const },
        { x: 24, y: 72, type: 'polygonal' as const },
        { x: 24, y: 24, type: 'polygonal' as const },
      ],
    ];
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: new ImageData(128, 128),
      selectionPath: originalPath,
      bounds: { x: 24, y: 24, width: 48, height: 48 },
    } as Partial<ReturnType<typeof useSelectionStore.getState>>);

    const store = useSelectionStore.getState();
    store.commitMoveByOffset(-80, 0, 128, 128);
    expect(useSelectionStore.getState().bounds).toEqual({ x: -56, y: 24, width: 48, height: 48 });

    store.commitMoveByOffset(80, 0, 128, 128);

    const restored = useSelectionStore.getState();
    expect(restored.selectionPath).toStrictEqual(originalPath);
    expect(restored.bounds).toEqual({ x: 24, y: 24, width: 48, height: 48 });
    expect(restored.selectionPath[0]).toHaveLength(originalPath[0]!.length);
  });
  it('移动选区预览和提交会保留 polygonal point type', () => {
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: new ImageData(128, 128),
      selectionPath: [
        [
          { x: 24, y: 24, type: 'polygonal' },
          { x: 72, y: 24, type: 'polygonal' },
          { x: 72, y: 72, type: 'polygonal' },
          { x: 24, y: 72, type: 'polygonal' },
          { x: 24, y: 24, type: 'polygonal' },
        ],
      ],
      bounds: { x: 24, y: 24, width: 48, height: 48 },
    } as Partial<ReturnType<typeof useSelectionStore.getState>>);

    const store = useSelectionStore.getState();
    store.beginMove({ x: 40, y: 40, type: 'freehand' });
    store.updateMove({ x: 52, y: 56, type: 'freehand' }, 128, 128);

    const movingState = useSelectionStore.getState();
    expect(movingState.selectionPath[0]?.every((point) => point.type === 'polygonal')).toBe(true);

    store.commitMove(128, 128);

    const state = useSelectionStore.getState();
    expect(state.hasSelection).toBe(true);
    expect(state.selectionPath[0]).toHaveLength(5);
    expect(state.selectionPath[0]?.every((point) => point.type === 'polygonal')).toBe(true);
    expect(state.bounds).toEqual({ x: 36, y: 40, width: 48, height: 48 });
  });

  it('移动选区时允许越过文档边界，并在 commitMove 后只裁剪可绘制 mask', () => {
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: new ImageData(128, 128),
      selectionPath: [
        [
          { x: 24, y: 24, type: 'polygonal' },
          { x: 72, y: 24, type: 'polygonal' },
          { x: 72, y: 72, type: 'polygonal' },
          { x: 24, y: 72, type: 'polygonal' },
          { x: 24, y: 24, type: 'polygonal' },
        ],
      ],
      bounds: { x: 24, y: 24, width: 48, height: 48 },
    } as Partial<ReturnType<typeof useSelectionStore.getState>>);

    const store = useSelectionStore.getState();
    store.beginMove({ x: 40, y: 40, type: 'freehand' });
    store.updateMove({ x: -20, y: 16, type: 'freehand' }, 128, 128);

    const movingState = useSelectionStore.getState();
    expect(movingState.selectionPath[0]?.some((point) => point.x < 0)).toBe(true);

    store.commitMove(128, 128);

    const state = useSelectionStore.getState();
    expect(state.hasSelection).toBe(true);
    expect(state.selectionPath[0]?.every((point) => point.x >= 0 && point.x <= 128)).toBe(true);
    expect(state.selectionPath[0]?.every((point) => point.y >= 0 && point.y <= 128)).toBe(true);
    expect(state.bounds?.x).toBe(0);
  });
  it('resets marching ants visibility for new selections and select all', () => {
    useSelectionStore.setState({ showMarchingAnts: false });

    let store = useSelectionStore.getState();
    store.beginSelection({ x: 10, y: 20, type: 'polygonal' });
    store.updateCreationRect(
      { x: 10, y: 20, type: 'polygonal' },
      { x: 60, y: 80, type: 'polygonal' }
    );

    void store.commitSelection(128, 128, 0);

    expect(useSelectionStore.getState().showMarchingAnts).toBe(true);

    useSelectionStore.setState({ showMarchingAnts: false });
    store = useSelectionStore.getState();
    store.selectAll(128, 128);

    expect(useSelectionStore.getState().showMarchingAnts).toBe(true);
  });
});
