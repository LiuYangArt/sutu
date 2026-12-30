import type { BoundingBox, DabInstanceData, TextureDabInstanceData } from '@/gpu/types';
import type { SparseTileComputeDispatchItem } from '@/gpu/pipeline/computeBrushUniforms';
import type { DualBlendSparseTileItem } from '@/gpu/pipeline/ComputeDualBlendPipeline';
import type { WetEdgeSparseTileItem } from '@/gpu/pipeline/ComputeWetEdgePipeline';
import {
  computeParametricDabTightAabb,
  computeTextureDabTightAabb,
  type DabTightAabb,
  type PreparedTileBinning,
} from '@/gpu/pipeline/computeDabTileBinning';
import type { SparseScratchPlane, SparseScratchTile } from '@/gpu/resources/SparseScratchPool';

function doesAnyAabbIntersectTile(
  bounds: readonly DabTightAabb[],
  tileMinX: number,
  tileMinY: number,
  tileMaxX: number,
  tileMaxY: number
): boolean {
  for (let i = 0; i < bounds.length; i += 1) {
    const aabb = bounds[i]!;
    if (
      aabb.maxX >= tileMinX &&
      aabb.minX < tileMaxX &&
      aabb.maxY >= tileMinY &&
      aabb.minY < tileMaxY
    ) {
      return true;
    }
  }
  return false;
}

export function buildSparseAccumulationItems(args: {
  encoder: GPUCommandEncoder;
  plane: SparseScratchPlane;
  workTile: SparseScratchTile;
  bbox: BoundingBox;
  binning?: PreparedTileBinning;
  dabBounds?: readonly DabTightAabb[];
}): SparseTileComputeDispatchItem[] {
  const { encoder, plane, workTile, bbox, binning, dabBounds } = args;
  if (bbox.width <= 0 || bbox.height <= 0) return [];

  const tileSize = plane.tileSize;
  const maxX = Math.min(plane.textureWidth, bbox.x + bbox.width);
  const maxY = Math.min(plane.textureHeight, bbox.y + bbox.height);
  const minX = Math.max(0, bbox.x);
  const minY = Math.max(0, bbox.y);
  if (maxX <= minX || maxY <= minY) return [];

  const sx0 = Math.floor(minX / tileSize);
  const sy0 = Math.floor(minY / tileSize);
  const sx1 = Math.floor((maxX - 1) / tileSize);
  const sy1 = Math.floor((maxY - 1) / tileSize);

  const items: SparseTileComputeDispatchItem[] = [];
  for (let sy = sy0; sy <= sy1; sy += 1) {
    const tileOriginY = sy * tileSize;
    const tileEndY = Math.min(plane.textureHeight, tileOriginY + tileSize);
    for (let sx = sx0; sx <= sx1; sx += 1) {
      const tileOriginX = sx * tileSize;
      const tileEndX = Math.min(plane.textureWidth, tileOriginX + tileSize);

      if (binning?.enabled && binning.hasDabsInRegion) {
        if (!binning.hasDabsInRegion(tileOriginX, tileOriginY, tileSize, tileSize)) {
          continue;
        }
      } else if (dabBounds && dabBounds.length > 0) {
        if (!doesAnyAabbIntersectTile(dabBounds, tileOriginX, tileOriginY, tileEndX, tileEndY)) {
          continue;
        }
      }

      let ix0 = Math.max(minX, tileOriginX);
      let iy0 = Math.max(minY, tileOriginY);
      const ix1 = Math.min(maxX, tileEndX);
      const iy1 = Math.min(maxY, tileEndY);
      if (ix1 <= ix0 || iy1 <= iy0) continue;

      // Align dispatch bbox start to 8px when 128x128 tile binning is active so no 8x8
      // workgroup can straddle a 128px bin boundary (binOrigin is 128px aligned).
      if (binning?.enabled) {
        ix0 = Math.max(tileOriginX, binning.binOriginX, Math.floor(ix0 / 8) * 8);
        iy0 = Math.max(tileOriginY, binning.binOriginY, Math.floor(iy0 / 8) * 8);
      }

      const accumTile = plane.getOrAllocateTile(sx, sy, encoder);
      items.push({
        inputTexture: accumTile.texture,
        inputView: accumTile.view,
        outputTexture: workTile.texture,
        outputView: workTile.view,
        bbox: { x: ix0, y: iy0, width: ix1 - ix0, height: iy1 - iy0 },
        texOriginX: tileOriginX,
        texOriginY: tileOriginY,
        copyBackToInput: true,
      });
    }
  }
  return items;
}

export function buildParametricDabTightAabbs(dabs: readonly DabInstanceData[]): DabTightAabb[] {
  const result: DabTightAabb[] = new Array(dabs.length);
  for (let i = 0; i < dabs.length; i += 1) {
    result[i] = computeParametricDabTightAabb(dabs[i]!);
  }
  return result;
}

export function buildTextureDabTightAabbs(
  dabs: readonly TextureDabInstanceData[],
  minDiameter: number = 0
): DabTightAabb[] {
  const result: DabTightAabb[] = new Array(dabs.length);
  for (let i = 0; i < dabs.length; i += 1) {
    result[i] = computeTextureDabTightAabb(dabs[i]!, minDiameter);
  }
  return result;
}

export function buildSparsePostProcessItems(args: {
  encoder: GPUCommandEncoder;
  inputPlane: SparseScratchPlane;
  outputPlane: SparseScratchPlane;
  bbox: BoundingBox;
}): SparseTileComputeDispatchItem[] {
  const { encoder, inputPlane, outputPlane, bbox } = args;
  if (bbox.width <= 0 || bbox.height <= 0) return [];

  const tileSize = inputPlane.tileSize;
  const minX = Math.max(0, bbox.x);
  const minY = Math.max(0, bbox.y);
  const maxX = Math.min(inputPlane.textureWidth, bbox.x + bbox.width);
  const maxY = Math.min(inputPlane.textureHeight, bbox.y + bbox.height);
  if (maxX <= minX || maxY <= minY) return [];

  const sx0 = Math.floor(minX / tileSize);
  const sy0 = Math.floor(minY / tileSize);
  const sx1 = Math.floor((maxX - 1) / tileSize);
  const sy1 = Math.floor((maxY - 1) / tileSize);

  const items: SparseTileComputeDispatchItem[] = [];
  for (let sy = sy0; sy <= sy1; sy += 1) {
    const tileOriginY = sy * tileSize;
    const tileEndY = Math.min(inputPlane.textureHeight, tileOriginY + tileSize);
    for (let sx = sx0; sx <= sx1; sx += 1) {
      const inputTile = inputPlane.getTile(sx, sy);
      if (!inputTile) continue;

      const tileOriginX = sx * tileSize;
      const tileEndX = Math.min(inputPlane.textureWidth, tileOriginX + tileSize);
      const ix0 = Math.max(minX, tileOriginX);
      const iy0 = Math.max(minY, tileOriginY);
      const ix1 = Math.min(maxX, tileEndX);
      const iy1 = Math.min(maxY, tileEndY);
      if (ix1 <= ix0 || iy1 <= iy0) continue;

      const outputTile = outputPlane.getOrAllocateTile(sx, sy, encoder);
      items.push({
        inputTexture: inputTile.texture,
        inputView: inputTile.view,
        outputTexture: outputTile.texture,
        outputView: outputTile.view,
        bbox: { x: ix0, y: iy0, width: ix1 - ix0, height: iy1 - iy0 },
        texOriginX: tileOriginX,
        texOriginY: tileOriginY,
        copyBackToInput: false,
      });
    }
  }
  return items;
}

export function buildSparseWetEdgeItems(args: {
  encoder: GPUCommandEncoder;
  inputPlane: SparseScratchPlane;
  outputPlane: SparseScratchPlane;
  bbox: BoundingBox;
}): WetEdgeSparseTileItem[] {
  return buildSparsePostProcessItems(args);
}

export function buildSparseDualBlendItems(args: {
  encoder: GPUCommandEncoder;
  primaryPlane: SparseScratchPlane;
  dualMaskPlane: SparseScratchPlane;
  outputPlane: SparseScratchPlane;
  zeroTile: SparseScratchTile;
  bbox: BoundingBox;
}): DualBlendSparseTileItem[] {
  const { encoder, primaryPlane, dualMaskPlane, outputPlane, zeroTile, bbox } = args;
  if (bbox.width <= 0 || bbox.height <= 0) return [];

  const tileSize = primaryPlane.tileSize;
  const minX = Math.max(0, bbox.x);
  const minY = Math.max(0, bbox.y);
  const maxX = Math.min(primaryPlane.textureWidth, bbox.x + bbox.width);
  const maxY = Math.min(primaryPlane.textureHeight, bbox.y + bbox.height);
  if (maxX <= minX || maxY <= minY) return [];

  const sx0 = Math.floor(minX / tileSize);
  const sy0 = Math.floor(minY / tileSize);
  const sx1 = Math.floor((maxX - 1) / tileSize);
  const sy1 = Math.floor((maxY - 1) / tileSize);

  const items: DualBlendSparseTileItem[] = [];
  for (let sy = sy0; sy <= sy1; sy += 1) {
    const tileOriginY = sy * tileSize;
    const tileEndY = Math.min(primaryPlane.textureHeight, tileOriginY + tileSize);
    for (let sx = sx0; sx <= sx1; sx += 1) {
      const primaryTile = primaryPlane.getTile(sx, sy);
      if (!primaryTile) continue;

      const tileOriginX = sx * tileSize;
      const tileEndX = Math.min(primaryPlane.textureWidth, tileOriginX + tileSize);
      const ix0 = Math.max(minX, tileOriginX);
      const iy0 = Math.max(minY, tileOriginY);
      const ix1 = Math.min(maxX, tileEndX);
      const iy1 = Math.min(maxY, tileEndY);
      if (ix1 <= ix0 || iy1 <= iy0) continue;

      const dualTile = dualMaskPlane.getTile(sx, sy) ?? zeroTile;
      const outputTile = outputPlane.getOrAllocateTile(sx, sy, encoder);
      items.push({
        primaryTexture: primaryTile.texture,
        primaryView: primaryTile.view,
        dualMaskTexture: dualTile.texture,
        dualMaskView: dualTile.view,
        outputTexture: outputTile.texture,
        outputView: outputTile.view,
        bbox: { x: ix0, y: iy0, width: ix1 - ix0, height: iy1 - iy0 },
        texOriginX: tileOriginX,
        texOriginY: tileOriginY,
      });
    }
  }
  return items;
}
