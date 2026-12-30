/**
 * computeDabTileBinning - 128x128 tile-based dab culling for planar compute brush passes.
 *
 * When a batch spans a large bounding box (> 256x256 px) with > 8 dabs, partitions
 * the batch bbox into a 128x128 tile grid (exact multiple of 8x8 workgroups) and builds
 * compact, strictly chronologically ordered per-tile dab index lists.
 */

import type { BoundingBox, DabInstanceData, TextureDabInstanceData } from '../types';
import { calculateEffectiveRadius } from '../types';
import { deferGpuResourceDestroy } from '../utils/deferGpuResourceDestroy';
import { safeWriteBuffer } from '../utils/safeGpuUpload';
import { computeTextureDabHalfDims } from './textureDabPacker';

export const COMPUTE_DAB_TILE_SIZE = 128;
export const TILE_BINNING_MIN_DABS = 9; // dabs.length > 8
export const TILE_BINNING_MIN_BBOX_PIXELS = 256 * 256;
export const MAX_PIXELS_PER_COMPUTE_CHUNK = 2_000_000;

// Exact multiple of 128 (11 * 128 = 1408, 1408^2 = 1,982,464 <= 2,000,000) so no
// 8x8 workgroup in any dispatch chunk can ever straddle a 128x128 bin boundary.
export const COMPUTE_DISPATCH_CHUNK_SIZE =
  Math.floor(Math.sqrt(MAX_PIXELS_PER_COMPUTE_CHUNK) / COMPUTE_DAB_TILE_SIZE) *
  COMPUTE_DAB_TILE_SIZE;

const DAB_AABB_SAFETY_PAD_PX = 2.0;
const INITIAL_TILE_META_CAPACITY_BINS = 4096;
const INITIAL_TILE_INDEX_CAPACITY = 65536;

export interface DabTightAabb {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  tip?: { x: number; y: number; cos: number; sin: number; halfWidth: number; halfHeight: number };
}

export interface DabTileBinBuildResult {
  gridCols: number;
  gridRows: number;
  tileCount: number;
  totalIndices: number;
  emptyTileCount: number;
  /** Packed single-buffer layout: [meta (tileCount * 2 u32s), dabIndices (totalIndices u32s)] */
  packedWordCount: number;
  packedData: Uint32Array;
  tileMeta: Uint32Array;
  tileDabIndices: Uint32Array;
}

export interface PreparedTileBinning {
  enabled: boolean;
  binOriginX: number;
  binOriginY: number;
  gridCols: number;
  gridRows: number;
  buffersRecreated: boolean;
  hasDabsInRegion?: (x: number, y: number, width: number, height: number) => boolean;
}

export function alignBboxOriginToBinGrid(bbox: BoundingBox): BoundingBox {
  if (bbox.width <= 0 || bbox.height <= 0) {
    return bbox;
  }
  const alignedX = Math.floor(bbox.x / COMPUTE_DAB_TILE_SIZE) * COMPUTE_DAB_TILE_SIZE;
  const alignedY = Math.floor(bbox.y / COMPUTE_DAB_TILE_SIZE) * COMPUTE_DAB_TILE_SIZE;
  const right = bbox.x + bbox.width;
  const bottom = bbox.y + bbox.height;
  return {
    x: alignedX,
    y: alignedY,
    width: Math.max(0, right - alignedX),
    height: Math.max(0, bottom - alignedY),
  };
}

export function shouldEnableComputeTileBinning(bbox: BoundingBox, dabCount: number): boolean {
  return (
    dabCount >= TILE_BINNING_MIN_DABS && bbox.width * bbox.height > TILE_BINNING_MIN_BBOX_PIXELS
  );
}

/**
 * Split a batch bbox into dispatch chunks aligned to COMPUTE_DISPATCH_CHUNK_SIZE (1408px),
 * guaranteeing chunk offsets relative to batchBbox are exact multiples of 128px.
 */
export function buildComputeDispatchChunks(bbox: BoundingBox): BoundingBox[] {
  if (bbox.width <= 0 || bbox.height <= 0) {
    return [];
  }
  if (bbox.width * bbox.height <= MAX_PIXELS_PER_COMPUTE_CHUNK) {
    return [bbox];
  }

  const chunkSize = Math.max(COMPUTE_DAB_TILE_SIZE, COMPUTE_DISPATCH_CHUNK_SIZE);
  const chunks: BoundingBox[] = [];
  const maxX = bbox.x + bbox.width;
  const maxY = bbox.y + bbox.height;

  for (let y = bbox.y; y < maxY; y += chunkSize) {
    const height = Math.min(chunkSize, maxY - y);
    for (let x = bbox.x; x < maxX; x += chunkSize) {
      const width = Math.min(chunkSize, maxX - x);
      if (width > 0 && height > 0) {
        chunks.push({ x, y, width, height });
      }
    }
  }
  return chunks;
}

/**
 * Exact tight AABB for a rotated parametric elliptical dab.
 * Semi-axes: hw = effectiveRadius, hh = effectiveRadius * roundness.
 * Rotated ellipse AABB half-extents:
 *   halfX = sqrt((hw*cos)^2 + (hh*sin)^2)
 *   halfY = sqrt((hw*sin)^2 + (hh*cos)^2)
 */
export function computeParametricDabTightAabb(dab: DabInstanceData): DabTightAabb {
  const effectiveRadius = calculateEffectiveRadius(dab.size, dab.hardness);
  const roundness = Math.max(0.01, Math.min(1.0, dab.roundness));
  const hw = effectiveRadius;
  const hh = effectiveRadius * roundness;
  const cos = dab.angleCos;
  const sin = dab.angleSin;

  const halfX = Math.hypot(hw * cos, hh * sin) + DAB_AABB_SAFETY_PAD_PX;
  const halfY = Math.hypot(hw * sin, hh * cos) + DAB_AABB_SAFETY_PAD_PX;

  return {
    minX: dab.x - halfX,
    minY: dab.y - halfY,
    maxX: dab.x + halfX,
    maxY: dab.y + halfY,
  };
}

/**
 * Exact tight AABB for a rotated rectangular texture dab (with small-brush Gaussian fallback).
 * Rotated rectangle AABB half-extents:
 *   halfX = |hw*cos| + |hh*sin|
 *   halfY = |hw*sin| + |hh*cos|
 * Strictly encloses all 4 rotated corners (never clips 45-degree square ABR tips) while
 * remaining much tighter than the circumscribed circle for flat or axis-aligned tips.
 */
export function computeTextureDabTightAabb(
  dab: TextureDabInstanceData,
  minDiameter: number = 0
): DabTightAabb {
  const dims = computeTextureDabHalfDims(
    dab.size,
    dab.roundness,
    dab.texWidth,
    dab.texHeight,
    minDiameter
  );
  const cos = Math.cos(dab.angle);
  const sin = Math.sin(dab.angle);

  let halfX = Math.abs(dims.halfWidth * cos) + Math.abs(dims.halfHeight * sin);
  let halfY = Math.abs(dims.halfWidth * sin) + Math.abs(dims.halfHeight * cos);

  // Small texture brushes (radius < 3px) blend in a Gaussian spot culled by effectiveRadius + 1
  if (dab.size * 0.5 < 3.0) {
    halfX = Math.max(halfX, dims.effectiveRadius + 1.0);
    halfY = Math.max(halfY, dims.effectiveRadius + 1.0);
  }

  halfX += DAB_AABB_SAFETY_PAD_PX;
  halfY += DAB_AABB_SAFETY_PAD_PX;

  const bounds: DabTightAabb = {
    minX: dab.x - halfX,
    minY: dab.y - halfY,
    maxX: dab.x + halfX,
    maxY: dab.y + halfY,
  };
  // Keep the two tip axes for rejecting empty corners of large rotated stamps.
  if (dab.size >= 512 && Math.abs(cos * sin) > 0.001) {
    bounds.tip = {
      x: dab.x,
      y: dab.y,
      cos,
      sin,
      halfWidth: dims.halfWidth + DAB_AABB_SAFETY_PAD_PX,
      halfHeight: dims.halfHeight + DAB_AABB_SAFETY_PAD_PX,
    };
  }
  return bounds;
}

interface TileBinScratch {
  dabRanges: Int32Array;
  tileCounts: Uint32Array;
  tileCursors: Uint32Array;
  packedData: Uint32Array;
}

/**
 * Partition dabs into 128x128 tiles over bbox using two-pass prefix sum.
 * Packs [tileMeta (tileCount * 2 u32s), tileDabIndices (totalIndices u32s)] into
 * a single contiguous Uint32Array so GPU upload requires only 1 queue.writeBuffer call.
 * Meta offsets are absolute word indices into packedData; preserves strict ascending
 * chronological dab index order in every tile.
 */
export function buildDabTileBins(
  bbox: BoundingBox,
  dabBounds: readonly DabTightAabb[],
  scratch?: TileBinScratch
): DabTileBinBuildResult {
  const gridCols = Math.max(1, Math.ceil(bbox.width / COMPUTE_DAB_TILE_SIZE));
  const gridRows = Math.max(1, Math.ceil(bbox.height / COMPUTE_DAB_TILE_SIZE));
  const tileCount = gridCols * gridRows;
  const dabCount = dabBounds.length;

  const dabRanges =
    scratch && scratch.dabRanges.length >= dabCount * 4
      ? scratch.dabRanges
      : new Int32Array(Math.max(512, dabCount * 4));
  const tileCounts =
    scratch && scratch.tileCounts.length >= tileCount
      ? scratch.tileCounts
      : new Uint32Array(Math.max(INITIAL_TILE_META_CAPACITY_BINS, tileCount));
  const tileCursors =
    scratch && scratch.tileCursors.length >= tileCount
      ? scratch.tileCursors
      : new Uint32Array(Math.max(INITIAL_TILE_META_CAPACITY_BINS, tileCount));

  tileCounts.fill(0, 0, tileCount);

  const originX = bbox.x;
  const originY = bbox.y;
  const maxCol = gridCols - 1;
  const maxRow = gridRows - 1;

  // Pass 1: compute covered tile range per dab and count entries per tile
  let totalIndices = 0;
  for (let d = 0; d < dabCount; d += 1) {
    const aabb = dabBounds[d]!;
    const tx0 = Math.max(0, Math.floor((aabb.minX - originX) / COMPUTE_DAB_TILE_SIZE));
    const ty0 = Math.max(0, Math.floor((aabb.minY - originY) / COMPUTE_DAB_TILE_SIZE));
    const tx1 = Math.min(maxCol, Math.floor((aabb.maxX - originX) / COMPUTE_DAB_TILE_SIZE));
    const ty1 = Math.min(maxRow, Math.floor((aabb.maxY - originY) / COMPUTE_DAB_TILE_SIZE));

    const rOff = d * 4;
    if (tx1 < tx0 || ty1 < ty0) {
      dabRanges[rOff + 0] = 1;
      dabRanges[rOff + 1] = 0;
      dabRanges[rOff + 2] = 1;
      dabRanges[rOff + 3] = 0;
      continue;
    }

    dabRanges[rOff + 0] = tx0;
    dabRanges[rOff + 1] = tx1;
    dabRanges[rOff + 2] = ty0;
    dabRanges[rOff + 3] = ty1;

    for (let ty = ty0; ty <= ty1; ty += 1) {
      const rowBase = ty * gridCols;
      for (let tx = tx0; tx <= tx1; tx += 1) {
        tileCounts[rowBase + tx] = (tileCounts[rowBase + tx] ?? 0) + 1;
        totalIndices += 1;
      }
    }
  }

  const metaWords = tileCount * 2;
  const packedWordCount = Math.max(2, metaWords + totalIndices);
  const packedData =
    scratch && scratch.packedData.length >= packedWordCount
      ? scratch.packedData
      : new Uint32Array(
          Math.max(
            INITIAL_TILE_META_CAPACITY_BINS * 2 + INITIAL_TILE_INDEX_CAPACITY,
            packedWordCount
          )
        );

  // Prefix sum -> [absoluteIndexOffset, count] pairs at packedData[0 .. metaWords - 1]
  let runningOffset = metaWords;
  let emptyTileCount = 0;
  for (let i = 0; i < tileCount; i += 1) {
    const count = tileCounts[i] ?? 0;
    if (count === 0) {
      emptyTileCount += 1;
    }
    packedData[i * 2] = runningOffset;
    packedData[i * 2 + 1] = count;
    tileCursors[i] = runningOffset;
    runningOffset += count;
  }

  // Pass 2: scatter dab indices in strictly ascending chronological order
  for (let d = 0; d < dabCount; d += 1) {
    const rOff = d * 4;
    const tx0 = dabRanges[rOff + 0]!;
    const tx1 = dabRanges[rOff + 1]!;
    if (tx1 < tx0) continue;
    const ty0 = dabRanges[rOff + 2]!;
    const ty1 = dabRanges[rOff + 3]!;

    for (let ty = ty0; ty <= ty1; ty += 1) {
      const rowBase = ty * gridCols;
      for (let tx = tx0; tx <= tx1; tx += 1) {
        const tileIdx = rowBase + tx;
        const writePos = tileCursors[tileIdx]!;
        packedData[writePos] = d;
        tileCursors[tileIdx] = writePos + 1;
      }
    }
  }

  if (scratch) {
    scratch.dabRanges = dabRanges;
    scratch.tileCounts = tileCounts;
    scratch.tileCursors = tileCursors;
    scratch.packedData = packedData;
  }

  return {
    gridCols,
    gridRows,
    tileCount,
    totalIndices,
    emptyTileCount,
    packedWordCount,
    packedData,
    tileMeta: packedData.subarray(0, metaWords),
    tileDabIndices: packedData.subarray(0, packedWordCount),
  };
}

/**
 * Manages reusable CPU scratch arrays and a single GPU storage buffer for 128x128 tile binning.
 */
export class ComputeDabTileBinningContext {
  private device: GPUDevice;
  private labelPrefix: string;
  private binDataBuffer: GPUBuffer;
  private binDataCapacityWords: number;
  private scratch: TileBinScratch;
  private reusableBounds: DabTightAabb[] = [];

  constructor(device: GPUDevice, labelPrefix: string) {
    this.device = device;
    this.labelPrefix = labelPrefix;
    this.binDataCapacityWords = INITIAL_TILE_META_CAPACITY_BINS * 2 + INITIAL_TILE_INDEX_CAPACITY;

    this.binDataBuffer = device.createBuffer({
      label: `${labelPrefix} Tile Bin Data`,
      size: this.binDataCapacityWords * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });

    this.scratch = {
      dabRanges: new Int32Array(512),
      tileCounts: new Uint32Array(INITIAL_TILE_META_CAPACITY_BINS),
      tileCursors: new Uint32Array(INITIAL_TILE_META_CAPACITY_BINS),
      packedData: new Uint32Array(this.binDataCapacityWords),
    };
  }

  get tileBinDataBuffer(): GPUBuffer {
    return this.binDataBuffer;
  }

  prepareForParametricDabs(
    bbox: BoundingBox,
    dabs: DabInstanceData[],
    alignOriginToTileGrid: boolean = false
  ): PreparedTileBinning {
    if (!shouldEnableComputeTileBinning(bbox, dabs.length)) {
      return {
        enabled: false,
        binOriginX: bbox.x,
        binOriginY: bbox.y,
        gridCols: 1,
        gridRows: 1,
        buffersRecreated: false,
      };
    }

    const effectiveBbox = alignOriginToTileGrid ? alignBboxOriginToBinGrid(bbox) : bbox;
    this.reusableBounds.length = dabs.length;
    for (let i = 0; i < dabs.length; i += 1) {
      this.reusableBounds[i] = computeParametricDabTightAabb(dabs[i]!);
    }
    return this.buildAndUpload(effectiveBbox, this.reusableBounds);
  }

  prepareForTextureDabs(
    bbox: BoundingBox,
    dabs: TextureDabInstanceData[],
    minDiameter: number = 0,
    alignOriginToTileGrid: boolean = false
  ): PreparedTileBinning {
    if (!shouldEnableComputeTileBinning(bbox, dabs.length)) {
      return {
        enabled: false,
        binOriginX: bbox.x,
        binOriginY: bbox.y,
        gridCols: 1,
        gridRows: 1,
        buffersRecreated: false,
      };
    }

    const effectiveBbox = alignOriginToTileGrid ? alignBboxOriginToBinGrid(bbox) : bbox;
    this.reusableBounds.length = dabs.length;
    for (let i = 0; i < dabs.length; i += 1) {
      this.reusableBounds[i] = computeTextureDabTightAabb(dabs[i]!, minDiameter);
    }
    return this.buildAndUpload(effectiveBbox, this.reusableBounds);
  }

  private buildAndUpload(
    bbox: BoundingBox,
    dabBounds: readonly DabTightAabb[]
  ): PreparedTileBinning {
    const result = buildDabTileBins(bbox, dabBounds, this.scratch);
    let buffersRecreated = false;

    if (result.packedWordCount > this.binDataCapacityWords) {
      const nextCapacity = Math.max(result.packedWordCount, this.binDataCapacityWords * 2);
      const prev = this.binDataBuffer;
      this.binDataCapacityWords = nextCapacity;
      this.binDataBuffer = this.device.createBuffer({
        label: `${this.labelPrefix} Tile Bin Data`,
        size: this.binDataCapacityWords * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      deferGpuResourceDestroy(this.device, prev);
      buffersRecreated = true;
    }

    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.binDataBuffer,
      dstOffset: 0,
      src: result.packedData.buffer as ArrayBuffer,
      srcOffset: result.packedData.byteOffset,
      size: result.packedWordCount * 4,
      label: `${this.labelPrefix} tile bin upload`,
    });

    const gridCols = result.gridCols;
    const gridRows = result.gridRows;
    const tileMeta = result.tileMeta;
    const binOriginX = bbox.x;
    const binOriginY = bbox.y;

    return {
      enabled: true,
      binOriginX,
      binOriginY,
      gridCols,
      gridRows,
      buffersRecreated,
      hasDabsInRegion: (x: number, y: number, width: number, height: number): boolean => {
        if (width <= 0 || height <= 0) return false;
        const c0 = Math.max(0, Math.floor((x - binOriginX) / COMPUTE_DAB_TILE_SIZE));
        const r0 = Math.max(0, Math.floor((y - binOriginY) / COMPUTE_DAB_TILE_SIZE));
        const c1 = Math.min(
          gridCols - 1,
          Math.floor((x + width - 1 - binOriginX) / COMPUTE_DAB_TILE_SIZE)
        );
        const r1 = Math.min(
          gridRows - 1,
          Math.floor((y + height - 1 - binOriginY) / COMPUTE_DAB_TILE_SIZE)
        );
        for (let r = r0; r <= r1; r += 1) {
          const rowBase = r * gridCols;
          for (let c = c0; c <= c1; c += 1) {
            if ((tileMeta[(rowBase + c) * 2 + 1] ?? 0) > 0) {
              return true;
            }
          }
        }
        return false;
      },
    };
  }

  destroy(): void {
    deferGpuResourceDestroy(this.device, this.binDataBuffer);
  }
}
