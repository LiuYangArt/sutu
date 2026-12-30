/**
 * TextureInstanceBuffer - GPU instance buffer for texture brush dabs
 *
 * Similar to InstanceBuffer but with different layout for texture brushes.
 * Layout: 48 bytes per instance (12 floats)
 */

import { INITIAL_INSTANCE_CAPACITY, type TextureDabInstanceData } from '../types';

export class TextureInstanceBuffer {
  private capacity: number;
  private _count: number = 0;

  // Bounding box for scissor optimization
  private minX: number = Infinity;
  private minY: number = Infinity;
  private maxX: number = -Infinity;
  private maxY: number = -Infinity;

  // Double-buffered dab arrays avoid per-flush spread copies and GC churn
  // while keeping getDabsData() valid across the immediately following flush()/clear().
  private pendingDabs: TextureDabInstanceData[] = [];
  private retiredDabs: TextureDabInstanceData[] = [];

  constructor(_device?: GPUDevice) {
    this.capacity = INITIAL_INSTANCE_CAPACITY;
  }

  /**
   * Get current dab count
   */
  get count(): number {
    return this._count;
  }

  /**
   * Push a new dab instance
   */
  push(dab: TextureDabInstanceData): void {
    if (this._count >= this.capacity) {
      this.capacity *= 2;
    }

    const halfSize = dab.size / 2;
    this.minX = Math.min(this.minX, dab.x - halfSize);
    this.minY = Math.min(this.minY, dab.y - halfSize);
    this.maxX = Math.max(this.maxX, dab.x + halfSize);
    this.maxY = Math.max(this.maxY, dab.y + halfSize);

    this.pendingDabs.push(dab);
    this._count++;
  }

  /**
   * Get pending dabs data for compute dispatch without copying
   */
  getDabsData(): TextureDabInstanceData[] {
    return this.pendingDabs;
  }

  /**
   * Get bounding box of all dabs
   */
  getBoundingBox(): { x: number; y: number; width: number; height: number } {
    if (this._count === 0) {
      return { x: 0, y: 0, width: 0, height: 0 };
    }
    return {
      x: this.minX,
      y: this.minY,
      width: this.maxX - this.minX,
      height: this.maxY - this.minY,
    };
  }

  /**
   * Reset pending batch without redundant writes to the legacy vertex GPUBuffer.
   */
  flush(): { buffer: GPUBuffer | null; count: number } {
    const count = this._count;
    this.rotatePendingArray();
    this._count = 0;
    this.minX = Infinity;
    this.minY = Infinity;
    this.maxX = -Infinity;
    this.maxY = -Infinity;
    return { buffer: null, count };
  }

  /**
   * Clear the buffer
   */
  clear(): void {
    this.rotatePendingArray();
    this._count = 0;
    this.minX = Infinity;
    this.minY = Infinity;
    this.maxX = -Infinity;
    this.maxY = -Infinity;
  }

  private rotatePendingArray(): void {
    const previous = this.retiredDabs;
    this.retiredDabs = this.pendingDabs;
    this.pendingDabs = previous;
    this.pendingDabs.length = 0;
  }

  /**
   * Release resources
   */
  destroy(): void {
    this.pendingDabs.length = 0;
    this.retiredDabs.length = 0;
    this._count = 0;
  }
}
