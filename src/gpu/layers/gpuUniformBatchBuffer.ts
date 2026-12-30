import { alignTo } from '../utils/textureCopyRect';
import { deferGpuResourceDestroy } from '../utils/deferGpuResourceDestroy';
import { createRendererUniformBuffer } from './gpuCanvasRendererUniforms';

export interface GpuUniformSlotHandle {
  index: number;
  byteOffset: number;
  view: DataView;
}

/**
 * Stages dynamic-offset uniform slots in a contiguous CPU ArrayBuffer and uploads
 * the active prefix to the GPU in a single device.queue.writeBuffer call per submit.
 */
export class GpuUniformBatchBuffer {
  private device: GPUDevice;
  private label: string;
  private structBytes: number;
  private stride: number;
  private slots: number;
  private gpuBuffer: GPUBuffer;
  private cpuBuffer: ArrayBuffer;
  private cpuView: DataView;
  private usedSlots = 0;
  private dirty = false;

  constructor(args: {
    device: GPUDevice;
    label: string;
    structBytes: number;
    initialSlots: number;
  }) {
    const { device, label, structBytes, initialSlots } = args;
    this.device = device;
    this.label = label;
    this.structBytes = structBytes;
    const minAlignment = device.limits?.minUniformBufferOffsetAlignment ?? 256;
    this.stride = alignTo(structBytes, minAlignment);
    this.slots = Math.max(1, initialSlots);
    this.gpuBuffer = createRendererUniformBuffer({
      device,
      label,
      stride: this.stride,
      slots: this.slots,
    });
    this.cpuBuffer = new ArrayBuffer(this.stride * this.slots);
    this.cpuView = new DataView(this.cpuBuffer);
  }

  get buffer(): GPUBuffer {
    return this.gpuBuffer;
  }

  get strideBytes(): number {
    return this.stride;
  }

  get structByteSize(): number {
    return this.structBytes;
  }

  get capacitySlots(): number {
    return this.slots;
  }

  get usedSlotCount(): number {
    return this.usedSlots;
  }

  reset(): void {
    this.usedSlots = 0;
    this.dirty = false;
  }

  ensureCapacity(requiredSlots: number): void {
    if (requiredSlots <= this.slots) return;

    // If passes in the current encoder already wrote to the old GPU buffer,
    // flush them before switching to a larger replacement buffer.
    if (this.dirty && this.usedSlots > 0) {
      this.flush();
    }

    let nextSlots = this.slots;
    while (nextSlots < requiredSlots) {
      nextSlots *= 2;
    }

    const oldGpuBuffer = this.gpuBuffer;
    const nextCpuBuffer = new ArrayBuffer(this.stride * nextSlots);
    if (this.usedSlots > 0) {
      const copyBytes = Math.min(this.usedSlots * this.stride, this.cpuBuffer.byteLength);
      new Uint8Array(nextCpuBuffer, 0, copyBytes).set(new Uint8Array(this.cpuBuffer, 0, copyBytes));
    }

    this.slots = nextSlots;
    this.gpuBuffer = createRendererUniformBuffer({
      device: this.device,
      label: this.label,
      stride: this.stride,
      slots: this.slots,
    });
    this.cpuBuffer = nextCpuBuffer;
    this.cpuView = new DataView(this.cpuBuffer);
    deferGpuResourceDestroy(this.device, oldGpuBuffer);
  }

  allocateSlot(): GpuUniformSlotHandle {
    const index = this.usedSlots;
    this.ensureCapacity(index + 1);
    this.usedSlots = index + 1;
    this.dirty = true;
    return {
      index,
      byteOffset: index * this.stride,
      view: this.cpuView,
    };
  }

  writeSlotAt(index: number): GpuUniformSlotHandle {
    this.ensureCapacity(index + 1);
    if (index + 1 > this.usedSlots) {
      this.usedSlots = index + 1;
    }
    this.dirty = true;
    return {
      index,
      byteOffset: index * this.stride,
      view: this.cpuView,
    };
  }

  flush(): boolean {
    if (!this.dirty || this.usedSlots <= 0) {
      return false;
    }
    const byteLength = (this.usedSlots - 1) * this.stride + this.structBytes;
    this.device.queue.writeBuffer(this.gpuBuffer, 0, this.cpuBuffer, 0, byteLength);
    this.dirty = false;
    return true;
  }
}
