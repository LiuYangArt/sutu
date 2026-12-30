import type { ToolTextureDefinition } from '@/stores/toolTextures';
import type { Rect } from '@/utils/strokeBuffer';
import { SparseScratchPlane, type SparseScratchTilePool } from '@/gpu/resources/SparseScratchPool';
import type { LassoStrokePoint, LassoTessellationResult } from './lassoTessellation';
import { LassoTextureClipPipeline } from './LassoTextureClipPipeline';
import {
  LassoTextureStrokePipeline,
  type LassoTextureRenderSettings,
} from './LassoTextureStrokePipeline';
import { renderLassoTextureToAccumulator } from './renderLassoTextureToAccumulator';

interface LassoAccumulatorHost {
  scratchPool?: SparseScratchTilePool;
  primaryScratch?: SparseScratchPlane;
  pingPongBuffer?: {
    format: GPUTextureFormat;
    source: GPUTexture;
    textureWidth: number;
    textureHeight: number;
  };
  currentRenderScale?: number;
  active: boolean;
  width: number;
  height: number;
  beginStroke: () => void;
  expandDirtyRectForRect: (rect: Rect) => void;
  requestPreviewUpdate: (rect: Rect | null) => void;
}

export class LassoStrokeAccumulatorExtension {
  private pipeline: LassoTextureStrokePipeline | null = null;
  private clipPipeline: LassoTextureClipPipeline | null = null;
  private clippedSparsePlane: SparseScratchPlane | null = null;

  constructor(
    private readonly device: GPUDevice,
    private readonly host: LassoAccumulatorHost
  ) {}

  private getFormat(): GPUTextureFormat {
    return this.host.scratchPool?.format ?? this.host.pingPongBuffer?.format ?? 'rgba16float';
  }

  private getPipeline(): LassoTextureStrokePipeline {
    this.pipeline ??= new LassoTextureStrokePipeline(this.device, this.getFormat());
    return this.pipeline;
  }

  private getClipPipeline(): LassoTextureClipPipeline {
    this.clipPipeline ??= new LassoTextureClipPipeline(this.device, this.getFormat());
    return this.clipPipeline;
  }

  private getClippedSparsePlane(): SparseScratchPlane | null {
    if (!this.host.scratchPool || !this.host.primaryScratch) return null;
    if (!this.clippedSparsePlane) {
      this.clippedSparsePlane = new SparseScratchPlane(
        this.host.scratchPool,
        this.host.primaryScratch.textureWidth,
        this.host.primaryScratch.textureHeight
      );
    } else {
      this.clippedSparsePlane.setLogicalTexelDimensions(
        this.host.primaryScratch.textureWidth,
        this.host.primaryScratch.textureHeight
      );
    }
    return this.clippedSparsePlane;
  }

  render(
    points: readonly LassoStrokePoint[],
    settings: LassoTextureRenderSettings
  ): LassoTessellationResult {
    return renderLassoTextureToAccumulator(
      this.host,
      this.getPipeline(),
      points,
      settings,
      settings.constrainToLasso ? this.getClipPipeline() : null,
      settings.constrainToLasso ? this.getClippedSparsePlane() : null
    );
  }

  getPresentableTexture(): GPUTexture | null {
    return this.clipPipeline?.getPresentableTexture() ?? null;
  }

  getPresentableSparsePlane(): SparseScratchPlane | null {
    if (this.clipPipeline?.isSparseActive() && this.clippedSparsePlane) {
      return this.clippedSparsePlane;
    }
    return null;
  }

  resetSession(): void {
    this.clipPipeline?.resetSession();
    this.clippedSparsePlane?.releaseAll();
  }

  resize(): void {
    this.clipPipeline?.resize();
    this.clippedSparsePlane?.releaseAll();
  }

  async prewarm(texture: ToolTextureDefinition): Promise<void> {
    await this.getPipeline().prewarm(texture);
  }

  destroy(): void {
    this.pipeline?.destroy();
    this.clipPipeline?.destroy();
    this.clippedSparsePlane?.destroy();
    this.pipeline = null;
    this.clipPipeline = null;
    this.clippedSparsePlane = null;
  }
}

export function createLassoStrokeAccumulatorExtension(
  device: GPUDevice,
  hostInput: unknown
): LassoStrokeAccumulatorExtension {
  return new LassoStrokeAccumulatorExtension(device, hostInput as LassoAccumulatorHost);
}
