import type { Rect } from '@/utils/strokeBuffer';
import type { PingPongBuffer } from '@/gpu/resources/PingPongBuffer';
import type { ComputeDualBlendPipeline } from '@/gpu/pipeline/ComputeDualBlendPipeline';
import type { ComputeDualMaskPipeline } from '@/gpu/pipeline/ComputeDualMaskPipeline';
import type { ComputeDualTextureMaskPipeline } from '@/gpu/pipeline/ComputeDualTextureMaskPipeline';
import type { ComputeWetEdgePipeline } from '@/gpu/pipeline/ComputeWetEdgePipeline';
import { getNoisePattern } from '@/utils/noiseTexture';
import { decideDualStartupPrewarmPolicy } from '@/gpu/utils/startupPrewarmPolicy';
import {
  encodeScissorClearTexelRect,
  resolveClampedScissorRect,
} from '@/gpu/resources/scissorClearQuad';

export function createStrokeAccumulatorDualBlendTexture(args: {
  device: GPUDevice;
  format: GPUTextureFormat;
  textureWidth: number;
  textureHeight: number;
}): GPUTexture {
  return args.device.createTexture({
    label: 'Dual Blend Texture',
    size: [args.textureWidth, args.textureHeight],
    format: args.format,
    usage:
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.STORAGE_BINDING |
      GPUTextureUsage.RENDER_ATTACHMENT |
      GPUTextureUsage.COPY_SRC,
  });
}

export function clearStrokeAccumulatorTexture(args: {
  device: GPUDevice;
  texture: GPUTexture;
}): void {
  const encoder = args.device.createCommandEncoder({
    label: 'Clear Stroke Accumulator Texture',
  });
  const pass = encoder.beginRenderPass({
    colorAttachments: [
      {
        view: args.texture.createView(),
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
        loadOp: 'clear',
        storeOp: 'store',
      },
    ],
  });
  pass.end();
  args.device.queue.submit([encoder.finish()]);
}

export function clearStrokeAccumulatorTextureRect(args: {
  device: GPUDevice;
  encoder: GPUCommandEncoder;
  texture: GPUTexture;
  format: GPUTextureFormat;
  rect: Rect;
  renderScale: number;
  textureWidth: number;
  textureHeight: number;
  padTexels?: number;
}): boolean {
  const scissorRect = resolveClampedScissorRect({
    rect: args.rect,
    renderScale: args.renderScale,
    textureWidth: args.textureWidth,
    textureHeight: args.textureHeight,
    padTexels: args.padTexels ?? 0,
  });
  if (!scissorRect) return false;
  encodeScissorClearTexelRect({
    device: args.device,
    encoder: args.encoder,
    texture: args.texture,
    format: args.format,
    rect: scissorRect,
  });
  return true;
}

export function createStrokeAccumulatorNoiseTexture(device: GPUDevice): GPUTexture {
  const noise = getNoisePattern();
  const texture = device.createTexture({
    label: 'Noise Pattern Texture',
    size: { width: noise.width, height: noise.height },
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });

  device.queue.writeTexture(
    { texture },
    noise.data as unknown as BufferSource,
    { bytesPerRow: noise.width * 4 },
    { width: noise.width, height: noise.height }
  );
  return texture;
}

export function prewarmStrokeAccumulatorPipelines(args: {
  device: GPUDevice;
  format: GPUTextureFormat;
  computeDualMaskPipeline: ComputeDualMaskPipeline;
  computeDualTextureMaskPipeline: ComputeDualTextureMaskPipeline;
  computeDualBlendPipeline: ComputeDualBlendPipeline;
  wetEdgePipeline: ComputeWetEdgePipeline;
}): void {
  try {
    const dummyInput = args.device.createTexture({
      label: 'Prewarm Input',
      size: [1, 1],
      format: args.format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const dummyOutput = args.device.createTexture({
      label: 'Prewarm Output',
      size: [1, 1],
      format: args.format,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.COPY_DST,
    });
    const dummyDual = args.device.createTexture({
      label: 'Prewarm Dual',
      size: [1, 1],
      format: args.format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const dummyBrushTexture = args.device.createTexture({
      label: 'Prewarm Brush',
      size: [1, 1],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });

    args.device.queue.writeTexture(
      { texture: dummyBrushTexture },
      new Uint8Array([255, 255, 255, 255]),
      { bytesPerRow: 4 },
      { width: 1, height: 1 }
    );

    const encoder = args.device.createCommandEncoder({
      label: 'GPU Prewarm Encoder',
    });

    args.computeDualMaskPipeline.dispatch(encoder, dummyInput, dummyOutput, [
      {
        x: 0.5,
        y: 0.5,
        size: 1,
        hardness: 1,
        r: 1,
        g: 1,
        b: 1,
        dabOpacity: 1,
        flow: 1,
        roundness: 1,
        angleCos: 1,
        angleSin: 0,
      },
    ]);

    args.computeDualTextureMaskPipeline.dispatch(
      encoder,
      dummyInput,
      dummyOutput,
      dummyBrushTexture,
      [
        {
          x: 0.5,
          y: 0.5,
          size: 1,
          roundness: 1,
          angle: 0,
          r: 1,
          g: 1,
          b: 1,
          dabOpacity: 1,
          flow: 1,
          texWidth: 1,
          texHeight: 1,
        },
      ]
    );

    args.computeDualBlendPipeline.dispatch(
      encoder,
      dummyInput,
      dummyDual,
      dummyOutput,
      { left: 0, top: 0, right: 1, bottom: 1 },
      0,
      1.0
    );
    args.wetEdgePipeline.dispatch(
      encoder,
      dummyInput,
      dummyOutput,
      { left: 0, top: 0, right: 1, bottom: 1 },
      0,
      0,
      1.0
    );

    args.device.queue.submit([encoder.finish()]);
    dummyInput.destroy();
    dummyOutput.destroy();
    dummyDual.destroy();
    dummyBrushTexture.destroy();
  } catch (error) {
    console.warn('[GPUStrokeAccumulator] Prewarm failed:', error);
  }
}

export function prewarmStrokeAccumulatorDualMaskCompute(args: {
  device: GPUDevice;
  dualMaskBuffer: PingPongBuffer;
  computeDualMaskPipeline: ComputeDualMaskPipeline;
}): void {
  try {
    const texW = args.dualMaskBuffer.textureWidth;
    const texH = args.dualMaskBuffer.textureHeight;
    if (texW <= 0 || texH <= 0) {
      return;
    }

    const encoder = args.device.createCommandEncoder({
      label: 'Prewarm Dual Mask Encoder',
    });
    args.computeDualMaskPipeline.dispatch(
      encoder,
      args.dualMaskBuffer.source,
      args.dualMaskBuffer.dest,
      [
        {
          x: 1,
          y: 1,
          size: 1,
          hardness: 1,
          r: 1,
          g: 1,
          b: 1,
          dabOpacity: 1,
          flow: 1,
          roundness: 1,
          angleCos: 1,
          angleSin: 0,
        },
      ]
    );
    args.dualMaskBuffer.copyDestToSourceTexelRect(encoder, {
      x: 0,
      y: 0,
      width: Math.min(8, texW),
      height: Math.min(8, texH),
    });
    args.device.queue.submit([encoder.finish()]);
  } catch (error) {
    console.warn('[GPUStrokeAccumulator] Dual mask prewarm failed:', error);
  }
}

export function initializeStrokeAccumulatorPresentableTextures(args: {
  device: GPUDevice;
  width: number;
  height: number;
  currentRenderScale: number;
  pingPongBuffer: PingPongBuffer;
  dualMaskBuffer: PingPongBuffer;
  dualBlendTexture: GPUTexture;
  computeDualBlendPipeline: ComputeDualBlendPipeline;
  prewarmDualMaskCompute: () => void;
  prewarmDualReadback: () => void;
  pushDiagnosticEvent: (kind: string, payload: Record<string, unknown>) => void;
}): void {
  try {
    args.pingPongBuffer.clear(args.device);

    const fullRect: Rect = {
      left: 0,
      top: 0,
      right: args.width,
      bottom: args.height,
    };
    const encoder = args.device.createCommandEncoder({
      label: 'GPU Startup Init Encoder',
    });

    const dualPrewarm = decideDualStartupPrewarmPolicy({
      width: args.width,
      height: args.height,
      maxBufferSize: args.device.limits.maxBufferSize,
    });
    if (!dualPrewarm.skip) {
      args.dualMaskBuffer.clear(args.device);
      args.computeDualBlendPipeline.dispatch(
        encoder,
        args.pingPongBuffer.source,
        args.dualMaskBuffer.source,
        args.dualBlendTexture,
        fullRect,
        0,
        args.currentRenderScale
      );
    }

    args.device.queue.submit([encoder.finish()]);
    if (!dualPrewarm.skip) {
      args.prewarmDualMaskCompute();
      args.prewarmDualReadback();
      return;
    }

    args.pushDiagnosticEvent('startup-dual-prewarm-skipped', {
      width: args.width,
      height: args.height,
      maxBufferSize: args.device.limits.maxBufferSize,
      reasons: dualPrewarm.reasons,
    });
  } catch (error) {
    console.warn('[GPUStrokeAccumulator] Startup init failed:', error);
  }
}
