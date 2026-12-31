import { getCompactSelectionMaskFromImageData } from '@/stores/compactSelectionMask';
import { drawWarpMesh } from './gpuWarpMeshRenderer';
import {
  createCompactSelectionMask,
  createLazySelectionImageData,
  trimCompactAlpha,
} from '@/stores/compactSelectionMask';
import { alignTo } from '../utils/textureCopyRect';
import { deferGpuResourceDestroy } from '../utils/deferGpuResourceDestroy';
import type { Rect } from '@/utils/strokeBuffer';
import type { GpuTransformCell, GpuTransformRenderParams } from '../types';
import {
  TRANSFORM_CELL_EPSILON,
  pointInQuad,
  projectPointByHomography,
  sampleBilinearMaskAlpha,
} from './gpuCanvasRendererUtils';
import type { TileDrawRegion } from './dirtyTileClip';
import type { TileCoord, TileRect } from './GpuLayerStore';

const IDENTITY_TRANSFORM_MATRIX = [1, 0, 0, 0, 1, 0, 0, 0, 1] as const;

export interface TransformSourceTextureEntry {
  version?: number;
  layerId?: string;
  texture: GPUTexture;
  view: GPUTextureView;
  width: number;
  height: number;
}

export type TransformSourceTextureCache = Map<string, TransformSourceTextureEntry>;

export interface CaptureLayerTransformSourceParams {
  sourceId: string;
  layerId: string;
  bounds: Rect;
}

export function captureLayerTransformSource(
  args: CaptureLayerTransformSourceParams & {
    device: GPUDevice;
    layerFormat: GPUTextureFormat;
    layerStore: {
      listTiles: (layerId: string) => Array<{ coord: TileCoord; texture: GPUTexture }>;
      getTileRect: (coord: TileCoord) => TileRect;
    };
    ensureEvictedTilesResident?: (layerId: string) => number;
    transformSourceTextures: TransformSourceTextureCache;
  }
): boolean {
  const {
    device,
    layerFormat,
    layerStore,
    ensureEvictedTilesResident,
    transformSourceTextures,
    sourceId,
    layerId,
    bounds,
  } = args;
  ensureEvictedTilesResident?.(layerId);
  const left = Math.floor(bounds.left);
  const top = Math.floor(bounds.top);
  const width = Math.max(0, Math.ceil(bounds.right) - left);
  const height = Math.max(0, Math.ceil(bounds.bottom) - top);
  if (width <= 0 || height <= 0) return false;

  const cached = transformSourceTextures.get(sourceId);
  if (cached) {
    deferGpuResourceDestroy(device, cached.texture);
    transformSourceTextures.delete(sourceId);
  }
  const texture = device.createTexture({
    label: `Transform Source ${sourceId}`,
    size: [width, height],
    format: layerFormat,
    usage:
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_SRC |
      GPUTextureUsage.COPY_DST |
      GPUTextureUsage.RENDER_ATTACHMENT,
  });
  const encoder = device.createCommandEncoder();
  let copied = false;
  const right = left + width;
  const bottom = top + height;
  for (const tile of layerStore.listTiles(layerId)) {
    const rect = layerStore.getTileRect(tile.coord);
    const copyLeft = Math.max(left, rect.originX);
    const copyTop = Math.max(top, rect.originY);
    const copyRight = Math.min(right, rect.originX + rect.width);
    const copyBottom = Math.min(bottom, rect.originY + rect.height);
    const copyWidth = copyRight - copyLeft;
    const copyHeight = copyBottom - copyTop;
    if (copyWidth <= 0 || copyHeight <= 0) continue;
    encoder.copyTextureToTexture(
      {
        texture: tile.texture,
        origin: { x: copyLeft - rect.originX, y: copyTop - rect.originY },
      },
      {
        texture,
        origin: { x: copyLeft - left, y: copyTop - top },
      },
      [copyWidth, copyHeight, 1]
    );
    copied = true;
  }
  device.queue.submit([encoder.finish()]);
  transformSourceTextures.set(sourceId, {
    texture,
    view: texture.createView(),
    width,
    height,
  });
  return copied;
}

export function releaseTransformSources(
  device: GPUDevice,
  transformSourceTextures: TransformSourceTextureCache,
  sourceIds?: readonly string[]
): void {
  const texturesToRelease: GPUTexture[] = [];
  if (!sourceIds) {
    for (const item of transformSourceTextures.values()) texturesToRelease.push(item.texture);
    transformSourceTextures.clear();
  } else {
    for (const sourceId of sourceIds) {
      const cached = transformSourceTextures.get(sourceId);
      if (!cached) continue;
      texturesToRelease.push(cached.texture);
      transformSourceTextures.delete(sourceId);
    }
  }
  deferGpuResourceDestroy(device, ...texturesToRelease);
}
export interface TransformUniformWriteArgs {
  canvasWidth: number;
  canvasHeight: number;
  tileOriginX: number;
  tileOriginY: number;
  sourceTextureOrigin: readonly [number, number];
  sourceBounds: Rect | null;
  sourceEdgePaddingPx: number;
  clampSourceSamplingToBounds: boolean;
  useSelectionMask: boolean;
  ownedGpuSource?: boolean;
  moveSourceSelectionAndHole: boolean;
  sampleSelectionMaskAtSource: boolean;
  skipDestinationPaste: boolean;
  inverseMatrix:
    | readonly [number, number, number, number, number, number, number, number, number]
    | undefined;
  destinationQuad: readonly [number, number, number, number, number, number, number, number];
  quality: GpuTransformRenderParams['quality'];
  clipToCell: boolean;
  selectionOriginX?: number;
  selectionOriginY?: number;
  selectionMode?: number;
  selectionExtentPacked?: number;
}

function getTransformCells(args: {
  transform: GpuTransformRenderParams;
  candidateCells?: readonly GpuTransformCell[];
}): readonly GpuTransformCell[] {
  const { transform, candidateCells } = args;
  if (candidateCells && candidateCells.length > 0) {
    return candidateCells;
  }
  if (transform.cells.length > 0) {
    return transform.cells;
  }
  return [
    {
      row: 0,
      col: 0,
      inverseMatrix: IDENTITY_TRANSFORM_MATRIX,
      destinationQuad: transform.quad,
    },
  ];
}

function getQuadBounds(
  quad: readonly [number, number, number, number, number, number, number, number]
): { minX: number; maxX: number; minY: number; maxY: number } {
  return {
    minX: Math.min(quad[0] ?? 0, quad[2] ?? 0, quad[4] ?? 0, quad[6] ?? 0),
    maxX: Math.max(quad[0] ?? 0, quad[2] ?? 0, quad[4] ?? 0, quad[6] ?? 0),
    minY: Math.min(quad[1] ?? 0, quad[3] ?? 0, quad[5] ?? 0, quad[7] ?? 0),
    maxY: Math.max(quad[1] ?? 0, quad[3] ?? 0, quad[5] ?? 0, quad[7] ?? 0),
  };
}

export function uploadCanvasToTexture(args: {
  device: GPUDevice;
  texture: GPUTexture;
  canvas: HTMLCanvasElement;
}): boolean {
  const { device, texture, canvas } = args;
  const width = canvas.width;
  const height = canvas.height;
  if (width <= 0 || height <= 0) {
    return false;
  }

  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    return false;
  }

  const image = ctx.getImageData(0, 0, width, height);
  const rowBytes = width * 4;
  const bytesPerRow = alignTo(rowBytes, 256);
  let upload: Uint8Array<ArrayBuffer>;

  if (bytesPerRow === rowBytes) {
    const uploadBuffer = new ArrayBuffer(image.data.length);
    upload = new Uint8Array(uploadBuffer);
    upload.set(image.data);
  } else {
    const uploadBuffer = new ArrayBuffer(bytesPerRow * height);
    upload = new Uint8Array(uploadBuffer);
    for (let y = 0; y < height; y += 1) {
      const srcStart = y * rowBytes;
      const dstStart = y * bytesPerRow;
      upload.set(image.data.subarray(srcStart, srcStart + rowBytes), dstStart);
    }
  }

  device.queue.writeTexture(
    { texture },
    upload,
    { bytesPerRow, rowsPerImage: height },
    { width, height }
  );
  return true;
}

export function resolveTransformSourceView(args: {
  device: GPUDevice;
  layerFormat: GPUTextureFormat;
  transform: GpuTransformRenderParams;
  transformSourceTextures: TransformSourceTextureCache;
}): GPUTextureView | null {
  const { device, layerFormat, transform, transformSourceTextures } = args;
  if (transform.ownedGpuSource) {
    const entry = transformSourceTextures.get(transform.sourceId),
      b = transform.sourceBounds;
    if (
      !entry ||
      !b ||
      entry.layerId !== transform.layerId ||
      entry.width !== b.right - b.left ||
      entry.height !== b.bottom - b.top
    )
      throw new Error('Missing GPU transform source');
    return entry.view;
  }
  const sourceCanvas = transform.sourceCanvas;
  if (!sourceCanvas || sourceCanvas.width <= 0 || sourceCanvas.height <= 0) {
    return null;
  }

  const cached = transformSourceTextures.get(transform.sourceId);
  if (cached && cached.width === sourceCanvas.width && cached.height === sourceCanvas.height) {
    return cached.view;
  }

  if (cached) {
    deferGpuResourceDestroy(device, cached.texture);
    transformSourceTextures.delete(transform.sourceId);
  }

  const texture = device.createTexture({
    label: `Transform Source ${transform.sourceId}`,
    size: [sourceCanvas.width, sourceCanvas.height],
    format: layerFormat,
    usage:
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_SRC |
      GPUTextureUsage.COPY_DST |
      GPUTextureUsage.RENDER_ATTACHMENT,
  });

  if (!uploadCanvasToTexture({ device, texture, canvas: sourceCanvas })) {
    texture.destroy();
    return null;
  }

  const view = texture.createView();
  transformSourceTextures.set(transform.sourceId, {
    texture,
    view,
    width: sourceCanvas.width,
    height: sourceCanvas.height,
  });
  return view;
}

export function resolveTransformCellDrawRegion(args: {
  tileRect: TileRect;
  baseDrawRegion?: TileDrawRegion;
  destinationQuad: readonly [number, number, number, number, number, number, number, number];
}): TileDrawRegion | null {
  const { tileRect, baseDrawRegion, destinationQuad } = args;
  const { minX, maxX, minY, maxY } = getQuadBounds(destinationQuad);

  let left = Math.floor(minX - TRANSFORM_CELL_EPSILON) - tileRect.originX;
  let top = Math.floor(minY - TRANSFORM_CELL_EPSILON) - tileRect.originY;
  let right = Math.ceil(maxX + TRANSFORM_CELL_EPSILON) - tileRect.originX;
  let bottom = Math.ceil(maxY + TRANSFORM_CELL_EPSILON) - tileRect.originY;

  left = Math.max(0, left);
  top = Math.max(0, top);
  right = Math.min(tileRect.width, right);
  bottom = Math.min(tileRect.height, bottom);

  if (baseDrawRegion) {
    left = Math.max(left, baseDrawRegion.x);
    top = Math.max(top, baseDrawRegion.y);
    right = Math.min(right, baseDrawRegion.x + baseDrawRegion.width);
    bottom = Math.min(bottom, baseDrawRegion.y + baseDrawRegion.height);
  }

  if (right <= left || bottom <= top) {
    return null;
  }

  return {
    x: left,
    y: top,
    width: right - left,
    height: bottom - top,
  };
}

function requireCanvasSourceBoundsForHole(transform: GpuTransformRenderParams): void {
  if (!transform.moveSourceSelectionAndHole || transform.sourceBoundsSpace === 'canvas') return;
  throw new Error('moveSourceSelectionAndHole requires canvas-space sourceBounds');
}
export interface TransformCompositePipelines {
  composite: GPURenderPipeline;
  cellSample: GPURenderPipeline;
  cellComposite: GPURenderPipeline;
}

export function createTransformCompositePipelines(args: {
  device: GPUDevice;
  shaderModule: GPUShaderModule;
  bindGroupLayout: GPUBindGroupLayout;
  layerFormat: GPUTextureFormat;
}): TransformCompositePipelines {
  const { device, shaderModule, bindGroupLayout, layerFormat } = args;
  const layout = device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] });
  return {
    composite: device.createRenderPipeline({
      label: 'Tile Transform Composite Pipeline',
      layout,
      vertex: { module: shaderModule, entryPoint: 'vs_main' },
      fragment: {
        module: shaderModule,
        entryPoint: 'fs_main',
        targets: [{ format: layerFormat }],
      },
      primitive: { topology: 'triangle-list' },
    }),
    cellSample: device.createRenderPipeline({
      label: 'Tile Transform Cell Sample Pipeline',
      layout,
      vertex: { module: shaderModule, entryPoint: 'vs_main' },
      fragment: {
        module: shaderModule,
        entryPoint: 'fs_sample_only',
        targets: [
          {
            format: layerFormat,
            blend: {
              color: {
                srcFactor: 'one',
                dstFactor: 'one-minus-src-alpha',
                operation: 'add',
              },
              alpha: {
                srcFactor: 'one',
                dstFactor: 'one-minus-src-alpha',
                operation: 'add',
              },
            },
          },
        ],
      },
      primitive: { topology: 'triangle-list' },
    }),
    cellComposite: device.createRenderPipeline({
      label: 'Tile Transform Cell Composite Pipeline',
      layout,
      vertex: { module: shaderModule, entryPoint: 'vs_main' },
      fragment: {
        module: shaderModule,
        entryPoint: 'fs_composite_cells',
        targets: [{ format: layerFormat }],
      },
      primitive: { topology: 'triangle-list' },
    }),
  };
}

export function bucketTransformCellsByTiles(args: {
  transform: GpuTransformRenderParams;
  tiles: readonly TileCoord[];
  tileSize: number;
}): Map<string, GpuTransformCell[]> {
  const { transform, tiles, tileSize } = args;
  requireCanvasSourceBoundsForHole(transform);
  const buckets = new Map<string, GpuTransformCell[]>();
  if (tiles.length <= 0) {
    return buckets;
  }

  if (transform.mesh) {
    const b = transform.mesh.bounds;
    const coverage: GpuTransformCell = {
      row: 0,
      col: 0,
      inverseMatrix: IDENTITY_TRANSFORM_MATRIX,
      destinationQuad: [b.left, b.top, b.right, b.top, b.right, b.bottom, b.left, b.bottom],
    };
    for (const tile of tiles) {
      const x = tile.x * tileSize,
        y = tile.y * tileSize;
      if (
        [b, transform.sourceBounds].some(
          (r) => r && x < r.right && y < r.bottom && x + tileSize > r.left && y + tileSize > r.top
        )
      )
        buckets.set(tile.x + '_' + tile.y, [coverage]);
    }
    return buckets;
  }
  let minTileX = Number.POSITIVE_INFINITY;
  let minTileY = Number.POSITIVE_INFINITY;
  let maxTileX = Number.NEGATIVE_INFINITY;
  let maxTileY = Number.NEGATIVE_INFINITY;
  for (const tile of tiles) {
    minTileX = Math.min(minTileX, tile.x);
    minTileY = Math.min(minTileY, tile.y);
    maxTileX = Math.max(maxTileX, tile.x);
    maxTileY = Math.max(maxTileY, tile.y);
  }

  if (
    !Number.isFinite(minTileX) ||
    !Number.isFinite(minTileY) ||
    !Number.isFinite(maxTileX) ||
    !Number.isFinite(maxTileY)
  ) {
    return buckets;
  }

  for (const cell of getTransformCells({ transform })) {
    const destinationBounds = getQuadBounds(cell.destinationQuad);
    const sourceBounds =
      transform.moveSourceSelectionAndHole && !transform.ownedGpuSource
        ? transform.sourceBounds
        : null;
    const minX = sourceBounds
      ? Math.min(destinationBounds.minX, sourceBounds.left)
      : destinationBounds.minX;
    const maxX = sourceBounds
      ? Math.max(destinationBounds.maxX, sourceBounds.right)
      : destinationBounds.maxX;
    const minY = sourceBounds
      ? Math.min(destinationBounds.minY, sourceBounds.top)
      : destinationBounds.minY;
    const maxY = sourceBounds
      ? Math.max(destinationBounds.maxY, sourceBounds.bottom)
      : destinationBounds.maxY;

    let startTileX = Math.floor((minX - TRANSFORM_CELL_EPSILON) / tileSize);
    let endTileXExclusive = Math.ceil((maxX + TRANSFORM_CELL_EPSILON) / tileSize);
    let startTileY = Math.floor((minY - TRANSFORM_CELL_EPSILON) / tileSize);
    let endTileYExclusive = Math.ceil((maxY + TRANSFORM_CELL_EPSILON) / tileSize);

    startTileX = Math.max(minTileX, startTileX);
    startTileY = Math.max(minTileY, startTileY);
    endTileXExclusive = Math.min(maxTileX + 1, endTileXExclusive);
    endTileYExclusive = Math.min(maxTileY + 1, endTileYExclusive);

    if (endTileXExclusive <= startTileX || endTileYExclusive <= startTileY) {
      continue;
    }

    for (let tileY = startTileY; tileY < endTileYExclusive; tileY += 1) {
      for (let tileX = startTileX; tileX < endTileXExclusive; tileX += 1) {
        const key = `${tileX}_${tileY}`;
        let bucket = buckets.get(key);
        if (!bucket) {
          bucket = [];
          buckets.set(key, bucket);
        }
        bucket.push(cell);
      }
    }
  }

  const source = transform.sourceBounds;
  if (transform.ownedGpuSource && source && transform.cells[0]) {
    for (const { x, y } of tiles) {
      if (
        x * tileSize >= source.right ||
        y * tileSize >= source.bottom ||
        (x + 1) * tileSize <= source.left ||
        (y + 1) * tileSize <= source.top
      )
        continue;
      const key = x + '_' + y;
      if (!buckets.has(key)) buckets.set(key, [transform.cells[0]]);
    }
  }
  return buckets;
}

export function renderTransformCompositePass(args: {
  device: GPUDevice;
  width: number;
  height: number;
  tileSize: number;
  transformUniformByteSize: number;
  transformBindGroupLayout: GPUBindGroupLayout;
  transformUniformBuffer: GPUBuffer;
  transformPipeline: GPURenderPipeline;
  transformCellSamplePipeline: GPURenderPipeline;
  transformCellCompositePipeline: GPURenderPipeline;
  transformCellPingTexture: GPUTexture;
  transformCellPingView: GPUTextureView;
  writeTransformUniforms: (args: readonly TransformUniformWriteArgs[]) => readonly number[];
  encoder: GPUCommandEncoder;
  targetTexture: GPUTexture;
  targetView: GPUTextureView;
  tileView: GPUTextureView;
  sourceView: GPUTextureView;
  selectionView: GPUTextureView;
  selectionOriginX?: number;
  selectionOriginY?: number;
  selectionMode?: number;
  selectionExtentPacked?: number;
  tileRect: TileRect;
  drawRegion?: TileDrawRegion;
  transform: GpuTransformRenderParams;
  candidateCells?: readonly GpuTransformCell[];
  loadExistingTarget?: boolean;
}): boolean {
  const {
    device,
    width,
    height,
    transformUniformByteSize,
    transformBindGroupLayout,
    transformUniformBuffer,
    transformPipeline,
    transformCellSamplePipeline,
    transformCellCompositePipeline,
    transformCellPingView,
    writeTransformUniforms,
    encoder,
    targetView,
    tileView,
    sourceView,
    selectionView,
    selectionOriginX = 0,
    selectionOriginY = 0,
    selectionMode = 0,
    selectionExtentPacked = 0,
    tileRect,
    drawRegion,
    transform,
    candidateCells,
    loadExistingTarget,
  } = args;

  requireCanvasSourceBoundsForHole(transform);
  if (candidateCells && candidateCells.length <= 0) {
    return false;
  }

  const cellRenderQueue: Array<{
    cell: GpuTransformCell;
    viewport: TileDrawRegion;
  }> = [];
  for (const cell of getTransformCells({ transform, candidateCells })) {
    const needsHole = transform.moveSourceSelectionAndHole && transform.sourceBounds;
    let drawQuad = cell.destinationQuad;
    if (needsHole && (!transform.ownedGpuSource || cellRenderQueue.length === 0)) {
      const dst = getQuadBounds(drawQuad);
      const left = Math.min(dst.minX, needsHole.left),
        top = Math.min(dst.minY, needsHole.top);
      const right = Math.max(dst.maxX, needsHole.right),
        bottom = Math.max(dst.maxY, needsHole.bottom);
      drawQuad = [left, top, right, top, right, bottom, left, bottom];
    }
    const viewport = resolveTransformCellDrawRegion({
      tileRect,
      baseDrawRegion: drawRegion,
      destinationQuad: drawQuad,
    });
    if (!viewport) {
      continue;
    }
    cellRenderQueue.push({ cell, viewport });
  }

  if (cellRenderQueue.length <= 0) {
    return false;
  }

  const uniformOffsets = writeTransformUniforms(
    cellRenderQueue.map(({ cell }) => ({
      canvasWidth: width,
      canvasHeight: height,
      tileOriginX: tileRect.originX,
      tileOriginY: tileRect.originY,
      sourceTextureOrigin: transform.sourceTextureOrigin ?? [0, 0],
      sourceBounds: transform.sourceBounds,
      sourceEdgePaddingPx: transform.sourceEdgePaddingPx,
      clampSourceSamplingToBounds: transform.clampSourceSamplingToBounds,
      ownedGpuSource: transform.ownedGpuSource,
      useSelectionMask: transform.useSelectionMask,
      moveSourceSelectionAndHole: transform.moveSourceSelectionAndHole ?? false,
      sampleSelectionMaskAtSource: transform.sampleSelectionMaskAtSource ?? false,
      skipDestinationPaste: transform.skipDestinationPaste ?? false,
      inverseMatrix: cell.inverseMatrix,
      destinationQuad: cell.destinationQuad,
      quality: transform.quality,
      clipToCell: true,
      selectionOriginX,
      selectionOriginY,
      selectionMode,
      selectionExtentPacked,
    }))
  );
  if (uniformOffsets.length !== cellRenderQueue.length) {
    throw new Error('Transform uniform batch size does not match render cell count');
  }

  const createBindGroup = (baseView: GPUTextureView, transformedSourceView: GPUTextureView) =>
    device.createBindGroup({
      layout: transformBindGroupLayout,
      entries: [
        {
          binding: 0,
          resource: {
            buffer: transformUniformBuffer,
            size: transformUniformByteSize,
          },
        },
        { binding: 1, resource: baseView },
        { binding: 2, resource: transformedSourceView },
        { binding: 3, resource: selectionView },
      ],
    });

  if (cellRenderQueue.length === 1 && !transform.mesh) {
    const entry = cellRenderQueue[0];
    const uniformOffset = uniformOffsets[0];
    if (!entry || uniformOffset === undefined) return false;
    const bindGroup = createBindGroup(tileView, sourceView);
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: targetView,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: loadExistingTarget ? 'load' : 'clear',
          storeOp: 'store',
        },
      ],
    });
    pass.setPipeline(transformPipeline);
    pass.setBindGroup(0, bindGroup, [uniformOffset]);
    pass.setViewport(
      entry.viewport.x,
      entry.viewport.y,
      entry.viewport.width,
      entry.viewport.height,
      0,
      1
    );
    pass.setScissorRect(
      entry.viewport.x,
      entry.viewport.y,
      entry.viewport.width,
      entry.viewport.height
    );
    pass.draw(3, 1, 0, 0);
    pass.end();
    return true;
  }

  const sampleBindGroup = createBindGroup(tileView, sourceView);
  const samplePass = encoder.beginRenderPass({
    colorAttachments: [
      {
        view: transformCellPingView,
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
        loadOp: 'clear',
        storeOp: 'store',
      },
    ],
  });
  if (transform.mesh) {
    if (!transform.skipDestinationPaste)
      drawWarpMesh(
        device,
        transformBindGroupLayout,
        args.transformCellPingTexture,
        samplePass,
        transform.mesh,
        tileRect,
        cellRenderQueue[0]!.viewport,
        sampleBindGroup,
        uniformOffsets[0]!
      );
  } else {
    samplePass.setPipeline(transformCellSamplePipeline);
    for (let i = 0; i < cellRenderQueue.length; i += 1) {
      const entry = cellRenderQueue[i];
      const uniformOffset = uniformOffsets[i];
      if (!entry || uniformOffset === undefined) continue;
      samplePass.setBindGroup(0, sampleBindGroup, [uniformOffset]);
      samplePass.setViewport(
        entry.viewport.x,
        entry.viewport.y,
        entry.viewport.width,
        entry.viewport.height,
        0,
        1
      );
      samplePass.setScissorRect(
        entry.viewport.x,
        entry.viewport.y,
        entry.viewport.width,
        entry.viewport.height
      );
      samplePass.draw(3, 1, 0, 0);
    }
  }
  samplePass.end();

  const compositeViewport = cellRenderQueue.reduce<TileDrawRegion | null>((acc, entry) => {
    if (!acc) return { ...entry.viewport };
    const left = Math.min(acc.x, entry.viewport.x);
    const top = Math.min(acc.y, entry.viewport.y);
    const right = Math.max(acc.x + acc.width, entry.viewport.x + entry.viewport.width);
    const bottom = Math.max(acc.y + acc.height, entry.viewport.y + entry.viewport.height);
    return { x: left, y: top, width: right - left, height: bottom - top };
  }, null);
  const firstUniformOffset = uniformOffsets[0];
  if (!compositeViewport || firstUniformOffset === undefined) return false;

  const compositeBindGroup = createBindGroup(tileView, transformCellPingView);
  const compositePass = encoder.beginRenderPass({
    colorAttachments: [
      {
        view: targetView,
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
        loadOp: loadExistingTarget ? 'load' : 'clear',
        storeOp: 'store',
      },
    ],
  });
  compositePass.setPipeline(transformCellCompositePipeline);
  compositePass.setBindGroup(0, compositeBindGroup, [firstUniformOffset]);
  compositePass.setViewport(
    compositeViewport.x,
    compositeViewport.y,
    compositeViewport.width,
    compositeViewport.height,
    0,
    1
  );
  compositePass.setScissorRect(
    compositeViewport.x,
    compositeViewport.y,
    compositeViewport.width,
    compositeViewport.height
  );
  compositePass.draw(3, 1, 0, 0);
  compositePass.end();

  return true;
}

export function transformSelectionMaskByCells(params: {
  selectionMask: ImageData;
  transform: GpuTransformRenderParams;
}): ImageData {
  const { selectionMask, transform } = params;
  const { width, height } = selectionMask;
  const sourceBounds = transform.sourceBounds;
  if (!sourceBounds || !transform.cells.length) throw new Error('Missing transform geometry');
  const bounds = transformMaskRegion(transform, width, height);
  const { x: left, y: top } = bounds;
  const right = left + bounds.width,
    bottom = top + bounds.height;
  const plane = new Uint8Array(bounds.width * bounds.height);
  const compact = getCompactSelectionMaskFromImageData(selectionMask);
  const region = compact?.bounds;
  const data = compact?.alpha;
  const solid = compact?.isFullCanvasSolid || (region && data && data.every((a) => a === 255));
  const endX = region ? region.x + region.width - 1 : 0;
  const endY = region ? region.y + region.height - 1 : 0;
  for (const cell of transform.cells) {
    const quad = cell.destinationQuad;
    const minX = Math.min(quad[0] ?? 0, quad[2] ?? 0, quad[4] ?? 0, quad[6] ?? 0);
    const maxX = Math.max(quad[0] ?? 0, quad[2] ?? 0, quad[4] ?? 0, quad[6] ?? 0);
    const minY = Math.min(quad[1] ?? 0, quad[3] ?? 0, quad[5] ?? 0, quad[7] ?? 0);
    const maxY = Math.max(quad[1] ?? 0, quad[3] ?? 0, quad[5] ?? 0, quad[7] ?? 0);
    const cellLeft = Math.max(left, Math.floor(minX));
    const cellTop = Math.max(top, Math.floor(minY));
    const cellRight = Math.min(right - 1, Math.ceil(maxX));
    const cellBottom = Math.min(bottom - 1, Math.ceil(maxY));
    if (cellRight < cellLeft || cellBottom < cellTop) continue;

    for (let y = cellTop; y <= cellBottom; y += 1) {
      for (let x = cellLeft; x <= cellRight; x += 1) {
        if (!pointInQuad(x, y, quad)) continue;
        const projected = projectPointByHomography(cell.inverseMatrix, x, y);
        if (!projected) continue;
        if (
          projected.x < sourceBounds.left ||
          projected.y < sourceBounds.top ||
          projected.x >= sourceBounds.right ||
          projected.y >= sourceBounds.bottom
        ) {
          continue;
        }
        let alpha: number;
        const px = projected.x,
          py = projected.y;
        if (region && data && px >= region.x && py >= region.y && px < endX && py < endY) {
          if (solid) alpha = 255;
          else {
            const x0 = Math.floor(px),
              y0 = Math.floor(py);
            const i = (y0 - region.y) * region.width + x0 - region.x;
            const j = i + region.width;
            const upper = data[i]! + (data[i + 1]! - data[i]!) * (px - x0);
            const lower = data[j]! + (data[j + 1]! - data[j]!) * (px - x0);
            alpha = upper + (lower - upper) * (py - y0);
          }
        } else alpha = sampleBilinearMaskAlpha(selectionMask, px, py);
        if (alpha <= 0) continue;
        const index = (y - top) * bounds.width + x - left;
        plane[index] = Math.max(plane[index]!, Math.round(Math.min(255, alpha)));
      }
    }
  }
  return createLazySelectionImageData(
    trimCompactAlpha(createCompactSelectionMask(width, height, bounds, plane))
  );
}

interface TransformRenderer {
  device: GPUDevice;
  transformSourceTextures: TransformSourceTextureCache;
  generation: number;
  captureLayerTransformSource: (args: CaptureLayerTransformSourceParams) => boolean;
  releaseTransformSources: (ids: string[]) => void;
}
export function ensureTransformSource(
  renderer: TransformRenderer,
  transform: GpuTransformRenderParams
): boolean {
  const bounds = transform.sourceBounds;
  if (!bounds) return false;
  const { sourceId, layerId } = transform;
  const width = bounds.right - bounds.left,
    height = bounds.bottom - bounds.top;
  const limit = renderer.device.limits.maxTextureDimension2D;
  if (width > limit || height > limit || width * height * 4 > renderer.device.limits.maxBufferSize)
    return false;
  const previous = renderer.transformSourceTextures.get(sourceId);
  if (previous)
    return (
      previous.width === width &&
      previous.height === height &&
      previous.layerId === layerId &&
      previous.version === renderer.generation
    );
  if (!renderer.captureLayerTransformSource({ sourceId, layerId, bounds })) {
    renderer.releaseTransformSources([sourceId]);
    return false;
  }
  const entry = renderer.transformSourceTextures.get(sourceId)!;
  entry.version = renderer.generation;
  entry.layerId = layerId;
  return true;
}
export function estimateTransformUniformSlotsForTiles(
  tileCount: number,
  transform: GpuTransformRenderParams
): number {
  const normalizedTileCount = Math.max(1, tileCount);
  const perTilePassCount = Math.max(1, transform.cells.length);
  return normalizedTileCount * perTilePassCount;
}

export function transformMaskRegion(
  transform: GpuTransformRenderParams,
  width: number,
  height: number
) {
  let left = width,
    top = height,
    right = 0,
    bottom = 0;
  for (const { destinationQuad: q, inverseMatrix } of transform.cells) {
    if (!q.every(Number.isFinite) || !inverseMatrix.every(Number.isFinite))
      throw new Error('Invalid transform geometry');
    for (let i = 0; i < 8; i += 2) {
      left = Math.min(left, Math.floor(q[i]!));
      top = Math.min(top, Math.floor(q[i + 1]!));
      right = Math.max(right, Math.ceil(q[i]!) + 1);
      bottom = Math.max(bottom, Math.ceil(q[i + 1]!) + 1);
    }
  }
  const dirty = transform.dirtyRect;
  left = Math.max(0, left, Math.floor(dirty?.left ?? 0));
  top = Math.max(0, top, Math.floor(dirty?.top ?? 0));
  right = Math.min(width, right, Math.ceil(dirty?.right ?? width));
  bottom = Math.min(height, bottom, Math.ceil(dirty?.bottom ?? height));
  const bounds = {
    x: left,
    y: top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
  return bounds;
}
