import { describe, expect, it, vi } from 'vitest';
import { computeAutoDownsampleDecision, resolveAutoRenderScale } from './GPUStrokeAccumulator';
import { PingPongBuffer } from './resources/PingPongBuffer';
import { syncStrokeAccumulatorRenderScale } from './strokeAccumulator/runtimeLifecycle';
import { useSettingsStore } from '@/stores/settings';
import { useToolStore } from '@/stores/tool';

vi.stubGlobal('GPUTextureUsage', {
  RENDER_ATTACHMENT: 1,
  TEXTURE_BINDING: 2,
  STORAGE_BINDING: 4,
  COPY_SRC: 8,
  COPY_DST: 16,
});

function createMockDevice() {
  const createTexture = vi.fn((desc: { label?: string; size: [number, number] }) => ({
    label: desc.label ?? 'tex',
    width: desc.size[0],
    height: desc.size[1],
    createView: vi.fn(() => ({}) as GPUTextureView),
    destroy: vi.fn(),
  }));
  const device = {
    createTexture,
    queue: {
      submit: vi.fn(),
      onSubmittedWorkDone: vi.fn(async () => undefined),
    },
  } as unknown as GPUDevice;
  return { device, createTexture };
}

describe('computeAutoDownsampleDecision', () => {
  it('returns true for texture main tip when auto mode and size > 300', () => {
    expect(
      computeAutoDownsampleDecision({
        mode: 'auto',
        brushSize: 350,
        brushHardness: 100,
        hasTextureMainTip: true,
      })
    ).toBe(true);
  });

  it('returns false for procedural tip when hardness >= 70', () => {
    expect(
      computeAutoDownsampleDecision({
        mode: 'auto',
        brushSize: 350,
        brushHardness: 80,
        hasTextureMainTip: false,
      })
    ).toBe(false);
  });

  it('returns true for procedural tip when hardness < 70 and size > 300', () => {
    expect(
      computeAutoDownsampleDecision({
        mode: 'auto',
        brushSize: 350,
        brushHardness: 50,
        hasTextureMainTip: false,
      })
    ).toBe(true);
  });

  it('returns false when size <= 300 regardless of tip type', () => {
    expect(
      computeAutoDownsampleDecision({
        mode: 'auto',
        brushSize: 200,
        brushHardness: 20,
        hasTextureMainTip: true,
      })
    ).toBe(false);
  });

  it('returns false when mode is off', () => {
    expect(
      computeAutoDownsampleDecision({
        mode: 'off',
        brushSize: 600,
        brushHardness: 20,
        hasTextureMainTip: true,
      })
    ).toBe(false);
  });
});

describe('resolveAutoRenderScale', () => {
  it('returns 0.25 for soft or textured brushes larger than 2000px in auto mode', () => {
    expect(
      resolveAutoRenderScale({
        mode: 'auto',
        brushSize: 2001,
        brushHardness: 20,
        hasTextureMainTip: false,
      })
    ).toBe(0.25);
    expect(
      resolveAutoRenderScale({
        mode: 'auto',
        brushSize: 5000,
        brushHardness: 100,
        hasTextureMainTip: true,
      })
    ).toBe(0.25);
  });

  it('keeps 0.5 for 300 < size <= 2000 and 1.0 for <= 300, hard procedural tips, or off mode', () => {
    expect(
      resolveAutoRenderScale({
        mode: 'auto',
        brushSize: 2000,
        brushHardness: 20,
        hasTextureMainTip: false,
      })
    ).toBe(0.5);
    expect(
      resolveAutoRenderScale({
        mode: 'auto',
        brushSize: 300,
        brushHardness: 0,
        hasTextureMainTip: true,
      })
    ).toBe(1);
    expect(
      resolveAutoRenderScale({
        mode: 'auto',
        brushSize: 5000,
        brushHardness: 80,
        hasTextureMainTip: false,
      })
    ).toBe(1);
    expect(
      resolveAutoRenderScale({
        mode: 'off',
        brushSize: 5000,
        brushHardness: 0,
        hasTextureMainTip: true,
      })
    ).toBe(1);
  });
});

describe('Phase 5.3 zero-recreation dynamic renderScale switching', () => {
  it('PingPongBuffer reuses full-capacity textures with zero createTexture/destroy on 1.0 <-> 0.5 <-> 0.75 switches', () => {
    const { device, createTexture } = createMockDevice();
    const buffer = new PingPongBuffer(device, 6000, 6000, 1.0);
    const initialSource = buffer.source;
    const initialDest = buffer.dest;
    const displayTex = buffer.ensureDisplayTexture();

    expect(createTexture).toHaveBeenCalledTimes(3); // A, B, Display
    expect(buffer.capacityWidth).toBe(6000);
    expect(buffer.capacityHeight).toBe(6000);

    // Switch 1.0 -> 0.5 -> 0.75 -> 1.0: ZERO new createTexture calls, ZERO destroys!
    expect(buffer.setRenderScale(0.5)).toBe(false);
    expect(buffer.textureWidth).toBe(3000);
    expect(buffer.textureHeight).toBe(3000);
    expect(buffer.source).toBe(initialSource);
    expect(buffer.dest).toBe(initialDest);

    expect(buffer.setRenderScale(0.75)).toBe(false);
    expect(buffer.textureWidth).toBe(4500);
    expect(buffer.textureHeight).toBe(4500);

    expect(buffer.setRenderScale(1.0)).toBe(false);
    expect(buffer.textureWidth).toBe(6000);
    expect(buffer.textureHeight).toBe(6000);
    expect(buffer.display).toBe(displayTex);

    expect(createTexture).toHaveBeenCalledTimes(3);
    expect(initialSource.destroy).not.toHaveBeenCalled();
    expect(initialDest.destroy).not.toHaveBeenCalled();
    expect(displayTex.destroy).not.toHaveBeenCalled();

    // True document growth DOES reallocate textures to new capacity
    expect(buffer.resize(8000, 8000, 0.5)).toBe(true);
    expect(buffer.capacityWidth).toBe(8000);
    expect(buffer.capacityHeight).toBe(8000);
    expect(buffer.textureWidth).toBe(4000);
    expect(buffer.textureHeight).toBe(4000);
    expect(createTexture).toHaveBeenCalledTimes(5); // +2 for resized A/B
  });

  it('syncStrokeAccumulatorRenderScale updates pipeline sizes without recreating dualBlendTexture or readback buffers', () => {
    const prevSettings = useSettingsStore.getState().brush;
    const prevTool = useToolStore.getState();

    try {
      const { device, createTexture } = createMockDevice();
      const pingPongBuffer = new PingPongBuffer(device, 6000, 6000, 1.0);
      const dualMaskBuffer = new PingPongBuffer(device, 6000, 6000, 1.0);
      const callsBefore = createTexture.mock.calls.length;

      const host = {
        width: 6000,
        height: 6000,
        cachedRenderScaleMode: 'auto' as const,
        currentRenderScale: 1.0,
        dualResourcesMatchCanvas: true,
        primaryClearInitialized: true,
        dualClearInitialized: true,
        lastPrimaryClearRect: { left: 0, top: 0, right: 100, bottom: 100 },
        lastDualClearRect: { left: 0, top: 0, right: 100, bottom: 100 },
        lastDualBlendClearRect: { left: 0, top: 0, right: 100, bottom: 100 },
        pingPongBuffer,
        dualMaskBuffer,
        computeBrushPipeline: { updateCanvasSize: vi.fn() },
        computeTextureBrushPipeline: { updateCanvasSize: vi.fn() },
        wetEdgePipeline: { updateCanvasSize: vi.fn() },
        computeDualMaskPipeline: { updateCanvasSize: vi.fn() },
        computeDualTextureMaskPipeline: { updateCanvasSize: vi.fn() },
        computeDualBlendPipeline: { updateCanvasSize: vi.fn() },
        recreateDualBlendTexture: vi.fn(),
        recreateReadbackBuffers: vi.fn(),
      };

      useSettingsStore.setState({
        brush: { ...prevSettings, gpuRenderScaleMode: 'auto' },
      });
      useToolStore.setState({
        brushSize: 800,
        brushHardness: 20,
        brushTexture: null,
      });

      syncStrokeAccumulatorRenderScale(host);

      expect(host.currentRenderScale).toBe(0.5);
      expect(createTexture.mock.calls.length).toBe(callsBefore);
      expect(host.recreateDualBlendTexture).not.toHaveBeenCalled();
      expect(host.recreateReadbackBuffers).not.toHaveBeenCalled();
      expect(host.primaryClearInitialized).toBe(false);
      expect(host.dualClearInitialized).toBe(false);
      expect(host.computeBrushPipeline.updateCanvasSize).toHaveBeenCalledWith(3000, 3000);
      expect(host.computeTextureBrushPipeline.updateCanvasSize).toHaveBeenCalledWith(3000, 3000);

      // Switch back to small brush (1.0): still zero texture reallocations
      useToolStore.setState({
        brushSize: 120,
        brushHardness: 100,
        brushTexture: null,
      });
      syncStrokeAccumulatorRenderScale(host);

      expect(host.currentRenderScale).toBe(1.0);
      expect(createTexture.mock.calls.length).toBe(callsBefore);
      expect(host.recreateDualBlendTexture).not.toHaveBeenCalled();
      expect(host.recreateReadbackBuffers).not.toHaveBeenCalled();
      expect(host.computeBrushPipeline.updateCanvasSize).toHaveBeenCalledWith(6000, 6000);

      // Eraser tool at 5000px must read eraserSize (even if brushSize is small) and trigger 0.25x
      useToolStore.setState({
        currentTool: 'eraser',
        brushSize: 20,
        eraserSize: 5000,
        brushHardness: 10,
        brushTexture: null,
        dualBrushEnabled: false,
      });
      syncStrokeAccumulatorRenderScale(host);
      expect(host.currentRenderScale).toBe(0.25);
      expect(host.computeBrushPipeline.updateCanvasSize).toHaveBeenCalledWith(1500, 1500);

      // Off mode keeps native 1.0x even at 5000px
      useSettingsStore.setState({
        brush: { ...prevSettings, gpuRenderScaleMode: 'off' },
      });
      syncStrokeAccumulatorRenderScale(host);
      expect(host.currentRenderScale).toBe(1.0);
      expect(host.computeBrushPipeline.updateCanvasSize).toHaveBeenCalledWith(6000, 6000);
    } finally {
      useSettingsStore.setState({ brush: prevSettings });
      useToolStore.setState({
        currentTool: prevTool.currentTool,
        brushSize: prevTool.brushSize,
        eraserSize: prevTool.eraserSize,
        brushHardness: prevTool.brushHardness,
        brushTexture: prevTool.brushTexture,
        dualBrushEnabled: prevTool.dualBrushEnabled,
      });
    }
  });
});
