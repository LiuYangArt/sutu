import { alignTo } from '../utils/textureCopyRect';
import type { GpuLayerStore, TileCoord, TileHandle } from './GpuLayerStore';

export type LayerCanvasResolver = (layerId: string) => HTMLCanvasElement | null;

/**
 * Coordinates demand paging of evicted clean layer tiles and dirty tile pinning
 * without bloating GpuCanvasRenderer.ts.
 */
export class GpuLayerResidencyHelper {
  private layerCanvases: Map<string, HTMLCanvasElement> = new Map();
  private externalResolver: LayerCanvasResolver | null = null;

  setLayerCanvasResolver(resolver: LayerCanvasResolver | null): void {
    this.externalResolver = resolver;
  }

  rememberLayerCanvas(layerId: string, canvas: HTMLCanvasElement | null | undefined): void {
    if (!canvas) return;
    this.layerCanvases.set(layerId, canvas);
  }

  forgetLayer(layerId: string): void {
    this.layerCanvases.delete(layerId);
  }

  clear(): void {
    this.layerCanvases.clear();
  }

  resolveLayerCanvas(
    layerId: string,
    fallbackCanvas?: HTMLCanvasElement | null
  ): HTMLCanvasElement | null {
    if (fallbackCanvas) {
      this.layerCanvases.set(layerId, fallbackCanvas);
      return fallbackCanvas;
    }
    const resolved = this.externalResolver?.(layerId) ?? null;
    if (resolved) {
      this.layerCanvases.set(layerId, resolved);
      return resolved;
    }
    return this.layerCanvases.get(layerId) ?? null;
  }

  ensureTileResident(
    layerStore: GpuLayerStore,
    layerId: string,
    coord: TileCoord,
    fallbackCanvas?: HTMLCanvasElement | null
  ): TileHandle | null {
    const existing = layerStore.getTile(layerId, coord);
    if (existing) return existing;
    if (!layerStore.isTileEvictedClean(layerId, coord)) return null;
    const canvas = this.resolveLayerCanvas(layerId, fallbackCanvas);
    if (!canvas) return null;
    return layerStore.ensureTileResident(layerId, coord, canvas);
  }

  ensureEvictedTilesResident(
    layerStore: GpuLayerStore,
    layerId: string,
    fallbackCanvas?: HTMLCanvasElement | null,
    coords?: readonly TileCoord[]
  ): number {
    const evictedCount = layerStore.getEvictedCleanTileCount(layerId);
    if (evictedCount === 0) return 0;
    const canvas = this.resolveLayerCanvas(layerId, fallbackCanvas);
    if (!canvas) return 0;
    return layerStore.ensureEvictedTilesResident(layerId, canvas, coords);
  }
}

export async function sampleLayerPixelWithResidency(args: {
  device: GPUDevice;
  width: number;
  height: number;
  tileSize: number;
  layerStore: GpuLayerStore;
  residencyHelper: GpuLayerResidencyHelper;
  layerId: string;
  canvasX: number;
  canvasY: number;
}): Promise<[number, number, number, number] | null> {
  const {
    device,
    width,
    height,
    tileSize,
    layerStore,
    residencyHelper,
    layerId,
    canvasX,
    canvasY,
  } = args;
  const pixelX = Math.floor(canvasX);
  const pixelY = Math.floor(canvasY);
  if (pixelX < 0 || pixelX >= width || pixelY < 0 || pixelY >= height) {
    return null;
  }

  const tileCoord = {
    x: Math.floor(pixelX / tileSize),
    y: Math.floor(pixelY / tileSize),
  };
  const tile = residencyHelper.ensureTileResident(layerStore, layerId, tileCoord);
  if (!tile) {
    return [0, 0, 0, 0];
  }

  const tileRect = layerStore.getTileRect(tileCoord);
  const localX = pixelX - tileRect.originX;
  const localY = pixelY - tileRect.originY;
  if (localX < 0 || localX >= tileRect.width || localY < 0 || localY >= tileRect.height) {
    return [0, 0, 0, 0];
  }

  const bytesPerRow = alignTo(4, 256);
  const readbackBuffer = device.createBuffer({
    label: 'Pixel Readback',
    size: bytesPerRow,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });

  try {
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer(
      { texture: tile.texture, origin: { x: localX, y: localY } },
      { buffer: readbackBuffer, bytesPerRow },
      [1, 1]
    );
    device.queue.submit([encoder.finish()]);

    await readbackBuffer.mapAsync(GPUMapMode.READ);
    const mapped = new Uint8Array(readbackBuffer.getMappedRange());
    return [mapped[0] ?? 0, mapped[1] ?? 0, mapped[2] ?? 0, mapped[3] ?? 0];
  } finally {
    if (readbackBuffer.mapState === 'mapped') {
      readbackBuffer.unmap();
    }
    readbackBuffer.destroy();
  }
}
