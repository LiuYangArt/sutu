import { deferGpuResourceDestroy } from '../utils/deferGpuResourceDestroy';

interface PooledStagingBuffer {
  buffer: GPUBuffer;
  size: number;
  inUse: boolean;
}

const DEFAULT_MAX_POOL_SIZE = 4;

/**
 * Reusable MAP_READ staging buffer pool for batched GPU -> CPU tile readbacks.
 * Eliminates per-tile createBuffer/destroy churn during background sync and commits.
 */
export class GpuReadbackStagingPool {
  private readonly device: GPUDevice;
  private readonly maxBuffers: number;
  private readonly pool: PooledStagingBuffer[] = [];

  constructor(device: GPUDevice, maxBuffers: number = DEFAULT_MAX_POOL_SIZE) {
    this.device = device;
    this.maxBuffers = Math.max(1, maxBuffers);
  }

  acquire(minBytes: number, label: string = 'Tile Readback Staging'): GPUBuffer {
    const requiredBytes = Math.max(256, minBytes);
    let bestIndex = -1;
    let bestSize = Number.POSITIVE_INFINITY;

    for (let i = 0; i < this.pool.length; i += 1) {
      const entry = this.pool[i]!;
      if (entry.inUse) continue;
      if (entry.buffer.mapState !== 'unmapped') continue;
      if (entry.size < requiredBytes) continue;
      if (entry.size > requiredBytes * 4 && requiredBytes >= 64 * 1024) continue;
      if (entry.size < bestSize) {
        bestSize = entry.size;
        bestIndex = i;
      }
    }

    if (bestIndex >= 0) {
      const entry = this.pool[bestIndex]!;
      entry.inUse = true;
      return entry.buffer;
    }

    const buffer = this.device.createBuffer({
      label,
      size: requiredBytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    if (this.pool.length < this.maxBuffers) {
      this.pool.push({ buffer, size: requiredBytes, inUse: true });
    }
    return buffer;
  }

  release(buffer: GPUBuffer): void {
    if (buffer.mapState === 'mapped') {
      try {
        buffer.unmap();
      } catch {
        // Ignore unmap errors during teardown.
      }
    }
    const entry = this.pool.find((item) => item.buffer === buffer);
    if (entry) {
      entry.inUse = false;
      return;
    }
    deferGpuResourceDestroy(this.device, buffer);
  }

  getPooledCount(): number {
    return this.pool.length;
  }

  destroy(): void {
    const buffers = this.pool.map((item) => item.buffer);
    this.pool.length = 0;
    deferGpuResourceDestroy(this.device, ...buffers);
  }
}

const deviceStagingPools = new WeakMap<GPUDevice, GpuReadbackStagingPool>();

export function getDeviceReadbackStagingPool(device: GPUDevice): GpuReadbackStagingPool {
  let pool = deviceStagingPools.get(device);
  if (!pool) {
    pool = new GpuReadbackStagingPool(device, DEFAULT_MAX_POOL_SIZE);
    deviceStagingPools.set(device, pool);
  }
  return pool;
}
