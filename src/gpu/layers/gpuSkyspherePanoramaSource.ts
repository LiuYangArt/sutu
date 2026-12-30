import { deferGpuResourceDestroy } from '../utils/deferGpuResourceDestroy';
import type { TileRect } from './GpuLayerStore';
import type { GpuBindGroupCache } from './gpuBindGroupCache';
import type { GpuUniformBatchBuffer } from './gpuUniformBatchBuffer';
import {
  createViewportDisplayRenderPipeline,
  drawViewportDisplayTiles,
  type ViewportDisplayPipelineResources,
  type ViewportTransformParams,
} from './gpuViewportDisplay';

export const MAX_SKYSPHERE_PANORAMA_DIMENSION = 4096;

export function computeSkyspherePanoramaSize(
  docWidth: number,
  docHeight: number,
  maxTextureDimension2D?: number | null
): { width: number; height: number } {
  const safeW = Math.max(1, Math.floor(docWidth));
  const safeH = Math.max(1, Math.floor(docHeight));
  const deviceMax =
    typeof maxTextureDimension2D === 'number' &&
    Number.isFinite(maxTextureDimension2D) &&
    maxTextureDimension2D >= 1
      ? Math.floor(maxTextureDimension2D)
      : MAX_SKYSPHERE_PANORAMA_DIMENSION;
  const maxDim = Math.max(1, Math.min(MAX_SKYSPHERE_PANORAMA_DIMENSION, deviceMax));
  const largest = Math.max(safeW, safeH);
  if (largest <= maxDim) {
    return { width: safeW, height: safeH };
  }
  const scale = maxDim / largest;
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
  };
}

/**
 * Dedicated offscreen equirectangular panorama texture for 3D skysphere mode.
 * Decouples SkyspherePreviewSurface from the 2D viewport-sized Swapchain canvas.
 */
export class GpuSkyspherePanoramaSource {
  private readonly device: GPUDevice;
  private enabled = false;
  private texture: GPUTexture | null = null;
  private view: GPUTextureView | null = null;
  private textureWidth = 0;
  private textureHeight = 0;
  private hasValidFrame = false;
  private pipeline: GPURenderPipeline | null = null;

  constructor(device: GPUDevice) {
    this.device = device;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): boolean {
    const next = Boolean(enabled);
    if (this.enabled === next) return false;
    this.enabled = next;
    if (!next) {
      this.releaseTexture();
    } else {
      this.hasValidFrame = false;
    }
    return true;
  }

  invalidate(): void {
    this.hasValidFrame = false;
  }

  getTexture(): GPUTexture | null {
    return this.enabled ? this.texture : null;
  }

  getSize(): { width: number; height: number } | null {
    if (!this.enabled || !this.texture) return null;
    return { width: this.textureWidth, height: this.textureHeight };
  }

  ensureTexture(
    docWidth: number,
    docHeight: number
  ): {
    texture: GPUTexture;
    view: GPUTextureView;
    width: number;
    height: number;
  } {
    const target = computeSkyspherePanoramaSize(
      docWidth,
      docHeight,
      this.device.limits?.maxTextureDimension2D
    );
    if (
      this.texture &&
      this.view &&
      this.textureWidth === target.width &&
      this.textureHeight === target.height
    ) {
      return {
        texture: this.texture,
        view: this.view,
        width: this.textureWidth,
        height: this.textureHeight,
      };
    }

    if (this.texture) {
      deferGpuResourceDestroy(this.device, this.texture);
    }

    this.textureWidth = target.width;
    this.textureHeight = target.height;
    this.texture = this.device.createTexture({
      label: 'Skysphere Offscreen Panorama Source',
      size: [target.width, target.height],
      format: 'rgba8unorm',
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_SRC,
    });
    this.view = this.texture.createView();
    this.hasValidFrame = false;

    return {
      texture: this.texture,
      view: this.view,
      width: this.textureWidth,
      height: this.textureHeight,
    };
  }

  clear(encoder: GPUCommandEncoder, docWidth: number, docHeight: number): void {
    if (!this.enabled) return;
    const target = this.ensureTexture(docWidth, docHeight);
    const pass = encoder.beginRenderPass({
      label: 'Skysphere Panorama Clear Pass',
      colorAttachments: [
        {
          view: target.view,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    pass.end();
    this.hasValidFrame = true;
  }

  renderTiles(args: {
    encoder: GPUCommandEncoder;
    resources: ViewportDisplayPipelineResources;
    uniforms: GpuUniformBatchBuffer;
    bindGroupCache: GpuBindGroupCache;
    entries: ReadonlyArray<{ tileView: GPUTextureView; tileRect: TileRect }>;
    docWidth: number;
    docHeight: number;
    tileSize: number;
    recompositedTileCount: number;
  }): boolean {
    if (!this.enabled) return false;
    const {
      encoder,
      resources,
      uniforms,
      bindGroupCache,
      entries,
      docWidth,
      docHeight,
      tileSize,
      recompositedTileCount,
    } = args;

    const target = this.ensureTexture(docWidth, docHeight);
    if (this.hasValidFrame && recompositedTileCount === 0) {
      return false;
    }

    if (!this.pipeline) {
      this.pipeline = createViewportDisplayRenderPipeline({
        device: this.device,
        bindGroupLayout: resources.bindGroupLayout,
        shaderModule: resources.shaderModule,
        targetFormat: 'rgba8unorm',
        label: 'Skysphere Offscreen Panorama Display Pipeline',
      });
    }

    const panoramaTransform: ViewportTransformParams = {
      offsetX: 0,
      offsetY: 0,
      displayScale: target.width / Math.max(1, docWidth),
      dpr: 1,
      viewportWidth: target.width,
      viewportHeight: target.height,
    };

    const pass = encoder.beginRenderPass({
      label: 'Skysphere Offscreen Panorama Pass',
      colorAttachments: [
        {
          view: target.view,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });

    drawViewportDisplayTiles({
      device: this.device,
      pass,
      resources,
      pipelineOverride: this.pipeline,
      uniforms,
      bindGroupCache,
      entries,
      docWidth,
      docHeight,
      tileSize,
      presentationWidth: target.width,
      presentationHeight: target.height,
      transform: panoramaTransform,
      tilingPreviewEnabled: false,
    });
    pass.end();
    this.hasValidFrame = true;
    return true;
  }

  private releaseTexture(): void {
    if (this.texture) {
      deferGpuResourceDestroy(this.device, this.texture);
      this.texture = null;
      this.view = null;
      this.textureWidth = 0;
      this.textureHeight = 0;
    }
    this.hasValidFrame = false;
  }
}
