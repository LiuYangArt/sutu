/**
 * ComputeDualBlendPipeline - GPU compute pipeline for dual brush stroke-level blending
 *
 * Uses dynamic uniform offsets so multi-tile sparse dispatches in a single encoder
 * never overwrite each other's bbox_offset / tex_origin.
 */

import type { Rect } from '@/utils/strokeBuffer';
import type { BoundingBox } from '../types';
import { safeWriteBuffer } from '../utils/safeGpuUpload';
import {
  alignTo,
  COMPUTE_BRUSH_MAX_TILES_PER_BATCH,
  ensureComputeUniformBufferSlots,
} from './computeBrushUniforms';
import computeShaderCode from '../shaders/computeDualBlend.wgsl?raw';

const DUAL_BLEND_UNIFORM_BYTES = 48;

export interface DualBlendSparseTileItem {
  primaryTexture: GPUTexture;
  primaryView?: GPUTextureView;
  dualMaskTexture: GPUTexture;
  dualMaskView?: GPUTextureView;
  outputTexture: GPUTexture;
  outputView?: GPUTextureView;
  bbox: BoundingBox;
  texOriginX: number;
  texOriginY: number;
}

export class ComputeDualBlendPipeline {
  private device: GPUDevice;
  private pipeline!: GPUComputePipeline;
  private bindGroupLayout!: GPUBindGroupLayout;
  private uniformBuffer: GPUBuffer;
  private uniformStride: number;
  private uniformSlots: number = COMPUTE_BRUSH_MAX_TILES_PER_BATCH;
  private uniformScratch: ArrayBuffer;
  private uniformScratchView: DataView;

  private cachedBindGroups: Map<string, GPUBindGroup> = new Map();

  private canvasWidth: number = 0;
  private canvasHeight: number = 0;

  constructor(device: GPUDevice) {
    this.device = device;
    this.uniformStride = alignTo(
      DUAL_BLEND_UNIFORM_BYTES,
      device.limits.minUniformBufferOffsetAlignment
    );
    this.uniformBuffer = device.createBuffer({
      label: 'Compute Dual Blend Uniforms',
      size: this.uniformStride * this.uniformSlots,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.uniformScratch = new ArrayBuffer(this.uniformStride * this.uniformSlots);
    this.uniformScratchView = new DataView(this.uniformScratch);

    this.initPipeline();
  }

  private initPipeline(): void {
    this.bindGroupLayout = this.device.createBindGroupLayout({
      label: 'Compute Dual Blend Bind Group Layout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: 'uniform', hasDynamicOffset: true },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: 'unfilterable-float' },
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
      ],
    });

    this.pipeline = this.device.createComputePipeline({
      label: 'Compute Dual Blend Pipeline',
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.bindGroupLayout] }),
      compute: {
        module: this.device.createShaderModule({
          label: 'Compute Dual Blend Shader',
          code: computeShaderCode,
        }),
        entryPoint: 'main',
      },
    });
  }

  updateCanvasSize(width: number, height: number): void {
    this.canvasWidth = width;
    this.canvasHeight = height;
    this.cachedBindGroups.clear();
  }

  private ensureUniformSlotCapacity(requiredSlots: number): void {
    const grown = ensureComputeUniformBufferSlots({
      device: this.device,
      label: 'Compute Dual Blend Uniforms',
      stride: this.uniformStride,
      currentSlots: this.uniformSlots,
      requiredSlots,
      currentBuffer: this.uniformBuffer,
    });
    if (!grown) return;
    this.uniformBuffer = grown.buffer;
    this.uniformSlots = grown.slots;
    this.uniformScratch = grown.scratch;
    this.uniformScratchView = grown.scratchView;
    this.cachedBindGroups.clear();
  }

  private writeUniformSlot(
    slotIndex: number,
    bbox: BoundingBox,
    blendMode: number,
    texOriginX: number,
    texOriginY: number
  ): void {
    const off = slotIndex * this.uniformStride;
    this.uniformScratchView.setUint32(off + 0, bbox.x >>> 0, true);
    this.uniformScratchView.setUint32(off + 4, bbox.y >>> 0, true);
    this.uniformScratchView.setUint32(off + 8, bbox.width >>> 0, true);
    this.uniformScratchView.setUint32(off + 12, bbox.height >>> 0, true);
    this.uniformScratchView.setUint32(off + 16, this.canvasWidth >>> 0, true);
    this.uniformScratchView.setUint32(off + 20, this.canvasHeight >>> 0, true);
    this.uniformScratchView.setUint32(off + 24, blendMode >>> 0, true);
    this.uniformScratchView.setUint32(off + 28, 0, true);
    this.uniformScratchView.setUint32(off + 32, texOriginX >>> 0, true);
    this.uniformScratchView.setUint32(off + 36, texOriginY >>> 0, true);
    this.uniformScratchView.setUint32(off + 40, 0, true);
    this.uniformScratchView.setUint32(off + 44, 0, true);
  }

  dispatchTiles(
    encoder: GPUCommandEncoder,
    items: readonly DualBlendSparseTileItem[],
    blendMode: number
  ): void {
    if (items.length === 0) return;
    this.ensureUniformSlotCapacity(items.length);

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      this.writeUniformSlot(i, item.bbox, blendMode, item.texOriginX, item.texOriginY);
    }

    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.uniformBuffer,
      dstOffset: 0,
      src: this.uniformScratch,
      srcOffset: 0,
      size: items.length * this.uniformStride,
      label: 'ComputeDualBlend sparse uniforms',
    });

    const pass = encoder.beginComputePass({ label: 'Compute Dual Blend Sparse Pass' });
    pass.setPipeline(this.pipeline);
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const bindGroup = this.getOrCreateBindGroup(
        item.primaryTexture,
        item.dualMaskTexture,
        item.outputTexture,
        item.primaryView,
        item.dualMaskView,
        item.outputView
      );
      pass.setBindGroup(0, bindGroup, [i * this.uniformStride]);
      pass.dispatchWorkgroups(Math.ceil(item.bbox.width / 8), Math.ceil(item.bbox.height / 8));
    }
    pass.end();
  }

  dispatch(
    encoder: GPUCommandEncoder,
    primaryTexture: GPUTexture,
    dualMaskTexture: GPUTexture,
    outputTexture: GPUTexture,
    dirtyRect: Rect,
    blendMode: number,
    renderScale: number = 1.0
  ): void {
    const scale = renderScale;
    const bboxX = Math.max(0, Math.floor(dirtyRect.left * scale));
    const bboxY = Math.max(0, Math.floor(dirtyRect.top * scale));
    const bboxRight = Math.min(this.canvasWidth, Math.ceil(dirtyRect.right * scale));
    const bboxBottom = Math.min(this.canvasHeight, Math.ceil(dirtyRect.bottom * scale));
    const bboxW = bboxRight - bboxX;
    const bboxH = bboxBottom - bboxY;

    if (bboxW <= 0 || bboxH <= 0) return;

    this.dispatchTiles(
      encoder,
      [
        {
          primaryTexture,
          dualMaskTexture,
          outputTexture,
          bbox: { x: bboxX, y: bboxY, width: bboxW, height: bboxH },
          texOriginX: 0,
          texOriginY: 0,
        },
      ],
      blendMode
    );
  }

  private getOrCreateBindGroup(
    primaryTexture: GPUTexture,
    dualMaskTexture: GPUTexture,
    outputTexture: GPUTexture,
    primaryView?: GPUTextureView,
    dualMaskView?: GPUTextureView,
    outputView?: GPUTextureView
  ): GPUBindGroup {
    const key = `${primaryTexture.label || 'primary'}_${dualMaskTexture.label || 'dual'}_${
      outputTexture.label || 'output'
    }`;

    let bindGroup = this.cachedBindGroups.get(key);
    if (!bindGroup) {
      if (this.cachedBindGroups.size >= 512) this.cachedBindGroups.clear();
      bindGroup = this.device.createBindGroup({
        label: `Compute Dual Blend BindGroup (${key})`,
        layout: this.bindGroupLayout,
        entries: [
          {
            binding: 0,
            resource: { buffer: this.uniformBuffer, offset: 0, size: this.uniformStride },
          },
          { binding: 1, resource: primaryView ?? primaryTexture.createView() },
          { binding: 2, resource: dualMaskView ?? dualMaskTexture.createView() },
          { binding: 3, resource: outputView ?? outputTexture.createView() },
        ],
      });
      this.cachedBindGroups.set(key, bindGroup);
    }

    return bindGroup;
  }

  destroy(): void {
    this.uniformBuffer.destroy();
    this.cachedBindGroups.clear();
  }
}
