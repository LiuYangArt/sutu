/**
 * InstanceBuffer - GPU buffer for batched dab rendering
 *
 * Manages a dynamic buffer for GPU instancing of brush dabs.
 * Each dab is packed as 36 bytes (9 floats) for efficient GPU transfer.
 *
 * Layout per instance:
 * | Offset | Size | Field      | Description              |
 * |--------|------|------------|--------------------------|
 * | 0      | 8    | position   | vec2<f32> (x, y)         |
 * | 8      | 4    | size       | f32 (radius)             |
 * | 12     | 4    | hardness   | f32 (0-1)                |
 * | 16     | 12   | color      | vec3<f32> (r,g,b)        |
 * | 28     | 4    | dabOpacity | f32 (alpha ceiling)      |
 * | 32     | 4    | flow       | f32 (per-dab flow)       |
 */

import {
  DAB_INSTANCE_SIZE,
  INITIAL_INSTANCE_CAPACITY,
  calculateEffectiveRadius,
  type DabInstanceData,
  type BoundingBox,
} from '../types';

export class InstanceBuffer {
  private buffer: GPUBuffer | null = null;
  private capacity: number;
  private device: GPUDevice;

  // Double-buffered dab arrays so getDabsData() avoids per-flush allocations
  // while keeping the returned array valid across flush()/clear() until the next flush.
  private pendingDabs: DabInstanceData[] = [];
  private retiredDabs: DabInstanceData[] = [];
  private pendingCount: number = 0;

  // Cached bounding box
  private minX: number = Infinity;
  private minY: number = Infinity;
  private maxX: number = -Infinity;
  private maxY: number = -Infinity;

  constructor(device: GPUDevice, initialCapacity: number = INITIAL_INSTANCE_CAPACITY) {
    this.device = device;
    this.capacity = initialCapacity;
  }

  /**
   * Add a dab instance to the buffer
   */
  push(dab: DabInstanceData): void {
    if (this.pendingCount >= this.capacity) {
      this.capacity *= 2;
    }

    const existing = this.pendingDabs[this.pendingCount];
    if (existing) {
      existing.x = dab.x;
      existing.y = dab.y;
      existing.size = dab.size;
      existing.hardness = dab.hardness;
      existing.r = dab.r;
      existing.g = dab.g;
      existing.b = dab.b;
      existing.dabOpacity = dab.dabOpacity;
      existing.flow = dab.flow;
      existing.roundness = dab.roundness;
      existing.angleCos = dab.angleCos;
      existing.angleSin = dab.angleSin;
    } else {
      this.pendingDabs.push({
        x: dab.x,
        y: dab.y,
        size: dab.size,
        hardness: dab.hardness,
        r: dab.r,
        g: dab.g,
        b: dab.b,
        dabOpacity: dab.dabOpacity,
        flow: dab.flow,
        roundness: dab.roundness,
        angleCos: dab.angleCos,
        angleSin: dab.angleSin,
      });
    }

    const effectiveRadius = calculateEffectiveRadius(dab.size, dab.hardness);
    this.minX = Math.min(this.minX, dab.x - effectiveRadius);
    this.minY = Math.min(this.minY, dab.y - effectiveRadius);
    this.maxX = Math.max(this.maxX, dab.x + effectiveRadius);
    this.maxY = Math.max(this.maxY, dab.y + effectiveRadius);

    this.pendingCount++;
    this.pendingDabs.length = this.pendingCount;
  }

  /**
   * Get the bounding box of all pending dabs
   * Includes 1px margin for anti-aliasing
   */
  getBoundingBox(): BoundingBox {
    if (this.pendingCount === 0) {
      return { x: 0, y: 0, width: 0, height: 0 };
    }

    // Add margin for AA edge
    const margin = 2;
    return {
      x: Math.floor(this.minX) - margin,
      y: Math.floor(this.minY) - margin,
      width: Math.ceil(this.maxX - this.minX) + margin * 2,
      height: Math.ceil(this.maxY - this.minY) + margin * 2,
    };
  }

  /**
   * Reset pending batch without redundant writes to the legacy vertex GPUBuffer.
   */
  flush(): { buffer: GPUBuffer | null; count: number } {
    const count = this.pendingCount;
    this.rotatePendingArray();
    this.pendingCount = 0;
    this.resetBoundingBox();
    return { buffer: this.buffer, count };
  }

  /**
   * Clear pending data without uploading
   */
  clear(): void {
    this.rotatePendingArray();
    this.pendingCount = 0;
    this.resetBoundingBox();
  }

  private rotatePendingArray(): void {
    const previous = this.retiredDabs;
    this.retiredDabs = this.pendingDabs;
    this.pendingDabs = previous;
    this.pendingDabs.length = 0;
  }

  private resetBoundingBox(): void {
    this.minX = Infinity;
    this.minY = Infinity;
    this.maxX = -Infinity;
    this.maxY = -Infinity;
  }

  /**
   * Get pending dab data for compute dispatch without copying.
   * Returned array remains stable across the immediately following flush()/clear().
   */
  getDabsData(): DabInstanceData[] {
    this.pendingDabs.length = this.pendingCount;
    return this.pendingDabs;
  }

  /**
   * Current number of pending instances
   */
  get count(): number {
    return this.pendingCount;
  }

  /**
   * Lazily allocate legacy vertex buffer only if explicitly requested
   */
  get gpuBuffer(): GPUBuffer {
    if (!this.buffer) {
      this.buffer = this.device.createBuffer({
        size: this.capacity * DAB_INSTANCE_SIZE,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
    }
    return this.buffer;
  }

  /**
   * Release GPU resources
   */
  destroy(): void {
    this.buffer?.destroy();
    this.buffer = null;
    this.pendingDabs.length = 0;
    this.retiredDabs.length = 0;
    this.pendingCount = 0;
  }
}
