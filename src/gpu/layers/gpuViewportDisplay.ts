import type { Rect } from '@/utils/strokeBuffer';
import tileViewportDisplayShader from '../shaders/tileViewportDisplay.wgsl?raw';
import type { TileRect } from './GpuLayerStore';
import type { GpuBindGroupCache } from './gpuBindGroupCache';
import type { TilingPreviewLayout } from './gpuCanvasRendererComposite';
import type { GpuUniformBatchBuffer } from './gpuUniformBatchBuffer';

export const VIEWPORT_DISPLAY_UNIFORM_BYTES = 80;
const PANORAMA_SIDE_RATIO = 0.25;

export interface ViewportTransformParams {
  offsetX: number;
  offsetY: number;
  displayScale: number;
  dpr: number;
  viewportWidth: number;
  viewportHeight: number;
}

export type ViewportDisplayFilterMode = 'nearest' | 'linear';

export interface ViewportTileDrawSpec {
  ndcLeft: number;
  ndcTop: number;
  ndcRight: number;
  ndcBottom: number;
  uvLeft: number;
  uvTop: number;
  uvRight: number;
  uvBottom: number;
  uvMinX: number;
  uvMinY: number;
  uvMaxX: number;
  uvMaxY: number;
  minTexelX: number;
  minTexelY: number;
  maxTexelX: number;
  maxTexelY: number;
}

export interface ViewportDisplayPipelineResources {
  bindGroupLayout: GPUBindGroupLayout;
  pipeline: GPURenderPipeline;
  linearSampler: GPUSampler;
  nearestSampler: GPUSampler;
  shaderModule: GPUShaderModule;
}

const SINGLE_CELL_OFFSET: ReadonlyArray<Readonly<{ x: number; y: number }>> = Object.freeze([
  { x: 0, y: 0 },
]);

const TILE_XY_CELL_OFFSETS: ReadonlyArray<Readonly<{ x: number; y: number }>> = Object.freeze([
  { x: 0, y: 0 },
  { x: -1, y: -1 },
  { x: 0, y: -1 },
  { x: 1, y: -1 },
  { x: -1, y: 0 },
  { x: 1, y: 0 },
  { x: -1, y: 1 },
  { x: 0, y: 1 },
  { x: 1, y: 1 },
]);

const PANORAMA_X_CELL_OFFSETS: ReadonlyArray<Readonly<{ x: number; y: number }>> = Object.freeze([
  { x: 0, y: 0 },
  { x: -1, y: 0 },
  { x: 1, y: 0 },
]);

export function computeViewportPhysicalSize(
  viewportWidth: number,
  viewportHeight: number,
  dpr: number,
  maxTextureDimension2D?: number | null
): { width: number; height: number } {
  const safeW = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1;
  const safeH = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 1;
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const limit =
    typeof maxTextureDimension2D === 'number' &&
    Number.isFinite(maxTextureDimension2D) &&
    maxTextureDimension2D >= 1
      ? Math.floor(maxTextureDimension2D)
      : Number.POSITIVE_INFINITY;
  return {
    width: Math.max(1, Math.min(limit, Math.round(safeW * safeDpr))),
    height: Math.max(1, Math.min(limit, Math.round(safeH * safeDpr))),
  };
}

export function areViewportTransformsEqual(
  a: ViewportTransformParams | null,
  b: ViewportTransformParams | null
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    Math.abs(a.offsetX - b.offsetX) < 1e-6 &&
    Math.abs(a.offsetY - b.offsetY) < 1e-6 &&
    Math.abs(a.displayScale - b.displayScale) < 1e-7 &&
    Math.abs(a.dpr - b.dpr) < 1e-6 &&
    Math.abs(a.viewportWidth - b.viewportWidth) < 1e-6 &&
    Math.abs(a.viewportHeight - b.viewportHeight) < 1e-6
  );
}

/**
 * Resolves display texture filtering from physical pixels per document pixel:
 * - zoom-out (< 1.0) or fractional zoom (1.0 < s < 2.0): linear filtering to prevent aliasing
 * - exact 1:1 (physicalScale ~= 1.0) or pixel-detail zoom-in (>= 2.0): nearest for crisp texels
 */
export function resolveViewportDisplayFilterMode(
  transform: ViewportTransformParams,
  presentationWidth: number
): ViewportDisplayFilterMode {
  if (transform.viewportWidth <= 0 || transform.displayScale <= 0 || presentationWidth <= 0) {
    return 'linear';
  }
  const physicalScale = transform.displayScale * (presentationWidth / transform.viewportWidth);
  if (physicalScale >= 2.0 - 1e-4) {
    return 'nearest';
  }
  if (Math.abs(physicalScale - 1.0) < 1e-4) {
    return 'nearest';
  }
  return 'linear';
}

export function resolveViewportTilingOffsets(
  tilingPreviewEnabled: boolean,
  layout?: TilingPreviewLayout
): ReadonlyArray<Readonly<{ x: number; y: number }>> {
  if (!tilingPreviewEnabled) return SINGLE_CELL_OFFSET;
  return layout === 'panoramaX' ? PANORAMA_X_CELL_OFFSETS : TILE_XY_CELL_OFFSETS;
}

export function resolveViewportTilingClipRect(
  docWidth: number,
  docHeight: number,
  tilingPreviewEnabled: boolean,
  layout?: TilingPreviewLayout
): Rect {
  if (!tilingPreviewEnabled) {
    return { left: 0, top: 0, right: docWidth, bottom: docHeight };
  }
  if (layout === 'panoramaX') {
    const sideWidth = Math.max(1, Math.floor(docWidth * PANORAMA_SIDE_RATIO));
    return { left: -sideWidth, top: 0, right: docWidth + sideWidth, bottom: docHeight };
  }
  return {
    left: -docWidth,
    top: -docHeight,
    right: docWidth * 2,
    bottom: docHeight * 2,
  };
}

export function projectTileInstanceToViewport(args: {
  tileRect: TileRect;
  tileSize: number;
  docOffsetX: number;
  docOffsetY: number;
  clipRect: Rect;
  transform: ViewportTransformParams;
}): ViewportTileDrawSpec | null {
  const { tileRect, tileSize, docOffsetX, docOffsetY, clipRect, transform } = args;
  if (
    tileRect.width <= 0 ||
    tileRect.height <= 0 ||
    tileSize <= 0 ||
    transform.viewportWidth <= 0 ||
    transform.viewportHeight <= 0 ||
    transform.displayScale <= 0
  ) {
    return null;
  }

  const docLeft = tileRect.originX + docOffsetX;
  const docTop = tileRect.originY + docOffsetY;
  const docRight = docLeft + tileRect.width;
  const docBottom = docTop + tileRect.height;

  const clippedLeft = Math.max(docLeft, clipRect.left);
  const clippedTop = Math.max(docTop, clipRect.top);
  const clippedRight = Math.min(docRight, clipRect.right);
  const clippedBottom = Math.min(docBottom, clipRect.bottom);
  if (clippedRight <= clippedLeft || clippedBottom <= clippedTop) {
    return null;
  }

  const screenLeft = transform.offsetX + clippedLeft * transform.displayScale;
  const screenTop = transform.offsetY + clippedTop * transform.displayScale;
  const screenRight = transform.offsetX + clippedRight * transform.displayScale;
  const screenBottom = transform.offsetY + clippedBottom * transform.displayScale;

  if (
    screenRight <= 0 ||
    screenLeft >= transform.viewportWidth ||
    screenBottom <= 0 ||
    screenTop >= transform.viewportHeight
  ) {
    return null;
  }

  const ndcLeft = (screenLeft / transform.viewportWidth) * 2 - 1;
  const ndcRight = (screenRight / transform.viewportWidth) * 2 - 1;
  const ndcTop = 1 - (screenTop / transform.viewportHeight) * 2;
  const ndcBottom = 1 - (screenBottom / transform.viewportHeight) * 2;

  const srcLeft = clippedLeft - docLeft;
  const srcTop = clippedTop - docTop;
  const srcRight = clippedRight - docLeft;
  const srcBottom = clippedBottom - docTop;
  const invTileSize = 1 / tileSize;

  const rawMinX = (srcLeft + 0.5) * invTileSize;
  const rawMaxX = (srcRight - 0.5) * invTileSize;
  const uvMinX = rawMinX <= rawMaxX ? rawMinX : (srcLeft + srcRight) * 0.5 * invTileSize;
  const uvMaxX = rawMinX <= rawMaxX ? rawMaxX : uvMinX;

  const rawMinY = (srcTop + 0.5) * invTileSize;
  const rawMaxY = (srcBottom - 0.5) * invTileSize;
  const uvMinY = rawMinY <= rawMaxY ? rawMinY : (srcTop + srcBottom) * 0.5 * invTileSize;
  const uvMaxY = rawMinY <= rawMaxY ? rawMaxY : uvMinY;

  const minTexelX = Math.max(0, Math.min(tileSize - 1, Math.floor(srcLeft)));
  const maxTexelX = Math.max(minTexelX, Math.min(tileSize - 1, Math.ceil(srcRight) - 1));
  const minTexelY = Math.max(0, Math.min(tileSize - 1, Math.floor(srcTop)));
  const maxTexelY = Math.max(minTexelY, Math.min(tileSize - 1, Math.ceil(srcBottom) - 1));

  return {
    ndcLeft,
    ndcTop,
    ndcRight,
    ndcBottom,
    uvLeft: srcLeft * invTileSize,
    uvTop: srcTop * invTileSize,
    uvRight: srcRight * invTileSize,
    uvBottom: srcBottom * invTileSize,
    uvMinX,
    uvMinY,
    uvMaxX,
    uvMaxY,
    minTexelX,
    minTexelY,
    maxTexelX,
    maxTexelY,
  };
}

export function docPointToViewportPhysicalPixel(args: {
  docX: number;
  docY: number;
  transform: ViewportTransformParams;
  presentationWidth: number;
  presentationHeight: number;
}): { x: number; y: number } {
  const { docX, docY, transform, presentationWidth, presentationHeight } = args;
  const cssX = transform.offsetX + (docX + 0.5) * transform.displayScale;
  const cssY = transform.offsetY + (docY + 0.5) * transform.displayScale;
  const x = Math.floor((cssX / transform.viewportWidth) * presentationWidth);
  const y = Math.floor((cssY / transform.viewportHeight) * presentationHeight);
  return {
    x: Math.max(0, Math.min(presentationWidth - 1, x)),
    y: Math.max(0, Math.min(presentationHeight - 1, y)),
  };
}

export function packViewportDisplayUniform(
  view: DataView,
  byteOffset: number,
  spec: ViewportTileDrawSpec,
  filterMode: ViewportDisplayFilterMode,
  tileSize: number
): void {
  view.setFloat32(byteOffset + 0, spec.ndcLeft, true);
  view.setFloat32(byteOffset + 4, spec.ndcTop, true);
  view.setFloat32(byteOffset + 8, spec.ndcRight, true);
  view.setFloat32(byteOffset + 12, spec.ndcBottom, true);

  view.setFloat32(byteOffset + 16, spec.uvLeft, true);
  view.setFloat32(byteOffset + 20, spec.uvTop, true);
  view.setFloat32(byteOffset + 24, spec.uvRight, true);
  view.setFloat32(byteOffset + 28, spec.uvBottom, true);

  view.setFloat32(byteOffset + 32, spec.uvMinX, true);
  view.setFloat32(byteOffset + 36, spec.uvMinY, true);
  view.setFloat32(byteOffset + 40, spec.uvMaxX, true);
  view.setFloat32(byteOffset + 44, spec.uvMaxY, true);

  view.setUint32(byteOffset + 48, spec.minTexelX, true);
  view.setUint32(byteOffset + 52, spec.minTexelY, true);
  view.setUint32(byteOffset + 56, spec.maxTexelX, true);
  view.setUint32(byteOffset + 60, spec.maxTexelY, true);

  view.setUint32(byteOffset + 64, filterMode === 'linear' ? 1 : 0, true);
  view.setUint32(byteOffset + 68, Math.max(1, Math.floor(tileSize)), true);
  view.setUint32(byteOffset + 72, 0, true);
  view.setUint32(byteOffset + 76, 0, true);
}

export function createViewportDisplayPipelineResources(
  device: GPUDevice,
  targetFormat: GPUTextureFormat
): ViewportDisplayPipelineResources {
  const bindGroupLayout = device.createBindGroupLayout({
    label: 'Tile Viewport Display Bind Group Layout',
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        buffer: {
          type: 'uniform',
          hasDynamicOffset: true,
          minBindingSize: VIEWPORT_DISPLAY_UNIFORM_BYTES,
        },
      },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    ],
  });

  const shaderModule = device.createShaderModule({
    label: 'Tile Viewport Display Shader',
    code: tileViewportDisplayShader,
  });

  const pipeline = createViewportDisplayRenderPipeline({
    device,
    bindGroupLayout,
    shaderModule,
    targetFormat,
    label: 'Tile Viewport Display Pipeline',
  });

  const linearSampler = device.createSampler({
    label: 'Tile Viewport Display Linear Sampler',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    magFilter: 'linear',
    minFilter: 'linear',
  });
  const nearestSampler = device.createSampler({
    label: 'Tile Viewport Display Nearest Sampler',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    magFilter: 'nearest',
    minFilter: 'nearest',
  });

  return {
    bindGroupLayout,
    pipeline,
    linearSampler,
    nearestSampler,
    shaderModule,
  };
}

export function createViewportDisplayRenderPipeline(args: {
  device: GPUDevice;
  bindGroupLayout: GPUBindGroupLayout;
  shaderModule: GPUShaderModule;
  targetFormat: GPUTextureFormat;
  label: string;
}): GPURenderPipeline {
  const { device, bindGroupLayout, shaderModule, targetFormat, label } = args;
  return device.createRenderPipeline({
    label,
    layout: device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] }),
    vertex: { module: shaderModule, entryPoint: 'vs_main' },
    fragment: {
      module: shaderModule,
      entryPoint: 'fs_main',
      targets: [{ format: targetFormat }],
    },
    primitive: { topology: 'triangle-list' },
  });
}

export function drawViewportDisplayTiles(args: {
  device: GPUDevice;
  pass: GPURenderPassEncoder;
  resources: ViewportDisplayPipelineResources;
  pipelineOverride?: GPURenderPipeline;
  uniforms: GpuUniformBatchBuffer;
  bindGroupCache: GpuBindGroupCache;
  entries: ReadonlyArray<{ tileView: GPUTextureView; tileRect: TileRect }>;
  docWidth: number;
  docHeight: number;
  tileSize: number;
  presentationWidth: number;
  presentationHeight: number;
  transform: ViewportTransformParams;
  tilingPreviewEnabled: boolean;
  tilingPreviewLayout?: TilingPreviewLayout;
}): number {
  const {
    device,
    pass,
    resources,
    pipelineOverride,
    uniforms,
    bindGroupCache,
    entries,
    docWidth,
    docHeight,
    tileSize,
    presentationWidth,
    presentationHeight,
    transform,
    tilingPreviewEnabled,
    tilingPreviewLayout,
  } = args;

  const filterMode = resolveViewportDisplayFilterMode(transform, presentationWidth);
  const sampler = filterMode === 'linear' ? resources.linearSampler : resources.nearestSampler;
  const offsets = resolveViewportTilingOffsets(tilingPreviewEnabled, tilingPreviewLayout);
  const clipRect = resolveViewportTilingClipRect(
    docWidth,
    docHeight,
    tilingPreviewEnabled,
    tilingPreviewLayout
  );

  pass.setPipeline(pipelineOverride ?? resources.pipeline);
  pass.setViewport(0, 0, presentationWidth, presentationHeight, 0, 1);
  pass.setScissorRect(0, 0, presentationWidth, presentationHeight);

  let drawCount = 0;
  for (const entry of entries) {
    let bindGroup: GPUBindGroup | null = null;
    for (const offset of offsets) {
      const spec = projectTileInstanceToViewport({
        tileRect: entry.tileRect,
        tileSize,
        docOffsetX: offset.x * docWidth,
        docOffsetY: offset.y * docHeight,
        clipRect,
        transform,
      });
      if (!spec) continue;

      const slot = uniforms.allocateSlot();
      packViewportDisplayUniform(slot.view, slot.byteOffset, spec, filterMode, tileSize);

      if (!bindGroup) {
        bindGroup = bindGroupCache.getViewportDisplayBindGroup({
          device,
          layout: resources.bindGroupLayout,
          uniformBuffer: uniforms.buffer,
          uniformBytes: VIEWPORT_DISPLAY_UNIFORM_BYTES,
          tileView: entry.tileView,
          sampler,
        });
      }

      pass.setBindGroup(0, bindGroup, [slot.byteOffset]);
      pass.draw(6, 1, 0, 0);
      drawCount += 1;
    }
  }

  return drawCount;
}
