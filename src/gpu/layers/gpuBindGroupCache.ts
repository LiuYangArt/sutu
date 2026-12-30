const stableTextureViews = new WeakMap<GPUTexture, GPUTextureView>();

/**
 * Returns a stable default GPUTextureView for the given texture so repeated frames
 * do not recreate view objects and defeat WeakMap-keyed GPUBindGroup caches.
 * Automatically garbage-collected when the texture is destroyed and unreferenced.
 */
export function getStableTextureView(texture: GPUTexture): GPUTextureView {
  let view = stableTextureViews.get(texture);
  if (!view) {
    view = texture.createView();
    stableTextureViews.set(texture, view);
  }
  return view;
}

export interface TileCompositeBindGroupArgs {
  device: GPUDevice;
  layout: GPUBindGroupLayout;
  uniformBuffer: GPUBuffer;
  uniformStructBytes: number;
  tileView: GPUTextureView;
  scratchView: GPUTextureView;
  selectionView: GPUTextureView;
}

export interface LayerBlendBindGroupArgs {
  device: GPUDevice;
  layout: GPUBindGroupLayout;
  uniformBuffer: GPUBuffer;
  uniformBytes: number;
  baseView: GPUTextureView;
  sourceView: GPUTextureView;
}

export interface ViewportDisplayBindGroupArgs {
  device: GPUDevice;
  layout: GPUBindGroupLayout;
  uniformBuffer: GPUBuffer;
  uniformBytes: number;
  tileView: GPUTextureView;
  sampler: GPUSampler;
}

export interface GpuBindGroupCacheStats {
  tileCompositeHits: number;
  tileCompositeMisses: number;
  layerBlendHits: number;
  layerBlendMisses: number;
  viewportDisplayHits: number;
  viewportDisplayMisses: number;
}

type TileCompositeLevel3 = WeakMap<GPUTextureView, GPUBindGroup>;
type TileCompositeLevel2 = WeakMap<GPUTextureView, TileCompositeLevel3>;
type TileCompositeLevel1 = WeakMap<GPUTextureView, TileCompositeLevel2>;
type TileCompositeRoot = WeakMap<GPUBuffer, TileCompositeLevel1>;

type LayerBlendLevel2 = WeakMap<GPUTextureView, GPUBindGroup>;
type LayerBlendLevel1 = WeakMap<GPUTextureView, LayerBlendLevel2>;
type LayerBlendRoot = WeakMap<GPUBuffer, LayerBlendLevel1>;

type ViewportDisplayLevel2 = WeakMap<GPUSampler, GPUBindGroup>;
type ViewportDisplayLevel1 = WeakMap<GPUTextureView, ViewportDisplayLevel2>;
type ViewportDisplayRoot = WeakMap<GPUBuffer, ViewportDisplayLevel1>;

/**
 * WeakMap-backed GPUBindGroup cache scoped to a renderer instance.
 * Relies on dynamic uniform offsets (binding 0) and stable GPUTextureView references
 * so steady-state painting creates zero new GPUBindGroup objects per frame.
 */
export class GpuBindGroupCache {
  private tileCompositeCache: TileCompositeRoot = new WeakMap();
  private layerBlendCache: LayerBlendRoot = new WeakMap();
  private viewportDisplayCache: ViewportDisplayRoot = new WeakMap();
  private tileCompositeHits = 0;
  private tileCompositeMisses = 0;
  private layerBlendHits = 0;
  private layerBlendMisses = 0;
  private viewportDisplayHits = 0;
  private viewportDisplayMisses = 0;

  getTileCompositeBindGroup(args: TileCompositeBindGroupArgs): GPUBindGroup {
    const {
      device,
      layout,
      uniformBuffer,
      uniformStructBytes,
      tileView,
      scratchView,
      selectionView,
    } = args;

    let byTile = this.tileCompositeCache.get(uniformBuffer);
    if (!byTile) {
      byTile = new WeakMap();
      this.tileCompositeCache.set(uniformBuffer, byTile);
    }

    let byScratch = byTile.get(tileView);
    if (!byScratch) {
      byScratch = new WeakMap();
      byTile.set(tileView, byScratch);
    }

    let bySelection = byScratch.get(scratchView);
    if (!bySelection) {
      bySelection = new WeakMap();
      byScratch.set(scratchView, bySelection);
    }

    const cached = bySelection.get(selectionView);
    if (cached) {
      this.tileCompositeHits += 1;
      return cached;
    }

    this.tileCompositeMisses += 1;
    const bindGroup = device.createBindGroup({
      layout,
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer, size: uniformStructBytes } },
        { binding: 1, resource: tileView },
        { binding: 2, resource: scratchView },
        { binding: 3, resource: selectionView },
      ],
    });
    bySelection.set(selectionView, bindGroup);
    return bindGroup;
  }

  getLayerBlendBindGroup(args: LayerBlendBindGroupArgs): GPUBindGroup {
    const { device, layout, uniformBuffer, uniformBytes, baseView, sourceView } = args;

    let byBase = this.layerBlendCache.get(uniformBuffer);
    if (!byBase) {
      byBase = new WeakMap();
      this.layerBlendCache.set(uniformBuffer, byBase);
    }

    let bySource = byBase.get(baseView);
    if (!bySource) {
      bySource = new WeakMap();
      byBase.set(baseView, bySource);
    }

    const cached = bySource.get(sourceView);
    if (cached) {
      this.layerBlendHits += 1;
      return cached;
    }

    this.layerBlendMisses += 1;
    const bindGroup = device.createBindGroup({
      layout,
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer, size: uniformBytes } },
        { binding: 1, resource: baseView },
        { binding: 2, resource: sourceView },
      ],
    });
    bySource.set(sourceView, bindGroup);
    return bindGroup;
  }

  getViewportDisplayBindGroup(args: ViewportDisplayBindGroupArgs): GPUBindGroup {
    const { device, layout, uniformBuffer, uniformBytes, tileView, sampler } = args;

    let byTile = this.viewportDisplayCache.get(uniformBuffer);
    if (!byTile) {
      byTile = new WeakMap();
      this.viewportDisplayCache.set(uniformBuffer, byTile);
    }

    let bySampler = byTile.get(tileView);
    if (!bySampler) {
      bySampler = new WeakMap();
      byTile.set(tileView, bySampler);
    }

    const cached = bySampler.get(sampler);
    if (cached) {
      this.viewportDisplayHits += 1;
      return cached;
    }

    this.viewportDisplayMisses += 1;
    const bindGroup = device.createBindGroup({
      layout,
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer, size: uniformBytes } },
        { binding: 1, resource: tileView },
        { binding: 2, resource: sampler },
      ],
    });
    bySampler.set(sampler, bindGroup);
    return bindGroup;
  }

  getStats(): GpuBindGroupCacheStats {
    return {
      tileCompositeHits: this.tileCompositeHits,
      tileCompositeMisses: this.tileCompositeMisses,
      layerBlendHits: this.layerBlendHits,
      layerBlendMisses: this.layerBlendMisses,
      viewportDisplayHits: this.viewportDisplayHits,
      viewportDisplayMisses: this.viewportDisplayMisses,
    };
  }
}
