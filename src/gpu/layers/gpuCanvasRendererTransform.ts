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
  const sourceCanvas = transform.sourceCanvas;
  if (!sourceCanvas || sourceCanvas.width <= 0 || sourceCanvas.height <= 0) {
    return null;
  }

  const cached = transformSourceTextures.get(transform.sourceId);
  if (cached && cached.width === sourceCanvas.width && cached.height === sourceCanvas.height) {
    return cached.view;
  }

  if (cached) {
    cached.texture.destroy();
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
    const sourceBounds = transform.moveSourceSelectionAndHole ? transform.sourceBounds : null;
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
    const drawQuad =
      transform.moveSourceSelectionAndHole && transform.sourceBounds
        ? ([
            Math.min(cell.destinationQuad[0], transform.sourceBounds.left),
            Math.min(cell.destinationQuad[1], transform.sourceBounds.top),
            Math.max(cell.destinationQuad[2], transform.sourceBounds.right),
            Math.min(cell.destinationQuad[3], transform.sourceBounds.top),
            Math.max(cell.destinationQuad[4], transform.sourceBounds.right),
            Math.max(cell.destinationQuad[5], transform.sourceBounds.bottom),
            Math.min(cell.destinationQuad[6], transform.sourceBounds.left),
            Math.max(cell.destinationQuad[7], transform.sourceBounds.bottom),
          ] as const)
        : cell.destinationQuad;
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

  if (cellRenderQueue.length === 1) {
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
  const output = new ImageData(selectionMask.width, selectionMask.height);
  const sourceBounds = transform.sourceBounds;
  if (!sourceBounds || transform.cells.length <= 0) {
    return output;
  }

  const dirtyRect = transform.dirtyRect ?? {
    left: 0,
    top: 0,
    right: output.width,
    bottom: output.height,
  };
  const left = Math.max(0, Math.floor(dirtyRect.left));
  const top = Math.max(0, Math.floor(dirtyRect.top));
  const right = Math.min(output.width, Math.ceil(dirtyRect.right));
  const bottom = Math.min(output.height, Math.ceil(dirtyRect.bottom));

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
        const alpha = sampleBilinearMaskAlpha(selectionMask, projected.x, projected.y);
        if (alpha <= 0) continue;
        const outIndex = (y * output.width + x) * 4;
        const existingAlpha = output.data[outIndex + 3] ?? 0;
        const nextAlpha = Math.max(existingAlpha, Math.round(Math.max(0, Math.min(255, alpha))));
        output.data[outIndex] = 0;
        output.data[outIndex + 1] = 0;
        output.data[outIndex + 2] = 0;
        output.data[outIndex + 3] = nextAlpha;
      }
    }
  }
  return output;
}
