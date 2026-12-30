/**
 * ComputeBrushPipeline - WebGPU Compute Pipeline for Batched Dab Rendering
 *
 * Replaces per-dab render passes with a single compute dispatch:
 * - Up to 128 dabs per dispatch with shared memory caching
 * - 128x128 tile-based dab culling for large planar batches (> 256x256 px, > 8 dabs)
 * - Preserves full-batch shared loading for skysphere projective passes
 */

import type { DabInstanceData, BoundingBox, GPUPatternSettings } from '../types';
import type { SkysphereStrokeProjectionContext } from '@/types/skysphere';
import { calculateEffectiveRadius } from '../types';
import { erfLUT } from '@/utils/maskCache';
import { safeWriteBuffer } from '../utils/safeGpuUpload';
import {
  computeSkysphereProjectiveBoundingBox,
  normalizeSkysphereProjectionContext,
  SKYSPHERE_PROJECTION_UNIFORM_BYTES,
  writeSkysphereProjectionUniformData,
} from '../skysphereProjectiveBounds';
import {
  alignTo,
  COMPUTE_BRUSH_MAX_DABS_PER_BATCH,
  COMPUTE_BRUSH_MAX_TILES_PER_BATCH,
  COMPUTE_BRUSH_UNIFORM_BUFFER_SIZE,
  createSolidTexture1x1,
  shouldLogBrushUploadDebug,
  writeBrushComputeUniformData,
} from './computeBrushUniforms';
import { buildComputeDispatchChunks, ComputeDabTileBinningContext } from './computeDabTileBinning';

import computeShaderCode from '../shaders/computeBrush.wgsl?raw';
import computeSkysphereShaderCode from '../shaders/computeBrushSkysphere.wgsl?raw';

const DAB_DATA_SIZE = 48;
const DAB_DATA_FLOATS = 12;

export class ComputeBrushPipeline {
  private device: GPUDevice;
  private pipeline!: GPUComputePipeline;
  private projectivePipeline: GPUComputePipeline | null = null;
  private bindGroupLayout!: GPUBindGroupLayout;
  private projectiveBindGroupLayout: GPUBindGroupLayout | null = null;
  private uniformBuffer: GPUBuffer;
  private dabBuffer: GPUBuffer;
  private gaussianBuffer: GPUBuffer;
  private projectionUniformBuffer: GPUBuffer;
  private projectionUniformScratch: ArrayBuffer;
  private projectionUniformScratchView: DataView;
  private tileBinning: ComputeDabTileBinningContext;
  private tileBinningEnabled: boolean = true;
  private uniformStride: number;
  private dabStride: number;

  private uniformScratch: ArrayBuffer;
  private uniformScratchView: DataView;
  private dabScratch: ArrayBuffer;
  private dabScratchView: Float32Array;

  private cachedBindGroups: Map<string, GPUBindGroup> = new Map();
  private dummyPatternTexture: GPUTexture;
  private dummyNoiseTexture: GPUTexture;

  private canvasWidth: number = 0;
  private canvasHeight: number = 0;

  constructor(device: GPUDevice) {
    this.device = device;

    this.uniformStride = alignTo(
      COMPUTE_BRUSH_UNIFORM_BUFFER_SIZE,
      device.limits.minUniformBufferOffsetAlignment
    );
    this.uniformBuffer = device.createBuffer({
      label: 'Compute Brush Uniforms',
      size: this.uniformStride * COMPUTE_BRUSH_MAX_TILES_PER_BATCH,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.uniformScratch = new ArrayBuffer(this.uniformStride * COMPUTE_BRUSH_MAX_TILES_PER_BATCH);
    this.uniformScratchView = new DataView(this.uniformScratch);

    this.dabStride = alignTo(
      COMPUTE_BRUSH_MAX_DABS_PER_BATCH * DAB_DATA_SIZE,
      device.limits.minStorageBufferOffsetAlignment
    );
    this.dabBuffer = device.createBuffer({
      label: 'Compute Brush Dabs',
      size: this.dabStride,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.dabScratch = new ArrayBuffer(this.dabStride);
    this.dabScratchView = new Float32Array(this.dabScratch);

    this.projectionUniformBuffer = device.createBuffer({
      label: 'Compute Brush Skysphere Projection Uniforms',
      size: SKYSPHERE_PROJECTION_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.projectionUniformScratch = new ArrayBuffer(SKYSPHERE_PROJECTION_UNIFORM_BYTES);
    this.projectionUniformScratchView = new DataView(this.projectionUniformScratch);

    this.tileBinning = new ComputeDabTileBinningContext(device, 'Compute Brush');

    this.gaussianBuffer = device.createBuffer({
      label: 'Compute Brush Gaussian LUT',
      size: erfLUT.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(this.gaussianBuffer, 0, erfLUT.buffer);

    this.dummyPatternTexture = createSolidTexture1x1(
      device,
      'Compute Brush Dummy Pattern',
      [255, 255, 255, 255]
    );
    this.dummyNoiseTexture = createSolidTexture1x1(
      device,
      'Compute Brush Dummy Noise',
      [128, 128, 128, 255]
    );

    this.initPipeline();
  }

  private initPipeline(): void {
    this.bindGroupLayout = this.device.createBindGroupLayout({
      label: 'Compute Brush Bind Group Layout',
      entries: [
        ...this.createBaseBindGroupLayoutEntries(),
        {
          binding: 7,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: 'read-only-storage' },
        },
      ],
    });

    this.pipeline = this.device.createComputePipeline({
      label: 'Compute Brush Pipeline',
      layout: this.device.createPipelineLayout({
        bindGroupLayouts: [this.bindGroupLayout],
      }),
      compute: {
        module: this.device.createShaderModule({
          label: 'Compute Brush Shader',
          code: computeShaderCode,
        }),
        entryPoint: 'main',
      },
    });
  }

  private createBaseBindGroupLayoutEntries(): GPUBindGroupLayoutEntry[] {
    return [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: 'uniform', hasDynamicOffset: true },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: 'read-only-storage', hasDynamicOffset: true },
      },
      {
        binding: 2,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: 'unfilterable-float' },
      },
      {
        binding: 3,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { access: 'write-only', format: 'rgba16float' },
      },
      {
        binding: 4,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: 'read-only-storage' },
      },
      {
        binding: 5,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: 'float' },
      },
      {
        binding: 6,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: 'float' },
      },
    ];
  }

  private getOrCreateProjectiveBindGroupLayout(): GPUBindGroupLayout {
    if (!this.projectiveBindGroupLayout) {
      this.projectiveBindGroupLayout = this.device.createBindGroupLayout({
        label: 'Compute Brush Projective Bind Group Layout',
        entries: [
          ...this.createBaseBindGroupLayoutEntries(),
          {
            binding: 7,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: 'uniform' },
          },
        ],
      });
    }
    return this.projectiveBindGroupLayout;
  }

  private getOrCreateProjectivePipeline(): GPUComputePipeline {
    if (!this.projectivePipeline) {
      this.projectivePipeline = this.device.createComputePipeline({
        label: 'Compute Brush Skysphere Projective Pipeline',
        layout: this.device.createPipelineLayout({
          bindGroupLayouts: [this.getOrCreateProjectiveBindGroupLayout()],
        }),
        compute: {
          module: this.device.createShaderModule({
            label: 'Compute Brush Skysphere Projective Shader',
            code: computeSkysphereShaderCode,
          }),
          entryPoint: 'main',
        },
      });
    }
    return this.projectivePipeline;
  }

  /**
   * Toggle 128x128 tile-based dab binning (default: true; used by benchmarks for A/B profiling).
   */
  setTileBinningEnabled(enabled: boolean): void {
    this.tileBinningEnabled = enabled;
  }

  updateCanvasSize(width: number, height: number): void {
    this.canvasWidth = width;
    this.canvasHeight = height;
    this.cachedBindGroups.clear();
  }

  dispatch(
    encoder: GPUCommandEncoder,
    inputTexture: GPUTexture,
    outputTexture: GPUTexture,
    dabs: DabInstanceData[],
    patternTexture: GPUTexture | null = null,
    patternSettings: GPUPatternSettings | null = null,
    noiseTexture: GPUTexture | null = null,
    noiseEnabled: boolean = false,
    noiseStrength: number = 1.0,
    noiseScale: number = 100,
    noiseSizeJitter: number = 0,
    noiseDensityJitter: number = 0
  ): boolean {
    if (dabs.length === 0) return true;

    const hasPattern = Boolean(patternTexture && patternSettings);
    const bindPatternTexture = hasPattern ? patternTexture! : this.dummyPatternTexture;
    const bindNoiseTexture = noiseTexture ?? this.dummyNoiseTexture;

    if (dabs.length > COMPUTE_BRUSH_MAX_DABS_PER_BATCH) {
      if (shouldLogBrushUploadDebug()) {
        console.warn('[ComputeBrushPipeline] Too many dabs for single dispatch', {
          dabs: dabs.length,
          max: COMPUTE_BRUSH_MAX_DABS_PER_BATCH,
        });
      }
      return false;
    }

    const bbox = this.computePreciseBoundingBox(dabs);
    if (bbox.width <= 0 || bbox.height <= 0) {
      return true;
    }

    const tiles = buildComputeDispatchChunks(bbox);
    if (tiles.length === 0) {
      return true;
    }

    if (tiles.length > COMPUTE_BRUSH_MAX_TILES_PER_BATCH) {
      if (shouldLogBrushUploadDebug()) {
        console.warn('[ComputeBrushPipeline] Too many tiles for fixed uniform buffer', {
          tiles: tiles.length,
          max: COMPUTE_BRUSH_MAX_TILES_PER_BATCH,
          bbox,
        });
      }
      return false;
    }

    this.packDabDataInto(dabs, this.dabScratchView, 0);
    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.dabBuffer,
      dstOffset: 0,
      src: this.dabScratch,
      srcOffset: 0,
      size: dabs.length * DAB_DATA_SIZE,
      label: 'ComputeBrush dab upload',
    });

    const binning = this.tileBinningEnabled
      ? this.tileBinning.prepareForParametricDabs(bbox, dabs)
      : {
          enabled: false,
          binOriginX: bbox.x,
          binOriginY: bbox.y,
          gridCols: 1,
          gridRows: 1,
          buffersRecreated: false,
        };
    if (binning.buffersRecreated) {
      this.cachedBindGroups.clear();
    }

    for (let t = 0; t < tiles.length; t += 1) {
      writeBrushComputeUniformData(this.uniformScratchView, t * this.uniformStride, {
        bbox: tiles[t]!,
        canvasWidth: this.canvasWidth,
        canvasHeight: this.canvasHeight,
        dabCount: dabs.length,
        hasPattern,
        patternTexture,
        patternSettings,
        noiseEnabled,
        noiseStrength,
        noiseScale,
        noiseSizeJitter,
        noiseDensityJitter,
        binOriginX: binning.binOriginX,
        binOriginY: binning.binOriginY,
        binGridCols: binning.gridCols,
        binningEnabled: binning.enabled,
      });
    }

    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.uniformBuffer,
      dstOffset: 0,
      src: this.uniformScratch,
      srcOffset: 0,
      size: tiles.length * this.uniformStride,
      label: 'ComputeBrush uniform upload',
    });

    const bindGroup = this.getOrCreateBindGroup(
      inputTexture,
      outputTexture,
      bindPatternTexture,
      bindNoiseTexture
    );
    const pass = encoder.beginComputePass({ label: 'Compute Brush Pass' });
    pass.setPipeline(this.pipeline);

    for (let t = 0; t < tiles.length; t += 1) {
      const tile = tiles[t]!;
      pass.setBindGroup(0, bindGroup, [t * this.uniformStride, 0]);
      pass.dispatchWorkgroups(Math.ceil(tile.width / 8), Math.ceil(tile.height / 8));
    }

    pass.end();
    return true;
  }

  dispatchProjective(
    encoder: GPUCommandEncoder,
    inputTexture: GPUTexture,
    outputTexture: GPUTexture,
    dabs: DabInstanceData[],
    projectionContext: SkysphereStrokeProjectionContext,
    patternTexture: GPUTexture | null = null,
    patternSettings: GPUPatternSettings | null = null,
    noiseTexture: GPUTexture | null = null,
    noiseEnabled: boolean = false,
    noiseStrength: number = 1.0,
    noiseScale: number = 100,
    noiseSizeJitter: number = 0,
    noiseDensityJitter: number = 0
  ): boolean {
    if (dabs.length === 0) return true;
    if (dabs.length > COMPUTE_BRUSH_MAX_DABS_PER_BATCH) {
      if (shouldLogBrushUploadDebug()) {
        console.warn('[ComputeBrushPipeline] Too many dabs for projective dispatch', {
          dabs: dabs.length,
          max: COMPUTE_BRUSH_MAX_DABS_PER_BATCH,
        });
      }
      return false;
    }

    const hasPattern = Boolean(patternTexture && patternSettings);
    const bindPatternTexture = hasPattern ? patternTexture! : this.dummyPatternTexture;
    const bindNoiseTexture = noiseTexture ?? this.dummyNoiseTexture;
    const context = normalizeSkysphereProjectionContext(
      projectionContext,
      this.canvasWidth,
      this.canvasHeight
    );
    const bbox = computeSkysphereProjectiveBoundingBox(
      dabs,
      context,
      this.canvasWidth,
      this.canvasHeight,
      context.documentWidth > 0 ? this.canvasWidth / context.documentWidth : 1
    );
    if (bbox.width <= 0 || bbox.height <= 0) return true;

    const tiles = buildComputeDispatchChunks(bbox);
    if (tiles.length === 0) return true;
    if (tiles.length > COMPUTE_BRUSH_MAX_TILES_PER_BATCH) {
      if (shouldLogBrushUploadDebug()) {
        console.warn('[ComputeBrushPipeline] Too many tiles for projective dispatch', {
          tiles: tiles.length,
          max: COMPUTE_BRUSH_MAX_TILES_PER_BATCH,
          bbox,
        });
      }
      return false;
    }

    this.packDabDataInto(dabs, this.dabScratchView, 0);
    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.dabBuffer,
      dstOffset: 0,
      src: this.dabScratch,
      srcOffset: 0,
      size: dabs.length * DAB_DATA_SIZE,
      label: 'ComputeBrush projective dab upload',
    });

    writeSkysphereProjectionUniformData(this.projectionUniformScratchView, 0, context);
    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.projectionUniformBuffer,
      dstOffset: 0,
      src: this.projectionUniformScratch,
      srcOffset: 0,
      size: SKYSPHERE_PROJECTION_UNIFORM_BYTES,
      label: 'ComputeBrush projective uniform upload',
    });

    for (let t = 0; t < tiles.length; t += 1) {
      writeBrushComputeUniformData(this.uniformScratchView, t * this.uniformStride, {
        bbox: tiles[t]!,
        canvasWidth: this.canvasWidth,
        canvasHeight: this.canvasHeight,
        dabCount: dabs.length,
        hasPattern,
        patternTexture,
        patternSettings,
        noiseEnabled,
        noiseStrength,
        noiseScale,
        noiseSizeJitter,
        noiseDensityJitter,
        binningEnabled: false,
      });
    }

    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.uniformBuffer,
      dstOffset: 0,
      src: this.uniformScratch,
      srcOffset: 0,
      size: tiles.length * this.uniformStride,
      label: 'ComputeBrush projective tile uniform upload',
    });

    const bindGroup = this.getOrCreateProjectiveBindGroup(
      inputTexture,
      outputTexture,
      bindPatternTexture,
      bindNoiseTexture
    );
    const pass = encoder.beginComputePass({ label: 'Compute Brush Skysphere Projective Pass' });
    pass.setPipeline(this.getOrCreateProjectivePipeline());
    for (let t = 0; t < tiles.length; t += 1) {
      const tile = tiles[t]!;
      pass.setBindGroup(0, bindGroup, [t * this.uniformStride, 0]);
      pass.dispatchWorkgroups(Math.ceil(tile.width / 8), Math.ceil(tile.height / 8));
    }
    pass.end();
    return true;
  }

  dispatchStrokeLevelPattern(
    encoder: GPUCommandEncoder,
    inputTexture: GPUTexture,
    outputTexture: GPUTexture,
    patternTexture: GPUTexture,
    patternSettings: GPUPatternSettings,
    bbox: BoundingBox
  ): boolean {
    if (patternSettings.textureEachTip || bbox.width <= 0 || bbox.height <= 0) {
      return true;
    }

    const tiles = buildComputeDispatchChunks(bbox);
    if (tiles.length === 0) return true;
    if (tiles.length > COMPUTE_BRUSH_MAX_TILES_PER_BATCH) {
      if (shouldLogBrushUploadDebug()) {
        console.warn('[ComputeBrushPipeline] Too many tiles for stroke-level pattern pass', {
          tiles: tiles.length,
          max: COMPUTE_BRUSH_MAX_TILES_PER_BATCH,
          bbox,
        });
      }
      return false;
    }

    for (let t = 0; t < tiles.length; t += 1) {
      writeBrushComputeUniformData(this.uniformScratchView, t * this.uniformStride, {
        bbox: tiles[t]!,
        canvasWidth: this.canvasWidth,
        canvasHeight: this.canvasHeight,
        dabCount: 0,
        hasPattern: true,
        patternTexture,
        patternSettings,
        noiseEnabled: false,
        noiseStrength: 0.0,
        noiseScale: 100,
        noiseSizeJitter: 0,
        noiseDensityJitter: 0,
        binningEnabled: false,
      });
    }

    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.uniformBuffer,
      dstOffset: 0,
      src: this.uniformScratch,
      srcOffset: 0,
      size: tiles.length * this.uniformStride,
      label: 'ComputeBrush stroke-level pattern uniforms',
    });

    const bindGroup = this.getOrCreateBindGroup(
      inputTexture,
      outputTexture,
      patternTexture,
      this.dummyNoiseTexture
    );
    const pass = encoder.beginComputePass({ label: 'Compute Brush Stroke-Level Pattern Pass' });
    pass.setPipeline(this.pipeline);

    for (let t = 0; t < tiles.length; t += 1) {
      const tile = tiles[t]!;
      pass.setBindGroup(0, bindGroup, [t * this.uniformStride, 0]);
      pass.dispatchWorkgroups(Math.ceil(tile.width / 8), Math.ceil(tile.height / 8));
    }

    pass.end();
    return true;
  }

  private getOrCreateProjectiveBindGroup(
    inputTexture: GPUTexture,
    outputTexture: GPUTexture,
    patternTexture: GPUTexture,
    noiseTexture: GPUTexture
  ): GPUBindGroup {
    const key = `projective_${inputTexture.label || 'input'}_${outputTexture.label || 'output'}_${patternTexture.label || 'pat'}_${noiseTexture.label || 'noi'}`;
    let bindGroup = this.cachedBindGroups.get(key);
    if (!bindGroup) {
      bindGroup = this.device.createBindGroup({
        label: `Compute Brush Projective BindGroup (${key})`,
        layout: this.getOrCreateProjectiveBindGroupLayout(),
        entries: [
          {
            binding: 0,
            resource: { buffer: this.uniformBuffer, offset: 0, size: this.uniformStride },
          },
          {
            binding: 1,
            resource: { buffer: this.dabBuffer, offset: 0, size: this.dabStride },
          },
          { binding: 2, resource: inputTexture.createView() },
          { binding: 3, resource: outputTexture.createView() },
          { binding: 4, resource: { buffer: this.gaussianBuffer } },
          { binding: 5, resource: patternTexture.createView() },
          { binding: 6, resource: noiseTexture.createView() },
          { binding: 7, resource: { buffer: this.projectionUniformBuffer } },
        ],
      });
      this.cachedBindGroups.set(key, bindGroup);
    }
    return bindGroup;
  }

  private getOrCreateBindGroup(
    inputTexture: GPUTexture,
    outputTexture: GPUTexture,
    patternTexture: GPUTexture,
    noiseTexture: GPUTexture
  ): GPUBindGroup {
    const key = `${inputTexture.label || 'input'}_${outputTexture.label || 'output'}_${patternTexture.label || 'pat'}_${noiseTexture.label || 'noi'}`;
    let bindGroup = this.cachedBindGroups.get(key);
    if (!bindGroup) {
      bindGroup = this.device.createBindGroup({
        label: `Compute Brush BindGroup (${key})`,
        layout: this.bindGroupLayout,
        entries: [
          {
            binding: 0,
            resource: { buffer: this.uniformBuffer, offset: 0, size: this.uniformStride },
          },
          {
            binding: 1,
            resource: { buffer: this.dabBuffer, offset: 0, size: this.dabStride },
          },
          { binding: 2, resource: inputTexture.createView() },
          { binding: 3, resource: outputTexture.createView() },
          { binding: 4, resource: { buffer: this.gaussianBuffer } },
          { binding: 5, resource: patternTexture.createView() },
          { binding: 6, resource: noiseTexture.createView() },
          { binding: 7, resource: { buffer: this.tileBinning.tileBinDataBuffer } },
        ],
      });
      this.cachedBindGroups.set(key, bindGroup);
    }
    return bindGroup;
  }

  private computePreciseBoundingBox(dabs: DabInstanceData[]): BoundingBox {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const dab of dabs) {
      const effectiveRadius = calculateEffectiveRadius(dab.size, dab.hardness);
      minX = Math.min(minX, dab.x - effectiveRadius);
      minY = Math.min(minY, dab.y - effectiveRadius);
      maxX = Math.max(maxX, dab.x + effectiveRadius);
      maxY = Math.max(maxY, dab.y + effectiveRadius);
    }

    const margin = 4;
    const x = Math.max(0, Math.floor(minX) - margin);
    const y = Math.max(0, Math.floor(minY) - margin);
    const right = Math.min(this.canvasWidth, Math.ceil(maxX) + margin);
    const bottom = Math.min(this.canvasHeight, Math.ceil(maxY) + margin);

    return {
      x,
      y,
      width: Math.max(0, right - x),
      height: Math.max(0, bottom - y),
    };
  }

  private packDabDataInto(dabs: DabInstanceData[], target: Float32Array, startIndex: number): void {
    for (let i = 0; i < dabs.length; i += 1) {
      const dab = dabs[i]!;
      const offset = startIndex + i * DAB_DATA_FLOATS;
      target[offset + 0] = dab.x;
      target[offset + 1] = dab.y;
      target[offset + 2] = dab.size;
      target[offset + 3] = dab.hardness;
      target[offset + 4] = dab.r;
      target[offset + 5] = dab.g;
      target[offset + 6] = dab.b;
      target[offset + 7] = dab.dabOpacity;
      target[offset + 8] = dab.flow;
      target[offset + 9] = dab.roundness;
      target[offset + 10] = dab.angleCos;
      target[offset + 11] = dab.angleSin;
    }
  }

  clearCache(): void {
    this.cachedBindGroups.clear();
  }

  destroy(): void {
    this.uniformBuffer.destroy();
    this.dabBuffer.destroy();
    this.gaussianBuffer.destroy();
    this.projectionUniformBuffer.destroy();
    this.tileBinning.destroy();
    this.dummyPatternTexture.destroy();
    this.dummyNoiseTexture.destroy();
    this.cachedBindGroups.clear();
  }
}
