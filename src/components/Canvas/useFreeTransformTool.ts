import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { useDocumentStore, type Layer } from '@/stores/document';
import type { ToolType } from '@/stores/tool';
import { useSelectionStore, type SelectionSnapshot, type SelectionPoint } from '@/stores/selection';
import { useHistoryStore, createHistoryEntryId } from '@/stores/history';
import { useToastStore } from '@/stores/toast';
import {
  bindFloatingSelectionSession,
  clearFloatingSelectionSession,
  hasFloatingSelectionSession as hasFloatingSelectionSessionStore,
  upsertFloatingSelectionSession,
} from '@/stores/floatingSelectionSession';
import { traceMaskToPaths } from '@/utils/selectionAlgorithms';
import { useI18n } from '@/i18n';
import type { GpuTransformRenderParams, GpuTransformQuality } from '@/gpu';
import type {
  TransformBounds,
  TransformMode,
  TransformPoint,
  TransformSelectionProfile,
  TransformSessionState,
  WarpCornerId,
  WarpState,
} from '@/types/transform';
import { LayerRenderer } from '@/utils/layerRenderer';
import {
  appendWarpSoftDeformation,
  cloneWarpState,
  clampBoundsToCanvas,
  clonePoint,
  clonePoints,
  computeQuadBounds,
  computeQuadCenter,
  createDefaultWarpStateFromQuad,
  createQuadFromBounds,
  createTransformSnapshot,
  ensureWarpSoftFieldState,
  getTopEdgeAngleRadians,
  invertHomography,
  isWarpDefaultForQuad,
  mapWarpByHomography,
  projectPointToWarpUv,
  projectPointByHomography,
  removeWarpSoftDeformation,
  resolveAspectLocked,
  resolveGestureMode,
  rotatePointsAroundPivot,
  scaleQuadFromBounds,
  solveHomography,
  translatePoints,
  type TransformHandleKind,
  updateWarpSoftDeformationDelta,
  getWarpCornerIdFromAnchorIndex,
  getWarpCornerAnchorIndex,
  warpStateToQuad,
  updateWarpCornerFromAnchor,
} from './transformMath';
import { renderWarpTransformedImage, transformSelectionMaskWarp } from './warpRasterizer';
import { getCornerAndEdgeHandles, hitTestTransformOverlay } from './transformHitTest';
import {
  buildProjectiveGpuTransformParams,
  buildWarpGpuTransformParams,
  createCanvasFromImageData as createGpuCanvasFromImageData,
} from './transformGpuBridge';
import { logGpuTransformDiag } from './transformGpuDiag';

const LOCAL_HISTORY_LIMIT = 200;
const WARP_SOFT_UV_PROJECT_SUBDIVISIONS = 28;
const WARP_SOFT_MIN_COMMIT_DELTA_PX = 0.5;
const WARP_BEZIER_HANDLE_PREVIEW_MAX_SUBDIVISIONS = 22;
const APPLY_SNAPSHOT_WARP_CLONED_OPTIONS = { warpAlreadyCloned: true } as const;
const PIVOT_SNAP_RADIUS_SCREEN_PX = 14;
const HARD_RECT_PROJECTIVE_SOURCE_EDGE_PADDING_PX = 0.5;
const HARD_RECT_WARP_SOURCE_EDGE_PADDING_PX = 0.75;

interface UseFreeTransformToolParams {
  currentTool: ToolType;
  setTool: (tool: ToolType) => void;
  activeLayerId: string | null;
  selectedLayerIds: string[];
  layers: Layer[];
  width: number;
  height: number;
  scale: number;
  layerRendererRef: RefObject<LayerRenderer | null>;
  gpuDisplayActive: boolean;
  onBeforeCanvasMutation?: () => void;
  compositeAndRender: (options?: { forceCpu?: boolean }) => void;
  markLayerDirty: (layerIds?: string | string[]) => void;
  updateThumbnail: (layerId: string) => void;
  gpuTransformPipelineV1Enabled?: boolean;
  gpuTransformWarpV1Enabled?: boolean;
  renderGpuTransformPreview?: (params: FreeTransformGpuPreviewPayload) => boolean;
  commitGpuTransform?: (params: FreeTransformGpuCommitPayload) => Promise<boolean>;
  clearGpuTransformPreview?: (sourceIds?: readonly string[], reason?: string) => void;
  transformGpuSelectionMask?: (params: {
    selectionMask: ImageData;
    transform: GpuTransformRenderParams;
  }) => ImageData | null;
  onGpuTransformFallback?: (reason: string, error?: unknown) => void;
}

type PreviewPathPoint = { x: number; y: number };
type PreviewSelectionPaths = PreviewPathPoint[][];

interface DragState {
  pointerId: number;
  handle: TransformHandleKind;
  mode: TransformMode;
  startPoint: TransformPoint;
  startQuad: TransformPoint[];
  startWarp: WarpState;
  startPivot: TransformPoint;
  startSelectionPreviewPaths: PreviewSelectionPaths | null;
  shiftKey: boolean;
  altKey: boolean;
  constrainedSkew: boolean;
  softWarpDeformationIndex: number | null;
  proportionalScaleAxis: 'x' | 'y' | null;
}

interface EditableTarget {
  id: string;
  beforeImage: ImageData;
}

interface TransformLayerSource {
  beforeImage: ImageData;
  baseImage: ImageData | null;
  floatingImage: ImageData | null;
  gpuSourceCanvas: HTMLCanvasElement | null;
  gpuBaseCanvas: HTMLCanvasElement | null;
  gpuBaseImage: ImageData | null;
}

interface OpenSessionOptions {
  skipSetTool?: boolean;
}

export interface FreeTransformGpuPreviewPayload {
  activeLayerId: string | null;
  transforms: GpuTransformRenderParams[];
}

export interface FreeTransformGpuCommitPayload {
  layerId: string;
  transform: GpuTransformRenderParams;
  baseLayerCanvas: HTMLCanvasElement;
}

type TransformSelectionState = Pick<
  SelectionSnapshot,
  'hasSelection' | 'selectionMask' | 'selectionPath'
>;

function buildGpuTransformSessionDiagPayload(
  target: TransformSessionState
): Record<string, unknown> {
  return {
    sessionId: target.sessionId,
    layerCount: target.targetLayerIds.length,
    activeLayerId: target.targetLayerIds[0] ?? null,
    modeLock: target.modeLock,
    useWarp: shouldUseWarpRender(target),
    selectionProfile: target.selectionProfile,
    hasSelectionBefore: !!target.selectionBefore?.hasSelection,
  };
}

function cloneImageData(imageData: ImageData): ImageData {
  return new ImageData(new Uint8ClampedArray(imageData.data), imageData.width, imageData.height);
}

function cloneSelectionSnapshot(snapshot: SelectionSnapshot): SelectionSnapshot {
  return {
    hasSelection: snapshot.hasSelection,
    selectionMask: snapshot.selectionMask ? cloneImageData(snapshot.selectionMask) : null,
    selectionMaskPending: snapshot.selectionMaskPending,
    selectionPath: snapshot.selectionPath.map((path) =>
      path.map((point) => ({ x: point.x, y: point.y }))
    ),
    bounds: snapshot.bounds
      ? {
          x: snapshot.bounds.x,
          y: snapshot.bounds.y,
          width: snapshot.bounds.width,
          height: snapshot.bounds.height,
        }
      : null,
  };
}

function hasAnyPixelDifference(a: ImageData, b: ImageData): boolean {
  if (a.width !== b.width || a.height !== b.height) return true;
  const len = a.data.length;
  if (len !== b.data.length) return true;
  for (let i = 0; i < len; i += 1) {
    if (a.data[i] !== b.data[i]) return true;
  }
  return false;
}

function createCanvasFromImageData(imageData: ImageData): HTMLCanvasElement | null {
  const canvas = document.createElement('canvas');
  canvas.width = imageData.width;
  canvas.height = imageData.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.putImageData(imageData, 0, 0);
  return canvas;
}

function offsetImageData(source: ImageData, offsetX: number, offsetY: number): ImageData {
  if (offsetX === 0 && offsetY === 0) {
    return cloneImageData(source);
  }
  const canvas = createCanvasFromImageData(source);
  if (!canvas) {
    return cloneImageData(source);
  }
  const outCanvas = document.createElement('canvas');
  outCanvas.width = source.width;
  outCanvas.height = source.height;
  const outCtx = outCanvas.getContext('2d', { willReadFrequently: true });
  if (!outCtx) {
    return cloneImageData(source);
  }
  outCtx.clearRect(0, 0, source.width, source.height);
  outCtx.drawImage(canvas, offsetX, offsetY);
  return outCtx.getImageData(0, 0, source.width, source.height);
}

function isEditableDomTarget(target: EventTarget | null): boolean {
  if (!target) return false;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return true;
  return target instanceof HTMLElement && target.isContentEditable;
}

function computeAlphaBounds(imageData: ImageData): TransformBounds | null {
  const { width, height, data } = imageData;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const alpha = data[(y * width + x) * 4 + 3] ?? 0;
      if (alpha <= 0) continue;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  if (maxX < minX || maxY < minY) return null;
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

function unionBounds(a: TransformBounds | null, b: TransformBounds | null): TransformBounds | null {
  if (!a) return b;
  if (!b) return a;
  const left = Math.min(a.x, b.x);
  const top = Math.min(a.y, b.y);
  const right = Math.max(a.x + a.width, b.x + b.width);
  const bottom = Math.max(a.y + a.height, b.y + b.height);
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

function applyMaskClear(imageData: ImageData, selectionMask: ImageData | null): void {
  if (!selectionMask) return;
  const width = Math.min(imageData.width, selectionMask.width);
  const height = Math.min(imageData.height, selectionMask.height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const maskAlpha = selectionMask.data[(y * selectionMask.width + x) * 4 + 3] ?? 0;
      if (maskAlpha <= 0) continue;
      const i = (y * imageData.width + x) * 4;
      const remain = (255 - maskAlpha) / 255;
      imageData.data[i + 3] = Math.round((imageData.data[i + 3] ?? 0) * remain);
    }
  }
}

function clearRectInImageData(imageData: ImageData, bounds: TransformBounds): void {
  const left = Math.max(0, Math.floor(bounds.x));
  const top = Math.max(0, Math.floor(bounds.y));
  const right = Math.min(imageData.width, Math.ceil(bounds.x + bounds.width));
  const bottom = Math.min(imageData.height, Math.ceil(bounds.y + bounds.height));
  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) {
      const i = (y * imageData.width + x) * 4;
      imageData.data[i] = 0;
      imageData.data[i + 1] = 0;
      imageData.data[i + 2] = 0;
      imageData.data[i + 3] = 0;
    }
  }
}

function buildProjectiveBaseImage(
  beforeImage: ImageData,
  sourceBounds: TransformBounds
): ImageData {
  const base = cloneImageData(beforeImage);
  clearRectInImageData(base, sourceBounds);
  return base;
}

function splitImageBySelectionMask(
  sourceImage: ImageData,
  selectionMask: ImageData
): { baseImage: ImageData; floatingImage: ImageData } {
  const baseImage = cloneImageData(sourceImage);
  const floatingImage = new ImageData(sourceImage.width, sourceImage.height);
  const width = Math.min(sourceImage.width, selectionMask.width);
  const height = Math.min(sourceImage.height, selectionMask.height);

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * sourceImage.width + x) * 4;
      const maskAlpha = selectionMask.data[(y * selectionMask.width + x) * 4 + 3] ?? 0;
      if (maskAlpha <= 0) continue;
      const maskFactor = maskAlpha / 255;
      const remainFactor = 1 - maskFactor;
      const sourceAlpha = sourceImage.data[i + 3] ?? 0;

      baseImage.data[i + 3] = Math.round(sourceAlpha * remainFactor);

      floatingImage.data[i] = sourceImage.data[i] ?? 0;
      floatingImage.data[i + 1] = sourceImage.data[i + 1] ?? 0;
      floatingImage.data[i + 2] = sourceImage.data[i + 2] ?? 0;
      floatingImage.data[i + 3] = Math.round(sourceAlpha * maskFactor);
    }
  }

  return { baseImage, floatingImage };
}

function normalizeMaskToBinary(mask: ImageData, threshold = 127): ImageData {
  const output = new ImageData(mask.width, mask.height);
  for (let i = 0; i < mask.data.length; i += 4) {
    const alpha = mask.data[i + 3] ?? 0;
    if (alpha > threshold) {
      output.data[i] = 255;
      output.data[i + 1] = 255;
      output.data[i + 2] = 255;
      output.data[i + 3] = 255;
    } else {
      output.data[i] = 0;
      output.data[i + 1] = 0;
      output.data[i + 2] = 0;
      output.data[i + 3] = 0;
    }
  }
  return output;
}

function isAxisAlignedRectContour(contour: SelectionPoint[]): boolean {
  if (!contour || contour.length < 4) return false;
  const EPSILON = 1e-4;
  const points = [...contour];
  const first = points[0];
  const last = points[points.length - 1];
  if (
    first &&
    last &&
    Math.abs(first.x - last.x) <= EPSILON &&
    Math.abs(first.y - last.y) <= EPSILON
  ) {
    points.pop();
  }
  if (points.length !== 4) return false;

  const minX = Math.min(...points.map((p) => p.x));
  const maxX = Math.max(...points.map((p) => p.x));
  const minY = Math.min(...points.map((p) => p.y));
  const maxY = Math.max(...points.map((p) => p.y));
  if (maxX - minX <= EPSILON || maxY - minY <= EPSILON) return false;

  const hasCorner = {
    tl: false,
    tr: false,
    br: false,
    bl: false,
  };

  for (const point of points) {
    const onLeft = Math.abs(point.x - minX) <= EPSILON;
    const onRight = Math.abs(point.x - maxX) <= EPSILON;
    const onTop = Math.abs(point.y - minY) <= EPSILON;
    const onBottom = Math.abs(point.y - maxY) <= EPSILON;
    if (!(onLeft || onRight) || !(onTop || onBottom)) return false;
    if (onLeft && onTop) hasCorner.tl = true;
    if (onRight && onTop) hasCorner.tr = true;
    if (onRight && onBottom) hasCorner.br = true;
    if (onLeft && onBottom) hasCorner.bl = true;
  }

  return hasCorner.tl && hasCorner.tr && hasCorner.br && hasCorner.bl;
}

function shouldUseHardMaskForTransform(selectionPath: SelectionPoint[][]): boolean {
  return selectionPath.length === 1 && isAxisAlignedRectContour(selectionPath[0] ?? []);
}

function resolveTransformSelectionProfile(
  selectionPath: SelectionPoint[][]
): TransformSelectionProfile {
  return shouldUseHardMaskForTransform(selectionPath) ? 'hard-rect' : 'soft-irregular';
}

function resolveTransformSelectionMask(selectionState: TransformSelectionState): ImageData | null {
  if (!selectionState.hasSelection || !selectionState.selectionMask) {
    return null;
  }
  if (!shouldUseHardMaskForTransform(selectionState.selectionPath)) {
    return selectionState.selectionMask;
  }
  return normalizeMaskToBinary(selectionState.selectionMask);
}

function isIdentityQuadForBounds(
  quad: readonly TransformPoint[],
  bounds: TransformBounds
): boolean {
  const sourceQuad = createQuadFromBounds(bounds);
  return (
    quad.length === sourceQuad.length &&
    quad.every((point, index) => {
      const src = sourceQuad[index];
      if (!src) return false;
      return Math.abs(point.x - src.x) <= 1e-6 && Math.abs(point.y - src.y) <= 1e-6;
    })
  );
}

function isNoOpTransformSession(session: TransformSessionState): boolean {
  return (
    isIdentityQuadForBounds(session.quad, session.sourceBounds) &&
    isWarpDefaultForQuad(session.warp, session.quad)
  );
}

function sampleBilinearAlpha(imageData: ImageData, x: number, y: number): number {
  const width = imageData.width;
  const height = imageData.height;
  if (width <= 0 || height <= 0) return 0;
  if (x < 0 || y < 0 || x > width - 1 || y > height - 1) return 0;
  const x0 = Math.max(0, Math.min(width - 1, Math.floor(x)));
  const y0 = Math.max(0, Math.min(height - 1, Math.floor(y)));
  const x1 = Math.max(0, Math.min(width - 1, x0 + 1));
  const y1 = Math.max(0, Math.min(height - 1, y0 + 1));
  const tx = x - x0;
  const ty = y - y0;
  const idx = (xx: number, yy: number) => (yy * width + xx) * 4 + 3;
  const a00 = imageData.data[idx(x0, y0)] ?? 0;
  const a10 = imageData.data[idx(x1, y0)] ?? 0;
  const a01 = imageData.data[idx(x0, y1)] ?? 0;
  const a11 = imageData.data[idx(x1, y1)] ?? 0;
  const a0 = a00 * (1 - tx) + a10 * tx;
  const a1 = a01 * (1 - tx) + a11 * tx;
  return a0 * (1 - ty) + a1 * ty;
}

function sampleBilinearRgba(
  imageData: ImageData,
  x: number,
  y: number,
  clampBounds?: {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
  } | null
): [number, number, number, number] {
  const width = imageData.width;
  const height = imageData.height;
  if (width <= 0 || height <= 0) return [0, 0, 0, 0];

  const minX = clampBounds ? Math.max(0, Math.min(width - 1, clampBounds.minX)) : 0;
  const minY = clampBounds ? Math.max(0, Math.min(height - 1, clampBounds.minY)) : 0;
  const maxX = clampBounds ? Math.max(minX, Math.min(width - 1, clampBounds.maxX)) : width - 1;
  const maxY = clampBounds ? Math.max(minY, Math.min(height - 1, clampBounds.maxY)) : height - 1;

  if (!clampBounds && (x < minX || y < minY || x > maxX || y > maxY)) return [0, 0, 0, 0];
  const sampleX = Math.max(minX, Math.min(maxX, x));
  const sampleY = Math.max(minY, Math.min(maxY, y));
  const x0 = Math.max(minX, Math.min(maxX, Math.floor(sampleX)));
  const y0 = Math.max(minY, Math.min(maxY, Math.floor(sampleY)));
  const x1 = Math.max(minX, Math.min(maxX, x0 + 1));
  const y1 = Math.max(minY, Math.min(maxY, y0 + 1));
  const tx = sampleX - x0;
  const ty = sampleY - y0;
  const idx = (xx: number, yy: number) => (yy * width + xx) * 4;

  const i00 = idx(x0, y0);
  const i10 = idx(x1, y0);
  const i01 = idx(x0, y1);
  const i11 = idx(x1, y1);

  const a00 = imageData.data[i00 + 3] ?? 0;
  const a10 = imageData.data[i10 + 3] ?? 0;
  const a01 = imageData.data[i01 + 3] ?? 0;
  const a11 = imageData.data[i11 + 3] ?? 0;
  const alpha0 = a00 * (1 - tx) + a10 * tx;
  const alpha1 = a01 * (1 - tx) + a11 * tx;
  const alpha = alpha0 * (1 - ty) + alpha1 * ty;
  if (alpha <= 0) return [0, 0, 0, 0];

  const samplePremulChannel = (channel: number): number => {
    const c00 = (imageData.data[i00 + channel] ?? 0) * (a00 / 255);
    const c10 = (imageData.data[i10 + channel] ?? 0) * (a10 / 255);
    const c01 = (imageData.data[i01 + channel] ?? 0) * (a01 / 255);
    const c11 = (imageData.data[i11 + channel] ?? 0) * (a11 / 255);
    const c0 = c00 * (1 - tx) + c10 * tx;
    const c1 = c01 * (1 - tx) + c11 * tx;
    return c0 * (1 - ty) + c1 * ty;
  };

  const alphaNorm = alpha / 255;
  if (alphaNorm <= 1e-8) return [0, 0, 0, 0];
  const invAlpha = 1 / alphaNorm;
  return [
    clampByte(samplePremulChannel(0) * invAlpha),
    clampByte(samplePremulChannel(1) * invAlpha),
    clampByte(samplePremulChannel(2) * invAlpha),
    clampByte(alpha),
  ];
}

const EDGE_AA_SUBPIXEL_OFFSETS: ReadonlyArray<TransformPoint> = [
  { x: -0.25, y: -0.25 },
  { x: 0.25, y: -0.25 },
  { x: -0.25, y: 0.25 },
  { x: 0.25, y: 0.25 },
];
const EDGE_AA_THRESHOLD = 0.75;

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, value));
}

function blendSourceOverPixel(
  imageData: ImageData,
  pixelIndex: number,
  srcR: number,
  srcG: number,
  srcB: number,
  srcA: number
): void {
  const clampedSrcA = clampByte(srcA);
  if (clampedSrcA <= 0) return;
  const srcAlpha = clampedSrcA / 255;

  const dstR = imageData.data[pixelIndex] ?? 0;
  const dstG = imageData.data[pixelIndex + 1] ?? 0;
  const dstB = imageData.data[pixelIndex + 2] ?? 0;
  const dstAByte = imageData.data[pixelIndex + 3] ?? 0;
  const dstAlpha = dstAByte / 255;

  const outAlpha = srcAlpha + dstAlpha * (1 - srcAlpha);
  if (outAlpha <= 1e-8) {
    imageData.data[pixelIndex] = 0;
    imageData.data[pixelIndex + 1] = 0;
    imageData.data[pixelIndex + 2] = 0;
    imageData.data[pixelIndex + 3] = 0;
    return;
  }

  const outPremulR = srcR * srcAlpha + dstR * dstAlpha * (1 - srcAlpha);
  const outPremulG = srcG * srcAlpha + dstG * dstAlpha * (1 - srcAlpha);
  const outPremulB = srcB * srcAlpha + dstB * dstAlpha * (1 - srcAlpha);
  const unpremul = 1 / outAlpha;

  imageData.data[pixelIndex] = clampByte(outPremulR * unpremul);
  imageData.data[pixelIndex + 1] = clampByte(outPremulG * unpremul);
  imageData.data[pixelIndex + 2] = clampByte(outPremulB * unpremul);
  imageData.data[pixelIndex + 3] = clampByte(outAlpha * 255);
}

function isInsideSourceBounds(
  point: TransformPoint,
  sourceBounds: TransformBounds,
  srcRight: number,
  srcBottom: number,
  boundaryPadding = 0
): boolean {
  return (
    point.x >= sourceBounds.x - boundaryPadding &&
    point.y >= sourceBounds.y - boundaryPadding &&
    point.x <= srcRight + boundaryPadding &&
    point.y <= srcBottom + boundaryPadding
  );
}

function shouldUseEdgeAA(
  point: TransformPoint,
  sourceBounds: TransformBounds,
  srcRight: number,
  srcBottom: number,
  boundaryPadding = 0
): boolean {
  if (!isInsideSourceBounds(point, sourceBounds, srcRight, srcBottom, boundaryPadding)) {
    return true;
  }
  const left = sourceBounds.x - boundaryPadding;
  const top = sourceBounds.y - boundaryPadding;
  const right = srcRight + boundaryPadding;
  const bottom = srcBottom + boundaryPadding;
  const minDistanceToEdge = Math.min(
    point.x - left,
    right - point.x,
    point.y - top,
    bottom - point.y
  );
  return minDistanceToEdge < EDGE_AA_THRESHOLD;
}

function sampleProjectivePixel(args: {
  inverse: readonly number[];
  dstX: number;
  dstY: number;
  sourceImage: ImageData;
  sourceBounds: TransformBounds;
  srcRight: number;
  srcBottom: number;
  selectionMask: ImageData | null;
  sourceEdgePadding: number;
  clampSourceSamplingToBounds: boolean;
}): [number, number, number, number] {
  const samplingBounds = args.clampSourceSamplingToBounds
    ? {
        minX: args.sourceBounds.x,
        minY: args.sourceBounds.y,
        maxX: args.srcRight,
        maxY: args.srcBottom,
      }
    : null;
  const centerProjected = projectPointByHomography(args.inverse, {
    x: args.dstX,
    y: args.dstY,
  });
  if (
    centerProjected &&
    !shouldUseEdgeAA(
      centerProjected,
      args.sourceBounds,
      args.srcRight,
      args.srcBottom,
      args.sourceEdgePadding
    )
  ) {
    const maskAlpha = args.selectionMask
      ? sampleBilinearAlpha(args.selectionMask, centerProjected.x, centerProjected.y)
      : 255;
    if (maskAlpha <= 0) return [0, 0, 0, 0];
    const [r, g, b, a] = sampleBilinearRgba(
      args.sourceImage,
      centerProjected.x,
      centerProjected.y,
      samplingBounds
    );
    const mixedAlpha = a * (maskAlpha / 255);
    if (mixedAlpha <= 0) return [0, 0, 0, 0];
    return [r, g, b, mixedAlpha];
  }

  let accumPremulR = 0;
  let accumPremulG = 0;
  let accumPremulB = 0;
  let accumAlpha = 0;

  for (const offset of EDGE_AA_SUBPIXEL_OFFSETS) {
    const projected = projectPointByHomography(args.inverse, {
      x: args.dstX + offset.x,
      y: args.dstY + offset.y,
    });
    if (!projected) continue;
    if (
      !isInsideSourceBounds(
        projected,
        args.sourceBounds,
        args.srcRight,
        args.srcBottom,
        args.sourceEdgePadding
      )
    ) {
      continue;
    }
    const maskAlpha = args.selectionMask
      ? sampleBilinearAlpha(args.selectionMask, projected.x, projected.y)
      : 255;
    if (maskAlpha <= 0) continue;

    const [r, g, b, a] = sampleBilinearRgba(
      args.sourceImage,
      projected.x,
      projected.y,
      samplingBounds
    );
    const mixedAlpha = a * (maskAlpha / 255);
    if (mixedAlpha <= 0) continue;
    const alphaNorm = mixedAlpha / 255;
    accumPremulR += r * alphaNorm;
    accumPremulG += g * alphaNorm;
    accumPremulB += b * alphaNorm;
    accumAlpha += mixedAlpha;
  }

  const sampleCount = EDGE_AA_SUBPIXEL_OFFSETS.length;
  if (sampleCount <= 0) return [0, 0, 0, 0];
  const outAlpha = accumAlpha / sampleCount;
  if (outAlpha <= 0) return [0, 0, 0, 0];

  const premulR = accumPremulR / sampleCount;
  const premulG = accumPremulG / sampleCount;
  const premulB = accumPremulB / sampleCount;
  const unpremulScale = 255 / outAlpha;

  return [
    clampByte(premulR * unpremulScale),
    clampByte(premulG * unpremulScale),
    clampByte(premulB * unpremulScale),
    clampByte(outAlpha),
  ];
}

function renderProjectiveTransformedImage(args: {
  sourceImage: ImageData;
  sourceBounds: TransformBounds;
  quad: TransformPoint[];
  selectionMask: ImageData | null;
  baseImage?: ImageData | null;
  selectionProfile?: TransformSelectionProfile;
}): ImageData {
  const hasBaseImage = !!args.baseImage;
  const output = args.baseImage ? cloneImageData(args.baseImage) : cloneImageData(args.sourceImage);
  if (!args.baseImage) {
    applyMaskClear(output, args.selectionMask);
  }
  if (!args.baseImage && !args.selectionMask) {
    clearRectInImageData(output, args.sourceBounds);
  }

  const sourceQuad = createQuadFromBounds(args.sourceBounds);
  const forward = solveHomography(sourceQuad, args.quad);
  const inverse = forward ? invertHomography(forward) : null;
  if (!inverse) {
    return output;
  }

  const dstBounds = clampBoundsToCanvas(
    {
      x: Math.floor(Math.min(...args.quad.map((point) => point.x))),
      y: Math.floor(Math.min(...args.quad.map((point) => point.y))),
      width:
        Math.ceil(Math.max(...args.quad.map((point) => point.x))) -
        Math.floor(Math.min(...args.quad.map((point) => point.x))),
      height:
        Math.ceil(Math.max(...args.quad.map((point) => point.y))) -
        Math.floor(Math.min(...args.quad.map((point) => point.y))),
    },
    output.width,
    output.height
  );
  const srcRight = args.sourceBounds.x + args.sourceBounds.width - 1;
  const srcBottom = args.sourceBounds.y + args.sourceBounds.height - 1;
  const clampSourceSamplingToBounds =
    hasBaseImage && (args.selectionProfile ?? 'hard-rect') === 'hard-rect';
  const sourceEdgePadding = clampSourceSamplingToBounds
    ? HARD_RECT_PROJECTIVE_SOURCE_EDGE_PADDING_PX
    : 0;
  const dstRight = dstBounds.x + dstBounds.width;
  const dstBottom = dstBounds.y + dstBounds.height;

  for (let y = Math.floor(dstBounds.y); y < dstBottom; y += 1) {
    for (let x = Math.floor(dstBounds.x); x < dstRight; x += 1) {
      const [r, g, b, a] = sampleProjectivePixel({
        inverse,
        dstX: x,
        dstY: y,
        sourceImage: args.sourceImage,
        sourceBounds: args.sourceBounds,
        srcRight,
        srcBottom,
        selectionMask: args.selectionMask,
        sourceEdgePadding,
        clampSourceSamplingToBounds,
      });
      if (a <= 0) continue;
      const outIndex = (y * output.width + x) * 4;
      if (hasBaseImage) {
        blendSourceOverPixel(output, outIndex, r, g, b, a);
      } else {
        output.data[outIndex] = Math.round(r);
        output.data[outIndex + 1] = Math.round(g);
        output.data[outIndex + 2] = Math.round(b);
        output.data[outIndex + 3] = Math.round(a);
      }
    }
  }

  return output;
}

function transformSelectionMaskProjective(args: {
  selectionMask: ImageData;
  sourceBounds: TransformBounds;
  quad: TransformPoint[];
}): ImageData {
  const sourceQuad = createQuadFromBounds(args.sourceBounds);
  const isIdentity =
    args.quad.length === sourceQuad.length &&
    args.quad.every((point, index) => {
      const src = sourceQuad[index];
      if (!src) return false;
      return Math.abs(point.x - src.x) <= 1e-6 && Math.abs(point.y - src.y) <= 1e-6;
    });
  if (isIdentity) {
    return new ImageData(
      new Uint8ClampedArray(args.selectionMask.data),
      args.selectionMask.width,
      args.selectionMask.height
    );
  }

  const output = new ImageData(args.selectionMask.width, args.selectionMask.height);
  const forward = solveHomography(sourceQuad, args.quad);
  const inverse = forward ? invertHomography(forward) : null;
  if (!inverse) {
    return output;
  }

  const dstBounds = clampBoundsToCanvas(
    {
      x: Math.floor(Math.min(...args.quad.map((point) => point.x))),
      y: Math.floor(Math.min(...args.quad.map((point) => point.y))),
      width:
        Math.ceil(Math.max(...args.quad.map((point) => point.x))) -
        Math.floor(Math.min(...args.quad.map((point) => point.x))),
      height:
        Math.ceil(Math.max(...args.quad.map((point) => point.y))) -
        Math.floor(Math.min(...args.quad.map((point) => point.y))),
    },
    output.width,
    output.height
  );
  const srcRight = args.sourceBounds.x + args.sourceBounds.width - 1;
  const srcBottom = args.sourceBounds.y + args.sourceBounds.height - 1;
  const dstRight = dstBounds.x + dstBounds.width;
  const dstBottom = dstBounds.y + dstBounds.height;

  for (let y = Math.floor(dstBounds.y); y < dstBottom; y += 1) {
    for (let x = Math.floor(dstBounds.x); x < dstRight; x += 1) {
      const projected = projectPointByHomography(inverse, { x, y });
      if (!projected) continue;
      if (
        projected.x < args.sourceBounds.x ||
        projected.y < args.sourceBounds.y ||
        projected.x > srcRight ||
        projected.y > srcBottom
      ) {
        continue;
      }
      const alpha = sampleBilinearAlpha(args.selectionMask, projected.x, projected.y);
      if (alpha <= 0) continue;
      const outIndex = (y * output.width + x) * 4;
      const nextAlpha = Math.max(output.data[outIndex + 3] ?? 0, Math.round(alpha));
      output.data[outIndex] = 0;
      output.data[outIndex + 1] = 0;
      output.data[outIndex + 2] = 0;
      output.data[outIndex + 3] = nextAlpha;
    }
  }
  return output;
}

function maskBounds(mask: ImageData): TransformBounds | null {
  return computeAlphaBounds(mask);
}

function isCornerHandle(handle: TransformHandleKind): boolean {
  return (
    handle === 'corner-tl' ||
    handle === 'corner-tr' ||
    handle === 'corner-br' ||
    handle === 'corner-bl'
  );
}

function isEdgeHandle(handle: TransformHandleKind): boolean {
  return (
    handle === 'edge-top' ||
    handle === 'edge-right' ||
    handle === 'edge-bottom' ||
    handle === 'edge-left'
  );
}

function isLeftHandle(handle: TransformHandleKind): boolean {
  return handle === 'corner-tl' || handle === 'corner-bl' || handle === 'edge-left';
}

function isRightHandle(handle: TransformHandleKind): boolean {
  return handle === 'corner-tr' || handle === 'corner-br' || handle === 'edge-right';
}

function isTopHandle(handle: TransformHandleKind): boolean {
  return handle === 'corner-tl' || handle === 'corner-tr' || handle === 'edge-top';
}

function isBottomHandle(handle: TransformHandleKind): boolean {
  return handle === 'corner-bl' || handle === 'corner-br' || handle === 'edge-bottom';
}

function isHorizontalEdgeHandle(handle: TransformHandleKind): boolean {
  return handle === 'edge-left' || handle === 'edge-right';
}

function isVerticalEdgeHandle(handle: TransformHandleKind): boolean {
  return handle === 'edge-top' || handle === 'edge-bottom';
}

function remapPivotFromBounds(params: {
  pivot: TransformPoint;
  fromBounds: TransformBounds;
  toBounds: TransformBounds;
}): TransformPoint {
  const fromCenterX = params.fromBounds.x + params.fromBounds.width * 0.5;
  const fromCenterY = params.fromBounds.y + params.fromBounds.height * 0.5;
  const toCenterX = params.toBounds.x + params.toBounds.width * 0.5;
  const toCenterY = params.toBounds.y + params.toBounds.height * 0.5;
  const fromWidth = Math.max(1e-6, params.fromBounds.width);
  const fromHeight = Math.max(1e-6, params.fromBounds.height);
  const offsetXRatio = (params.pivot.x - fromCenterX) / fromWidth;
  const offsetYRatio = (params.pivot.y - fromCenterY) / fromHeight;
  return {
    x: toCenterX + offsetXRatio * params.toBounds.width,
    y: toCenterY + offsetYRatio * params.toBounds.height,
  };
}

function resolvePivotSnapTarget(params: {
  point: TransformPoint;
  quad: readonly TransformPoint[];
  scale: number;
}): TransformPoint {
  const safeScale = Number.isFinite(params.scale) && params.scale > 0 ? params.scale : 1;
  const snapRadius = PIVOT_SNAP_RADIUS_SCREEN_PX / safeScale;
  const snapRadiusSq = snapRadius * snapRadius;
  const center = computeQuadCenter(params.quad);
  const candidates = [center, ...getCornerAndEdgeHandles(params.quad).map((item) => item.point)];
  let bestPoint: TransformPoint | null = null;
  let bestDistanceSq = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    const dx = params.point.x - candidate.x;
    const dy = params.point.y - candidate.y;
    const distanceSq = dx * dx + dy * dy;
    if (distanceSq > snapRadiusSq || distanceSq >= bestDistanceSq) {
      continue;
    }
    bestPoint = candidate;
    bestDistanceSq = distanceSq;
  }
  return bestPoint ? clonePoint(bestPoint) : clonePoint(params.point);
}

function resolveInitialProportionalScaleAxis(args: {
  handle: TransformHandleKind;
  baseBounds: TransformBounds;
  nextBounds: TransformBounds;
}): 'x' | 'y' {
  if (args.handle === 'edge-left' || args.handle === 'edge-right') {
    return 'x';
  }
  if (args.handle === 'edge-top' || args.handle === 'edge-bottom') {
    return 'y';
  }
  const baseWidth = Math.max(1e-6, args.baseBounds.width);
  const baseHeight = Math.max(1e-6, args.baseBounds.height);
  const widthScaleDelta = Math.abs(args.nextBounds.width / baseWidth - 1);
  const heightScaleDelta = Math.abs(args.nextBounds.height / baseHeight - 1);
  return widthScaleDelta >= heightScaleDelta ? 'x' : 'y';
}

function isWarpHandle(handle: TransformHandleKind): boolean {
  return handle.startsWith('warp-anchor-') || handle.startsWith('warp-handle-');
}

function parseWarpAnchorIndex(handle: TransformHandleKind): number | null {
  if (!handle.startsWith('warp-anchor-')) return null;
  const rawIndex = Number.parseInt(handle.slice('warp-anchor-'.length), 10);
  if (!Number.isInteger(rawIndex)) return null;
  return rawIndex;
}

function parseWarpBezierHandle(
  handle: TransformHandleKind
): { cornerId: WarpCornerId; side: 'in' | 'out' } | null {
  if (!handle.startsWith('warp-handle-')) return null;
  const parts = handle.split('-');
  if (parts.length !== 4) return null;
  const cornerId = parts[2];
  const side = parts[3];
  if (
    (cornerId === 'tl' || cornerId === 'tr' || cornerId === 'br' || cornerId === 'bl') &&
    (side === 'in' || side === 'out')
  ) {
    return { cornerId, side };
  }
  return null;
}

function shouldUseWarpRender(session: TransformSessionState): boolean {
  return session.modeLock === 'warp' || !isWarpDefaultForQuad(session.warp, session.quad);
}

function cloneSelectionPreviewPaths(
  paths: readonly (readonly PreviewPathPoint[])[]
): PreviewSelectionPaths {
  return paths.map((path) => path.map((point) => ({ x: point.x, y: point.y })));
}

function projectSelectionPreviewPaths(
  session: TransformSessionState
): PreviewSelectionPaths | null {
  if (!session.selectionBefore?.hasSelection || session.selectionBefore.selectionPath.length <= 0) {
    return null;
  }
  const sourcePaths = session.selectionBefore.selectionPath;
  const sourceQuad = createQuadFromBounds(session.sourceBounds);
  const homography = solveHomography(sourceQuad, session.quad);
  if (!homography) {
    return cloneSelectionPreviewPaths(sourcePaths);
  }
  return sourcePaths.map((path) =>
    path
      .map(
        (point) =>
          projectPointByHomography(homography, { x: point.x, y: point.y }) ?? {
            x: point.x,
            y: point.y,
          }
      )
      .map((point) => ({ x: point.x, y: point.y }))
  );
}

function resolveSelectionPreviewPaths(
  session: TransformSessionState
): PreviewSelectionPaths | null {
  if (!session.selectionBefore?.hasSelection || session.selectionBefore.selectionPath.length <= 0) {
    return null;
  }
  const selectionMask = session.selectionBefore.selectionMask;
  if (!selectionMask) {
    return projectSelectionPreviewPaths(session);
  }
  if (isNoOpTransformSession(session)) {
    return cloneSelectionPreviewPaths(session.selectionBefore.selectionPath);
  }

  const useWarp = shouldUseWarpRender(session);
  const transformedMask = useWarp
    ? transformSelectionMaskWarp({
        selectionMask,
        sourceBounds: session.sourceBounds,
        warp: session.warp,
        subdivisionsX: 48,
        subdivisionsY: 48,
      })
    : transformSelectionMaskProjective({
        selectionMask,
        sourceBounds: session.sourceBounds,
        quad: session.quad,
      });
  const tracedPaths = traceMaskToPaths(transformedMask);
  if (tracedPaths.length > 0) {
    return cloneSelectionPreviewPaths(tracedPaths);
  }
  return projectSelectionPreviewPaths(session);
}

function resolveCornerIndex(handle: TransformHandleKind): number | null {
  switch (handle) {
    case 'corner-tl':
      return 0;
    case 'corner-tr':
      return 1;
    case 'corner-br':
      return 2;
    case 'corner-bl':
      return 3;
    default:
      return null;
  }
}

export function useFreeTransformTool({
  currentTool,
  setTool,
  activeLayerId,
  selectedLayerIds,
  layers,
  width,
  height,
  scale,
  layerRendererRef,
  gpuDisplayActive,
  onBeforeCanvasMutation,
  compositeAndRender,
  markLayerDirty,
  updateThumbnail,
  gpuTransformPipelineV1Enabled = false,
  gpuTransformWarpV1Enabled = false,
  renderGpuTransformPreview,
  commitGpuTransform,
  clearGpuTransformPreview,
  transformGpuSelectionMask,
  onGpuTransformFallback,
}: UseFreeTransformToolParams) {
  const { t } = useI18n();
  const pushToast = useToastStore((s) => s.pushToast);
  const markDocumentDirty = useDocumentStore((s) => s.markDirty);
  const pushTransform = useHistoryStore((s) => s.pushTransform);

  const [session, setSession] = useState<TransformSessionState | null>(null);
  const [dragState, setDragState] = useState<DragState | null>(null);
  const [hoverHandle, setHoverHandle] = useState<TransformHandleKind>('none');

  const sessionRef = useRef<TransformSessionState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const hoverHandleRef = useRef<TransformHandleKind>('none');
  const sourceMapRef = useRef<Map<string, TransformLayerSource>>(new Map());
  const prevToolRef = useRef<ToolType | null>(currentTool);
  const prevObservedToolRef = useRef<ToolType>(currentTool);
  const prevObservedLayerRef = useRef<string | null>(activeLayerId);
  const autoCommitRef = useRef(false);
  const suppressNextDoubleClickCommitRef = useRef(false);
  const gpuPreviewRafRef = useRef<number | null>(null);
  const pendingGpuPreviewSessionRef = useRef<TransformSessionState | null>(null);
  const gpuTransformSourceIdsRef = useRef<Set<string>>(new Set());
  const warpPreviewMaxSubdivisionsRef = useRef<number | null>(null);

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  useEffect(() => {
    dragRef.current = dragState;
  }, [dragState]);

  const setHoverHandleIfChanged = useCallback((nextHandle: TransformHandleKind) => {
    if (hoverHandleRef.current === nextHandle) return;
    hoverHandleRef.current = nextHandle;
    setHoverHandle(nextHandle);
  }, []);

  const cancelScheduledGpuPreview = useCallback(() => {
    if (gpuPreviewRafRef.current !== null) {
      logGpuTransformDiag('FreeTransform', 'cancelScheduledGpuPreview', {
        rafId: gpuPreviewRafRef.current,
      });
      window.cancelAnimationFrame(gpuPreviewRafRef.current);
      gpuPreviewRafRef.current = null;
    }
    pendingGpuPreviewSessionRef.current = null;
  }, []);

  const releaseGpuTransformSources = useCallback(
    (reason: string = 'unspecified') => {
      const sourceIds = Array.from(gpuTransformSourceIdsRef.current);
      if (sourceIds.length > 0) {
        logGpuTransformDiag('FreeTransform', 'releaseGpuTransformSources', {
          reason,
          sourceIdCount: sourceIds.length,
        });
      }
      clearGpuTransformPreview?.(Array.from(gpuTransformSourceIdsRef.current), reason);
      gpuTransformSourceIdsRef.current.clear();
    },
    [clearGpuTransformPreview]
  );

  const notifyGpuFallback = useCallback(
    (reason: string, error?: unknown) => {
      logGpuTransformDiag('FreeTransform', 'notifyGpuFallback', {
        reason,
        hasError: error !== undefined,
        errorName: error instanceof Error ? error.name : undefined,
        errorMessage: error instanceof Error ? error.message : undefined,
      });
      onGpuTransformFallback?.(reason, error);
    },
    [onGpuTransformFallback]
  );

  const canUseGpuProjectivePath = useCallback(
    (target: TransformSessionState, requireCommit: boolean): boolean => {
      const fail = (reason: string): false => {
        logGpuTransformDiag('FreeTransform', 'canUseGpuProjectivePath:false', {
          reason,
          requireCommit,
          ...buildGpuTransformSessionDiagPayload(target),
          hasRenderGpuTransformPreview: !!renderGpuTransformPreview,
          hasClearGpuTransformPreview: !!clearGpuTransformPreview,
          hasCommitGpuTransform: !!commitGpuTransform,
          gpuDisplayActive,
          gpuTransformPipelineV1Enabled,
          gpuTransformWarpV1Enabled,
        });
        return false;
      };
      if (!gpuTransformPipelineV1Enabled) return fail('pipeline-disabled');
      if (!gpuDisplayActive) return fail('gpu-display-inactive');
      const useWarp = shouldUseWarpRender(target);
      if (useWarp && !gpuTransformWarpV1Enabled) return fail('warp-gpu-disabled');
      if (target.targetLayerIds.length !== 1) return fail('layer-count-not-supported');
      if (!renderGpuTransformPreview || !clearGpuTransformPreview) {
        return fail('preview-api-missing');
      }
      if (requireCommit && !commitGpuTransform) return fail('commit-api-missing');
      logGpuTransformDiag('FreeTransform', 'canUseGpuProjectivePath:true', {
        requireCommit,
        ...buildGpuTransformSessionDiagPayload(target),
      });
      return true;
    },
    [
      clearGpuTransformPreview,
      commitGpuTransform,
      gpuDisplayActive,
      gpuTransformPipelineV1Enabled,
      gpuTransformWarpV1Enabled,
      renderGpuTransformPreview,
    ]
  );

  const resolveGpuTransformLayerPayload = useCallback(
    (
      target: TransformSessionState,
      layerId: string,
      quality: GpuTransformQuality
    ): { transform: GpuTransformRenderParams; baseLayerCanvas: HTMLCanvasElement } | null => {
      const sourceEntry = sourceMapRef.current.get(layerId);
      if (!sourceEntry) {
        logGpuTransformDiag('FreeTransform', 'resolveGpuTransformLayerPayload:fail', {
          reason: 'source-entry-missing',
          layerId,
          quality,
          ...buildGpuTransformSessionDiagPayload(target),
        });
        return null;
      }

      const hasSplitSelectionSource =
        !!target.selectionBefore?.hasSelection &&
        !!sourceEntry.baseImage &&
        !!sourceEntry.floatingImage;
      const useWarp = shouldUseWarpRender(target);
      const previewMaxSubdivisions =
        quality === 'preview' && useWarp
          ? (warpPreviewMaxSubdivisionsRef.current ?? undefined)
          : undefined;
      const useSelectionMask = !!target.selectionBefore?.hasSelection && !hasSplitSelectionSource;
      const clampSourceSamplingToBounds =
        !hasSplitSelectionSource || target.selectionProfile === 'hard-rect';
      const sourceEdgePaddingPx = clampSourceSamplingToBounds
        ? useWarp
          ? HARD_RECT_WARP_SOURCE_EDGE_PADDING_PX
          : HARD_RECT_PROJECTIVE_SOURCE_EDGE_PADDING_PX
        : 0;

      const sourceImage = hasSplitSelectionSource
        ? sourceEntry.floatingImage
        : sourceEntry.beforeImage;
      if (!sourceImage) {
        logGpuTransformDiag('FreeTransform', 'resolveGpuTransformLayerPayload:fail', {
          reason: 'source-image-missing',
          layerId,
          quality,
          hasSplitSelectionSource,
          ...buildGpuTransformSessionDiagPayload(target),
        });
        return null;
      }

      if (!sourceEntry.gpuSourceCanvas) {
        sourceEntry.gpuSourceCanvas = createGpuCanvasFromImageData(sourceImage);
      }

      if (!sourceEntry.gpuBaseImage) {
        sourceEntry.gpuBaseImage = hasSplitSelectionSource
          ? sourceEntry.baseImage
          : buildProjectiveBaseImage(sourceEntry.beforeImage, target.sourceBounds);
      }
      if (!sourceEntry.gpuBaseImage) {
        logGpuTransformDiag('FreeTransform', 'resolveGpuTransformLayerPayload:fail', {
          reason: 'gpu-base-image-missing',
          layerId,
          quality,
          hasSplitSelectionSource,
          ...buildGpuTransformSessionDiagPayload(target),
        });
        return null;
      }
      if (!sourceEntry.gpuBaseCanvas) {
        sourceEntry.gpuBaseCanvas = createGpuCanvasFromImageData(sourceEntry.gpuBaseImage);
      }

      const sourceId = `${target.sessionId}:${layerId}`;
      gpuTransformSourceIdsRef.current.add(sourceId);
      const transform = useWarp
        ? buildWarpGpuTransformParams({
            layerId,
            sourceId,
            sourceCanvas: sourceEntry.gpuSourceCanvas,
            sourceBounds: target.sourceBounds,
            warp: target.warp,
            useSelectionMask,
            sourceEdgePaddingPx,
            clampSourceSamplingToBounds,
            quality,
            canvasWidth: width,
            canvasHeight: height,
            previewMaxSubdivisions,
          })
        : buildProjectiveGpuTransformParams({
            layerId,
            sourceId,
            sourceCanvas: sourceEntry.gpuSourceCanvas,
            sourceBounds: target.sourceBounds,
            quad: target.quad,
            useSelectionMask,
            sourceEdgePaddingPx,
            clampSourceSamplingToBounds,
            quality,
            canvasWidth: width,
            canvasHeight: height,
          });
      if (!transform) {
        logGpuTransformDiag('FreeTransform', 'resolveGpuTransformLayerPayload:fail', {
          reason: useWarp ? 'build-warp-transform-failed' : 'build-projective-transform-failed',
          layerId,
          quality,
          useWarp,
          ...buildGpuTransformSessionDiagPayload(target),
        });
        return null;
      }
      transform.baseLayerCanvas = sourceEntry.gpuBaseCanvas;
      logGpuTransformDiag('FreeTransform', 'resolveGpuTransformLayerPayload:success', {
        layerId,
        quality,
        sourceId,
        useWarp,
        sourceEdgePaddingPx,
        clampSourceSamplingToBounds,
        dirtyRect: transform.dirtyRect,
      });
      return {
        transform,
        baseLayerCanvas: sourceEntry.gpuBaseCanvas,
      };
    },
    [height, width]
  );

  const renderGpuProjectivePreview = useCallback(
    (target: TransformSessionState, quality: GpuTransformQuality = 'preview'): boolean => {
      if (!renderGpuTransformPreview) {
        logGpuTransformDiag('FreeTransform', 'renderGpuProjectivePreview:fail', {
          reason: 'render-callback-missing',
          quality,
          ...buildGpuTransformSessionDiagPayload(target),
        });
        return false;
      }
      logGpuTransformDiag('FreeTransform', 'renderGpuProjectivePreview:start', {
        quality,
        ...buildGpuTransformSessionDiagPayload(target),
      });
      const transforms: GpuTransformRenderParams[] = [];
      for (const layerId of target.targetLayerIds) {
        const payload = resolveGpuTransformLayerPayload(target, layerId, quality);
        if (!payload) {
          notifyGpuFallback('gpu-transform-preview-payload');
          return false;
        }
        transforms.push(payload.transform);
      }
      if (transforms.length <= 0) return false;

      try {
        const rendered = renderGpuTransformPreview({
          activeLayerId: target.targetLayerIds[0] ?? null,
          transforms,
        });
        if (!rendered) {
          notifyGpuFallback('gpu-transform-preview-render');
          logGpuTransformDiag('FreeTransform', 'renderGpuProjectivePreview:fail', {
            reason: 'render-returned-false',
            quality,
            ...buildGpuTransformSessionDiagPayload(target),
          });
        } else {
          logGpuTransformDiag('FreeTransform', 'renderGpuProjectivePreview:success', {
            quality,
            transformCount: transforms.length,
            ...buildGpuTransformSessionDiagPayload(target),
          });
        }
        return rendered;
      } catch (error) {
        notifyGpuFallback('gpu-transform-preview-exception', error);
        logGpuTransformDiag('FreeTransform', 'renderGpuProjectivePreview:exception', {
          quality,
          errorName: error instanceof Error ? error.name : undefined,
          errorMessage: error instanceof Error ? error.message : String(error),
          ...buildGpuTransformSessionDiagPayload(target),
        });
        return false;
      }
    },
    [notifyGpuFallback, renderGpuTransformPreview, resolveGpuTransformLayerPayload]
  );

  const applyPreviewCpu = useCallback(
    (target: TransformSessionState, quality: 'preview' | 'commit' = 'preview') => {
      const renderer = layerRendererRef.current;
      if (!renderer) {
        logGpuTransformDiag('FreeTransform', 'applyPreviewCpu:fail', {
          reason: 'renderer-missing',
          quality,
          ...buildGpuTransformSessionDiagPayload(target),
        });
        return false;
      }

      const selectionMask = target.selectionBefore?.hasSelection
        ? target.selectionBefore.selectionMask
        : null;
      const hasSelection = !!selectionMask;
      const isIdentity = isIdentityQuadForBounds(target.quad, target.sourceBounds);
      const useWarp = shouldUseWarpRender(target);
      const subdivisions = quality === 'commit' ? 48 : 24;
      logGpuTransformDiag('FreeTransform', 'applyPreviewCpu:start', {
        quality,
        hasSelection,
        isIdentity,
        useWarp,
        subdivisions,
        ...buildGpuTransformSessionDiagPayload(target),
      });

      for (const layerId of target.targetLayerIds) {
        const sourceEntry = sourceMapRef.current.get(layerId);
        if (!sourceEntry) continue;
        let nextImage: ImageData;
        if (hasSelection && sourceEntry.baseImage && sourceEntry.floatingImage) {
          if (isIdentity && !useWarp) {
            nextImage = cloneImageData(sourceEntry.beforeImage);
          } else if (useWarp) {
            nextImage = renderWarpTransformedImage({
              sourceImage: sourceEntry.floatingImage,
              sourceBounds: target.sourceBounds,
              warp: target.warp,
              selectionMask: null,
              baseImage: sourceEntry.baseImage,
              selectionProfile: target.selectionProfile,
              subdivisionsX: subdivisions,
              subdivisionsY: subdivisions,
            });
          } else {
            nextImage = renderProjectiveTransformedImage({
              sourceImage: sourceEntry.floatingImage,
              sourceBounds: target.sourceBounds,
              quad: target.quad,
              selectionMask: null,
              baseImage: sourceEntry.baseImage,
              selectionProfile: target.selectionProfile,
            });
          }
        } else {
          if (useWarp) {
            const clearedBase = cloneImageData(sourceEntry.beforeImage);
            clearRectInImageData(clearedBase, target.sourceBounds);
            nextImage = renderWarpTransformedImage({
              sourceImage: sourceEntry.beforeImage,
              sourceBounds: target.sourceBounds,
              warp: target.warp,
              selectionMask: null,
              baseImage: clearedBase,
              subdivisionsX: subdivisions,
              subdivisionsY: subdivisions,
            });
          } else {
            nextImage = renderProjectiveTransformedImage({
              sourceImage: sourceEntry.beforeImage,
              sourceBounds: target.sourceBounds,
              quad: target.quad,
              selectionMask: null,
            });
          }
        }
        renderer.setLayerImageData(layerId, nextImage);
      }
      markLayerDirty(target.targetLayerIds);
      compositeAndRender();
      logGpuTransformDiag('FreeTransform', 'applyPreviewCpu:success', {
        quality,
        useWarp,
        ...buildGpuTransformSessionDiagPayload(target),
      });
      return true;
    },
    [compositeAndRender, layerRendererRef, markLayerDirty]
  );

  const applyPreview = useCallback(
    (target: TransformSessionState, quality: 'preview' | 'commit' = 'preview') => {
      const canUseGpuPreview = quality === 'preview' && canUseGpuProjectivePath(target, false);
      logGpuTransformDiag('FreeTransform', 'applyPreview:begin', {
        quality,
        canUseGpuPreview,
        ...buildGpuTransformSessionDiagPayload(target),
      });
      if (canUseGpuPreview) {
        const rendered = renderGpuProjectivePreview(target, quality);
        if (rendered) {
          logGpuTransformDiag('FreeTransform', 'applyPreview:gpu-success', {
            quality,
            ...buildGpuTransformSessionDiagPayload(target),
          });
          return true;
        }
        logGpuTransformDiag('FreeTransform', 'applyPreview:gpu-failed-fallback-cpu', {
          quality,
          ...buildGpuTransformSessionDiagPayload(target),
        });
        releaseGpuTransformSources('applyPreview:gpu-failed');
      } else if (quality === 'preview') {
        logGpuTransformDiag('FreeTransform', 'applyPreview:cpu-preview-release-gpu-sources', {
          quality,
          ...buildGpuTransformSessionDiagPayload(target),
        });
        releaseGpuTransformSources('applyPreview:preview-cpu-path');
      }
      return applyPreviewCpu(target, quality);
    },
    [
      applyPreviewCpu,
      canUseGpuProjectivePath,
      releaseGpuTransformSources,
      renderGpuProjectivePreview,
    ]
  );

  const scheduleGpuPreview = useCallback(
    (target: TransformSessionState): void => {
      pendingGpuPreviewSessionRef.current = target;
      logGpuTransformDiag('FreeTransform', 'scheduleGpuPreview:queue', {
        hasPendingRaf: gpuPreviewRafRef.current !== null,
        ...buildGpuTransformSessionDiagPayload(target),
      });
      if (gpuPreviewRafRef.current !== null) return;
      gpuPreviewRafRef.current = window.requestAnimationFrame(() => {
        gpuPreviewRafRef.current = null;
        const pending = pendingGpuPreviewSessionRef.current;
        pendingGpuPreviewSessionRef.current = null;
        if (!pending) {
          logGpuTransformDiag('FreeTransform', 'scheduleGpuPreview:raf-no-pending');
          return;
        }
        logGpuTransformDiag('FreeTransform', 'scheduleGpuPreview:raf-run', {
          ...buildGpuTransformSessionDiagPayload(pending),
        });
        if (canUseGpuProjectivePath(pending, false)) {
          const rendered = renderGpuProjectivePreview(pending, 'preview');
          if (rendered) {
            logGpuTransformDiag('FreeTransform', 'scheduleGpuPreview:raf-gpu-success', {
              ...buildGpuTransformSessionDiagPayload(pending),
            });
            return;
          }
          logGpuTransformDiag('FreeTransform', 'scheduleGpuPreview:raf-gpu-failed', {
            ...buildGpuTransformSessionDiagPayload(pending),
          });
          releaseGpuTransformSources('scheduleGpuPreview:raf-gpu-failed');
        } else {
          logGpuTransformDiag('FreeTransform', 'scheduleGpuPreview:raf-cpu-fallback', {
            ...buildGpuTransformSessionDiagPayload(pending),
          });
          releaseGpuTransformSources('scheduleGpuPreview:raf-cpu-fallback');
        }
        applyPreviewCpu(pending, 'preview');
      });
    },
    [
      applyPreviewCpu,
      canUseGpuProjectivePath,
      releaseGpuTransformSources,
      renderGpuProjectivePreview,
    ]
  );

  const restoreSource = useCallback(() => {
    cancelScheduledGpuPreview();
    releaseGpuTransformSources('restoreSource');
    const renderer = layerRendererRef.current;
    const current = sessionRef.current;
    if (!renderer || !current) return;
    logGpuTransformDiag('FreeTransform', 'restoreSource:start', {
      ...buildGpuTransformSessionDiagPayload(current),
    });
    for (const layerId of current.targetLayerIds) {
      const sourceEntry = sourceMapRef.current.get(layerId);
      if (!sourceEntry?.beforeImage) continue;
      renderer.setLayerImageData(layerId, sourceEntry.beforeImage);
    }
    markLayerDirty(current.targetLayerIds);
    compositeAndRender();
  }, [
    cancelScheduledGpuPreview,
    compositeAndRender,
    layerRendererRef,
    markLayerDirty,
    releaseGpuTransformSources,
  ]);

  const clearSession = useCallback(() => {
    const current = sessionRef.current;
    if (current) {
      logGpuTransformDiag('FreeTransform', 'clearSession:start', {
        ...buildGpuTransformSessionDiagPayload(current),
      });
    } else {
      logGpuTransformDiag('FreeTransform', 'clearSession:start', { sessionId: null });
    }
    cancelScheduledGpuPreview();
    releaseGpuTransformSources('clearSession');
    sourceMapRef.current.clear();
    setDragState(null);
    dragRef.current = null;
    setHoverHandleIfChanged('none');
    warpPreviewMaxSubdivisionsRef.current = null;
    suppressNextDoubleClickCommitRef.current = false;
    setSession(null);
    sessionRef.current = null;
  }, [cancelScheduledGpuPreview, releaseGpuTransformSources, setHoverHandleIfChanged]);
  const cleanupHandlersRef = useRef({
    restoreSource,
    clearSession,
  });

  useEffect(() => {
    cleanupHandlersRef.current = {
      restoreSource,
      clearSession,
    };
  }, [clearSession, restoreSource]);

  const resolveTargets = useCallback((): EditableTarget[] => {
    const renderer = layerRendererRef.current;
    if (!renderer) return [];
    const layerById = new Map(layers.map((layer) => [layer.id, layer]));
    const candidateIds =
      selectedLayerIds.length > 0 ? selectedLayerIds : activeLayerId ? [activeLayerId] : [];

    const targets: EditableTarget[] = [];
    for (const id of candidateIds) {
      const layer = layerById.get(id);
      if (!layer || !layer.visible || layer.locked || layer.type !== 'raster') continue;
      const beforeImage = renderer.getLayerImageData(id);
      if (!beforeImage) continue;
      targets.push({ id, beforeImage });
    }

    if (targets.length <= 0 && activeLayerId) {
      const layer = layerById.get(activeLayerId);
      if (layer && layer.visible && !layer.locked && layer.type === 'raster') {
        const beforeImage = renderer.getLayerImageData(activeLayerId);
        if (beforeImage) {
          targets.push({ id: activeLayerId, beforeImage });
        }
      }
    }

    return targets;
  }, [activeLayerId, layerRendererRef, layers, selectedLayerIds]);

  const openSession = useCallback(
    (options?: OpenSessionOptions): boolean => {
      logGpuTransformDiag('FreeTransform', 'openSession:start', {
        currentTool,
        activeLayerId,
        selectedLayerCount: selectedLayerIds.length,
        skipSetTool: options?.skipSetTool ?? false,
        gpuDisplayActive,
      });
      if (!gpuDisplayActive) {
        pushToast(t('transform.toast.gpuUnavailable'), { variant: 'error' });
        logGpuTransformDiag('FreeTransform', 'openSession:fail', {
          reason: 'gpu-display-inactive',
        });
        return false;
      }
      if (sessionRef.current) return true;

      const targets = resolveTargets();
      if (targets.length <= 0) {
        pushToast(t('transform.toast.noEditableTarget'), { variant: 'error' });
        logGpuTransformDiag('FreeTransform', 'openSession:fail', { reason: 'no-editable-target' });
        return false;
      }

      const selectionState = useSelectionStore.getState();
      if (selectionState.selectionMaskPending) {
        pushToast(t('transform.toast.emptyContent'), { variant: 'error' });
        logGpuTransformDiag('FreeTransform', 'openSession:fail', {
          reason: 'selection-mask-pending',
        });
        return false;
      }
      const transformSelectionMask = resolveTransformSelectionMask(selectionState);
      const selectionProfile: TransformSelectionProfile = selectionState.hasSelection
        ? resolveTransformSelectionProfile(selectionState.selectionPath)
        : 'hard-rect';

      let sourceBounds: TransformBounds | null = null;
      if (selectionState.hasSelection && transformSelectionMask) {
        const maskDrivenBounds = computeAlphaBounds(transformSelectionMask);
        if (maskDrivenBounds) {
          sourceBounds = clampBoundsToCanvas(maskDrivenBounds, width, height);
        } else if (selectionState.bounds) {
          sourceBounds = clampBoundsToCanvas(
            {
              x: selectionState.bounds.x,
              y: selectionState.bounds.y,
              width: selectionState.bounds.width,
              height: selectionState.bounds.height,
            },
            width,
            height
          );
        }
      } else {
        for (const target of targets) {
          sourceBounds = unionBounds(sourceBounds, computeAlphaBounds(target.beforeImage));
        }
      }

      if (!sourceBounds || sourceBounds.width <= 0 || sourceBounds.height <= 0) {
        pushToast(t('transform.toast.emptyContent'), { variant: 'error' });
        logGpuTransformDiag('FreeTransform', 'openSession:fail', { reason: 'empty-source-bounds' });
        return false;
      }

      let reusableFloatingSession: ReturnType<typeof bindFloatingSelectionSession> = null;
      const canReuseSingleLayerSession =
        targets.length === 1 && !!transformSelectionMask && selectionState.hasSelection;
      if (canReuseSingleLayerSession) {
        const targetLayerId = targets[0]?.id;
        if (targetLayerId && transformSelectionMask) {
          reusableFloatingSession = bindFloatingSelectionSession(
            targetLayerId,
            transformSelectionMask
          );
          if (!reusableFloatingSession && hasFloatingSelectionSessionStore()) {
            onBeforeCanvasMutation?.();
          }
        }
      } else if (hasFloatingSelectionSessionStore()) {
        onBeforeCanvasMutation?.();
      }

      sourceMapRef.current = new Map(
        targets.map((target) => {
          const sourceEntry: TransformLayerSource = {
            beforeImage: target.beforeImage,
            baseImage: null,
            floatingImage: null,
            gpuSourceCanvas: null,
            gpuBaseCanvas: null,
            gpuBaseImage: null,
          };
          if (selectionState.hasSelection && transformSelectionMask) {
            if (reusableFloatingSession && reusableFloatingSession.layerId === target.id) {
              sourceEntry.baseImage = cloneImageData(reusableFloatingSession.baseImage);
              sourceEntry.floatingImage = offsetImageData(
                reusableFloatingSession.floatingImage,
                reusableFloatingSession.offsetX,
                reusableFloatingSession.offsetY
              );
            } else {
              const split = splitImageBySelectionMask(target.beforeImage, transformSelectionMask);
              sourceEntry.baseImage = split.baseImage;
              sourceEntry.floatingImage = split.floatingImage;
            }
          }
          return [target.id, sourceEntry];
        })
      );

      const quad = createQuadFromBounds(sourceBounds);
      const warp = createDefaultWarpStateFromQuad(quad);
      const pivot = computeQuadCenter(quad);
      const snapshot = createTransformSnapshot({
        quad,
        warp,
        warpControlPoints: warp.anchors,
        pivot,
        modeLock: 'auto',
      });
      const entryTool =
        currentTool === 'transform' ? (prevToolRef.current ?? 'brush') : currentTool;
      prevToolRef.current = entryTool;

      const nextSession: TransformSessionState = {
        sessionId: createHistoryEntryId('transform-session'),
        targetLayerIds: targets.map((target) => target.id),
        sourceBounds,
        quad,
        warp,
        warpControlPoints: warp.anchors,
        pivot,
        modeLock: 'auto',
        linkEnabled: true,
        undoStack: [snapshot],
        redoStack: [],
        selectionProfile,
        selectionBefore: selectionState.hasSelection
          ? {
              hasSelection: selectionState.hasSelection,
              selectionMask: transformSelectionMask,
              selectionMaskPending: false,
              selectionPath: selectionState.selectionPath,
              bounds: selectionState.bounds,
            }
          : null,
        entryTool: entryTool ?? 'brush',
      };

      sessionRef.current = nextSession;
      setSession(nextSession);
      logGpuTransformDiag('FreeTransform', 'openSession:created', {
        ...buildGpuTransformSessionDiagPayload(nextSession),
        sourceBounds: nextSession.sourceBounds,
      });
      applyPreview(nextSession);

      if (!options?.skipSetTool && currentTool !== 'transform') {
        setTool('transform');
      }
      return true;
    },
    [
      applyPreview,
      currentTool,
      gpuDisplayActive,
      height,
      onBeforeCanvasMutation,
      pushToast,
      resolveTargets,
      setTool,
      t,
      width,
    ]
  );

  const commitSession = useCallback(
    async (options?: { restorePreviousTool?: boolean }): Promise<boolean> => {
      const current = sessionRef.current;
      const renderer = layerRendererRef.current;
      if (!current || !renderer) {
        logGpuTransformDiag('FreeTransform', 'commitSession:fail', {
          reason: 'session-or-renderer-missing',
        });
        return false;
      }
      cancelScheduledGpuPreview();
      const useWarp = shouldUseWarpRender(current);
      const isNoOpCommit = isNoOpTransformSession(current);
      const canUseGpuCommit = canUseGpuProjectivePath(current, true);
      let committedGpuTransform: GpuTransformRenderParams | null = null;
      logGpuTransformDiag('FreeTransform', 'commitSession:start', {
        useWarp,
        isNoOpCommit,
        canUseGpuCommit,
        ...buildGpuTransformSessionDiagPayload(current),
      });

      if (isNoOpCommit) {
        const selectionBefore = current.selectionBefore;
        if (selectionBefore) {
          useSelectionStore.getState().applySnapshot(cloneSelectionSnapshot(selectionBefore));
        }
        let wroteSharedSession = false;
        if (
          selectionBefore?.hasSelection &&
          selectionBefore.selectionMask &&
          current.targetLayerIds.length === 1
        ) {
          const layerId = current.targetLayerIds[0];
          const sourceEntry = layerId ? sourceMapRef.current.get(layerId) : null;
          if (layerId && sourceEntry?.baseImage && sourceEntry.floatingImage) {
            upsertFloatingSelectionSession({
              layerId,
              selectionMask: cloneImageData(selectionBefore.selectionMask),
              baseImage: cloneImageData(sourceEntry.baseImage),
              floatingImage: cloneImageData(sourceEntry.floatingImage),
              offsetX: 0,
              offsetY: 0,
              ownerTool: 'transform',
              canvasWidth: sourceEntry.beforeImage.width,
              canvasHeight: sourceEntry.beforeImage.height,
            });
            wroteSharedSession = true;
          }
        }
        if (!wroteSharedSession) {
          clearFloatingSelectionSession();
        }
        const restorePreviousTool = options?.restorePreviousTool ?? true;
        const entryTool = (current.entryTool as ToolType | null) ?? prevToolRef.current;
        clearSession();
        markLayerDirty(current.targetLayerIds);
        compositeAndRender();
        if (restorePreviousTool && currentTool === 'transform' && entryTool) {
          setTool(entryTool);
        }
        logGpuTransformDiag('FreeTransform', 'commitSession:success-noop-short-circuit', {
          restorePreviousTool,
          restoredTool: restorePreviousTool && currentTool === 'transform' ? entryTool : null,
          ...buildGpuTransformSessionDiagPayload(current),
        });
        return true;
      }

      if (canUseGpuCommit && commitGpuTransform) {
        const layerId = current.targetLayerIds[0];
        if (layerId) {
          const payload = resolveGpuTransformLayerPayload(current, layerId, 'commit');
          const committed =
            payload &&
            (await commitGpuTransform({
              layerId,
              transform: payload.transform,
              baseLayerCanvas: payload.baseLayerCanvas,
            }));
          if (committed && payload) {
            committedGpuTransform = payload.transform;
          }
          if (!committed) {
            notifyGpuFallback('gpu-transform-commit-fallback');
            logGpuTransformDiag('FreeTransform', 'commitSession:gpu-fallback-to-cpu', {
              layerId,
              ...buildGpuTransformSessionDiagPayload(current),
            });
            applyPreviewCpu(current, 'commit');
          }
        } else {
          logGpuTransformDiag('FreeTransform', 'commitSession:cpu-commit', {
            reason: 'missing-layer-id',
            ...buildGpuTransformSessionDiagPayload(current),
          });
          applyPreviewCpu(current, 'commit');
        }
      } else {
        logGpuTransformDiag('FreeTransform', 'commitSession:cpu-commit', {
          reason: canUseGpuCommit ? 'missing-gpu-commit-callback' : 'gpu-commit-unavailable',
          ...buildGpuTransformSessionDiagPayload(current),
        });
        applyPreviewCpu(current, 'commit');
      }

      const collectHistoryLayers = (): Array<{
        layerId: string;
        beforeImage: ImageData;
        afterImage?: ImageData;
      }> => {
        const layersSnapshot: Array<{
          layerId: string;
          beforeImage: ImageData;
          afterImage?: ImageData;
        }> = [];
        for (const layerId of current.targetLayerIds) {
          const sourceEntry = sourceMapRef.current.get(layerId);
          const beforeImage = sourceEntry?.beforeImage;
          const afterImage = renderer.getLayerImageData(layerId);
          if (!beforeImage || !afterImage) continue;
          layersSnapshot.push({ layerId, beforeImage, afterImage: cloneImageData(afterImage) });
        }
        return layersSnapshot;
      };

      let historyLayers = collectHistoryLayers();
      const expectPixelMutation =
        useWarp || !isIdentityQuadForBounds(current.quad, current.sourceBounds);
      if (committedGpuTransform && expectPixelMutation && current.targetLayerIds.length === 1) {
        const layerId = current.targetLayerIds[0];
        const sourceEntry = layerId ? sourceMapRef.current.get(layerId) : null;
        const committedLayer = layerId
          ? historyLayers.find((entry) => entry.layerId === layerId)?.afterImage
          : null;
        const beforeImage = sourceEntry?.beforeImage;
        if (beforeImage && committedLayer && !hasAnyPixelDifference(beforeImage, committedLayer)) {
          notifyGpuFallback('gpu-transform-commit-noop-fallback');
          logGpuTransformDiag('FreeTransform', 'commitSession:gpu-noop-fallback-to-cpu', {
            layerId,
            ...buildGpuTransformSessionDiagPayload(current),
          });
          applyPreviewCpu(current, 'commit');
          committedGpuTransform = null;
          historyLayers = collectHistoryLayers();
        }
      }
      if (historyLayers.length <= 0) {
        logGpuTransformDiag('FreeTransform', 'commitSession:fail', {
          reason: 'no-history-layers',
          ...buildGpuTransformSessionDiagPayload(current),
        });
        return false;
      }

      let selectionAfter: SelectionSnapshot | undefined;
      if (current.selectionBefore?.hasSelection && current.selectionBefore.selectionMask) {
        let transformedMask: ImageData | null = null;
        if (committedGpuTransform && transformGpuSelectionMask) {
          try {
            transformedMask = transformGpuSelectionMask({
              selectionMask: current.selectionBefore.selectionMask,
              transform: committedGpuTransform,
            });
          } catch (error) {
            notifyGpuFallback('gpu-transform-selection-mask', error);
          }
        }
        if (!transformedMask) {
          transformedMask = useWarp
            ? transformSelectionMaskWarp({
                selectionMask: current.selectionBefore.selectionMask,
                sourceBounds: current.sourceBounds,
                warp: current.warp,
                subdivisionsX: 48,
                subdivisionsY: 48,
              })
            : transformSelectionMaskProjective({
                selectionMask: current.selectionBefore.selectionMask,
                sourceBounds: current.sourceBounds,
                quad: current.quad,
              });
        }
        const nextPath = traceMaskToPaths(transformedMask);
        const nextBounds = maskBounds(transformedMask);
        const hasSelection = nextPath.length > 0 && !!nextBounds;
        const snapshot: SelectionSnapshot = {
          hasSelection,
          selectionMask: hasSelection ? transformedMask : null,
          selectionMaskPending: false,
          selectionPath: hasSelection ? (nextPath as SelectionPoint[][]) : [],
          bounds: hasSelection ? nextBounds : null,
        };
        useSelectionStore.getState().applySnapshot(snapshot);
        selectionAfter = snapshot;
      }

      if (
        selectionAfter?.hasSelection &&
        selectionAfter.selectionMask &&
        current.targetLayerIds.length === 1
      ) {
        const layerId = current.targetLayerIds[0]!;
        const committedLayer = historyLayers.find((entry) => entry.layerId === layerId)?.afterImage;
        if (committedLayer) {
          const split = splitImageBySelectionMask(committedLayer, selectionAfter.selectionMask);
          upsertFloatingSelectionSession({
            layerId,
            selectionMask: selectionAfter.selectionMask,
            baseImage: split.baseImage,
            floatingImage: split.floatingImage,
            offsetX: 0,
            offsetY: 0,
            ownerTool: 'transform',
            canvasWidth: committedLayer.width,
            canvasHeight: committedLayer.height,
          });
        } else {
          clearFloatingSelectionSession();
        }
      } else {
        clearFloatingSelectionSession();
      }

      pushTransform({
        entryId: createHistoryEntryId('transform'),
        layers: historyLayers,
        selectionBefore: current.selectionBefore ?? undefined,
        selectionAfter,
      });
      markDocumentDirty();

      for (const layerId of current.targetLayerIds) {
        updateThumbnail(layerId);
      }

      const restorePreviousTool = options?.restorePreviousTool ?? true;
      const entryTool = (current.entryTool as ToolType | null) ?? prevToolRef.current;
      clearSession();
      if (restorePreviousTool && currentTool === 'transform' && entryTool) {
        setTool(entryTool);
      }
      logGpuTransformDiag('FreeTransform', 'commitSession:success', {
        restorePreviousTool,
        restoredTool: restorePreviousTool && currentTool === 'transform' ? entryTool : null,
        historyLayerCount: historyLayers.length,
        ...buildGpuTransformSessionDiagPayload(current),
      });
      return true;
    },
    [
      applyPreviewCpu,
      canUseGpuProjectivePath,
      cancelScheduledGpuPreview,
      clearSession,
      compositeAndRender,
      commitGpuTransform,
      currentTool,
      layerRendererRef,
      markDocumentDirty,
      markLayerDirty,
      notifyGpuFallback,
      pushTransform,
      resolveGpuTransformLayerPayload,
      setTool,
      transformGpuSelectionMask,
      updateThumbnail,
    ]
  );

  const cancelSession = useCallback(
    (options?: { restorePreviousTool?: boolean }): boolean => {
      const current = sessionRef.current;
      if (!current) return false;
      logGpuTransformDiag('FreeTransform', 'cancelSession:start', {
        restorePreviousTool: options?.restorePreviousTool ?? true,
        ...buildGpuTransformSessionDiagPayload(current),
      });
      restoreSource();
      const entryTool = (current.entryTool as ToolType | null) ?? prevToolRef.current;
      clearSession();
      if ((options?.restorePreviousTool ?? true) && currentTool === 'transform' && entryTool) {
        setTool(entryTool);
      }
      logGpuTransformDiag('FreeTransform', 'cancelSession:success', {
        restoredTool:
          (options?.restorePreviousTool ?? true) && currentTool === 'transform' ? entryTool : null,
      });
      return true;
    },
    [clearSession, currentTool, restoreSource, setTool]
  );

  const applySnapshot = useCallback(
    (
      quad: TransformPoint[],
      pivot: TransformPoint,
      pushUndo: boolean,
      warp?: WarpState,
      options?: { warpAlreadyCloned?: boolean }
    ) => {
      const current = sessionRef.current;
      if (!current) return;

      let nextWarp: WarpState;
      if (warp) {
        nextWarp = options?.warpAlreadyCloned ? warp : cloneWarpState(warp);
      } else {
        nextWarp = mapWarpByHomography({
          warp: current.warp,
          sourceQuad: current.quad,
          destinationQuad: quad,
        });
      }

      const cornerIds: WarpCornerId[] = ['tl', 'tr', 'br', 'bl'];
      for (const cornerId of cornerIds) {
        const cornerIndex = getWarpCornerAnchorIndex(cornerId);
        nextWarp.anchors[cornerIndex] = clonePoint(nextWarp.corners[cornerId].anchor);
      }

      const nextWarpControlPoints = clonePoints(nextWarp.anchors);
      const undoStack = [...current.undoStack];
      if (pushUndo) {
        undoStack.push(
          createTransformSnapshot({
            quad,
            warp: nextWarp,
            warpControlPoints: nextWarpControlPoints,
            pivot,
            modeLock: current.modeLock,
          })
        );
        while (undoStack.length > LOCAL_HISTORY_LIMIT) undoStack.shift();
      }
      const nextSession: TransformSessionState = {
        ...current,
        quad: clonePoints(quad),
        warp: nextWarp,
        warpControlPoints: nextWarpControlPoints,
        pivot: clonePoint(pivot),
        undoStack,
        redoStack: pushUndo ? [] : current.redoStack,
      };
      sessionRef.current = nextSession;
      setSession(nextSession);
      logGpuTransformDiag('FreeTransform', 'applySnapshot', {
        pushUndo,
        undoDepth: nextSession.undoStack.length,
        redoDepth: nextSession.redoStack.length,
        ...buildGpuTransformSessionDiagPayload(nextSession),
      });
      if (!pushUndo && canUseGpuProjectivePath(nextSession, false)) {
        logGpuTransformDiag('FreeTransform', 'applySnapshot:schedule-gpu-preview', {
          ...buildGpuTransformSessionDiagPayload(nextSession),
        });
        scheduleGpuPreview(nextSession);
      } else {
        logGpuTransformDiag('FreeTransform', 'applySnapshot:apply-preview-immediate', {
          pushUndo,
          ...buildGpuTransformSessionDiagPayload(nextSession),
        });
        applyPreview(nextSession);
      }
    },
    [applyPreview, canUseGpuProjectivePath, scheduleGpuPreview]
  );

  const handleLocalUndo = useCallback((): boolean => {
    const current = sessionRef.current;
    if (!current || current.undoStack.length <= 1) return false;
    const undoStack = [...current.undoStack];
    const prev = undoStack[undoStack.length - 2];
    if (!prev) return false;
    const redoStack = [
      ...current.redoStack,
      createTransformSnapshot({
        quad: current.quad,
        warp: current.warp,
        warpControlPoints: current.warp.anchors,
        pivot: current.pivot,
        modeLock: current.modeLock,
      }),
    ];
    undoStack.pop();
    const nextSession: TransformSessionState = {
      ...current,
      quad: clonePoints(prev.quad),
      warp: cloneWarpState(prev.warp),
      warpControlPoints: clonePoints(prev.warpControlPoints ?? prev.warp.anchors),
      pivot: clonePoint(prev.pivot),
      modeLock: prev.modeLock,
      undoStack,
      redoStack,
    };
    sessionRef.current = nextSession;
    setSession(nextSession);
    applyPreview(nextSession);
    return true;
  }, [applyPreview]);

  const handleLocalRedo = useCallback((): boolean => {
    const current = sessionRef.current;
    if (!current || current.redoStack.length <= 0) return false;
    const redoStack = [...current.redoStack];
    const next = redoStack.pop();
    if (!next) return false;
    const undoStack = [...current.undoStack, next];
    const nextSession: TransformSessionState = {
      ...current,
      quad: clonePoints(next.quad),
      warp: cloneWarpState(next.warp),
      warpControlPoints: clonePoints(next.warpControlPoints ?? next.warp.anchors),
      pivot: clonePoint(next.pivot),
      modeLock: next.modeLock,
      undoStack,
      redoStack,
    };
    sessionRef.current = nextSession;
    setSession(nextSession);
    applyPreview(nextSession);
    return true;
  }, [applyPreview]);

  const setModeLock = useCallback((mode: TransformMode) => {
    const current = sessionRef.current;
    if (!current) return;
    const nextSession: TransformSessionState = { ...current, modeLock: mode };
    sessionRef.current = nextSession;
    setSession(nextSession);
  }, []);

  const setLinkEnabled = useCallback((enabled: boolean) => {
    const current = sessionRef.current;
    if (!current) return;
    const nextSession: TransformSessionState = { ...current, linkEnabled: enabled };
    sessionRef.current = nextSession;
    setSession(nextSession);
  }, []);

  const updateProperties = useCallback(
    (next: { x?: number; y?: number; width?: number; height?: number; angleDeg?: number }) => {
      const current = sessionRef.current;
      if (!current) return;
      const currentBounds = computeQuadBounds(current.quad);
      const nextBounds = {
        x: next.x ?? currentBounds.x,
        y: next.y ?? currentBounds.y,
        width: Math.max(1, next.width ?? currentBounds.width),
        height: Math.max(1, next.height ?? currentBounds.height),
      };

      let nextQuad = scaleQuadFromBounds({
        quad: current.quad,
        nextBounds,
        preserveAspect: resolveAspectLocked(current.linkEnabled, false),
      });
      if (typeof next.angleDeg === 'number' && Number.isFinite(next.angleDeg)) {
        const currentDeg = (getTopEdgeAngleRadians(nextQuad) * 180) / Math.PI;
        const delta = ((next.angleDeg - currentDeg) * Math.PI) / 180;
        nextQuad = rotatePointsAroundPivot(nextQuad, current.pivot, delta);
      }
      applySnapshot(nextQuad, current.pivot, true);
    },
    [applySnapshot]
  );

  const rotateByDegrees = useCallback(
    (deltaDeg: number) => {
      if (!Number.isFinite(deltaDeg)) return;
      const current = sessionRef.current;
      if (!current) return;
      const delta = (deltaDeg * Math.PI) / 180;
      const nextQuad = rotatePointsAroundPivot(current.quad, current.pivot, delta);
      applySnapshot(nextQuad, current.pivot, true);
    },
    [applySnapshot]
  );

  const flipHorizontal = useCallback(() => {
    const current = sessionRef.current;
    if (!current) return;
    const pivotX = current.pivot.x;
    const nextQuad = current.quad.map((point) => ({
      x: pivotX * 2 - point.x,
      y: point.y,
    }));
    applySnapshot(nextQuad, current.pivot, true);
  }, [applySnapshot]);

  const flipVertical = useCallback(() => {
    const current = sessionRef.current;
    if (!current) return;
    const pivotY = current.pivot.y;
    const nextQuad = current.quad.map((point) => ({
      x: point.x,
      y: pivotY * 2 - point.y,
    }));
    applySnapshot(nextQuad, current.pivot, true);
  }, [applySnapshot]);

  const handlePointerDown = useCallback(
    (
      point: TransformPoint,
      event: Pick<PointerEvent, 'pointerId' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'> & {
        detail?: number;
      }
    ): boolean => {
      const current = sessionRef.current;
      if (!current) return false;
      const hit = hitTestTransformOverlay({
        point,
        quad: current.quad,
        pivot: current.pivot,
        warp: current.warp,
        enableWarpPoints: current.modeLock === 'warp',
        scale,
      });
      if (hit.kind === 'none') return false;
      warpPreviewMaxSubdivisionsRef.current = null;
      setHoverHandleIfChanged(hit.kind);

      if (current.modeLock === 'warp' && (event.detail ?? 1) >= 2) {
        const cornerAnchorIndex = parseWarpAnchorIndex(hit.kind);
        const cornerId =
          cornerAnchorIndex === null ? null : getWarpCornerIdFromAnchorIndex(cornerAnchorIndex);
        if (cornerId) {
          const nextWarp = cloneWarpState(current.warp);
          nextWarp.corners[cornerId].smooth = !nextWarp.corners[cornerId].smooth;
          suppressNextDoubleClickCommitRef.current = true;
          applySnapshot(
            current.quad,
            current.pivot,
            true,
            nextWarp,
            APPLY_SNAPSHOT_WARP_CLONED_OPTIONS
          );
          return true;
        }
      }

      const mode =
        hit.kind === 'outside-rotate'
          ? 'rotate'
          : resolveGestureMode({
              modeLock: current.modeLock,
              handle: hit.kind,
              modifiers: {
                ctrlKey: event.ctrlKey,
                metaKey: event.metaKey,
                altKey: event.altKey,
                shiftKey: event.shiftKey,
              },
            });
      let startWarpForDrag = cloneWarpState(current.warp);
      let softWarpDeformationIndex: number | null = null;
      if (current.modeLock === 'warp' && hit.kind === 'warp-soft-body') {
        const uvCenter = projectPointToWarpUv(
          point,
          current.warp,
          current.sourceBounds,
          WARP_SOFT_UV_PROJECT_SUBDIVISIONS
        );
        if (!uvCenter) {
          return false;
        }
        const nextWarp = cloneWarpState(current.warp);
        const softField = ensureWarpSoftFieldState(nextWarp);
        softWarpDeformationIndex = appendWarpSoftDeformation(nextWarp, {
          centerUv: uvCenter,
          deltaCanvas: { x: 0, y: 0 },
          radiusUv: softField.defaultRadiusUv,
          falloff: softField.defaultFalloff,
          strength: softField.defaultStrength,
        });
        startWarpForDrag = nextWarp;
      }
      const drag: DragState = {
        pointerId: event.pointerId,
        handle: hit.kind,
        mode,
        startPoint: clonePoint(point),
        startQuad: clonePoints(current.quad),
        startWarp: startWarpForDrag,
        startPivot: clonePoint(current.pivot),
        startSelectionPreviewPaths: resolveSelectionPreviewPaths(current),
        shiftKey: event.shiftKey,
        altKey: event.altKey,
        constrainedSkew:
          mode === 'skew' &&
          isEdgeHandle(hit.kind) &&
          (event.ctrlKey || event.metaKey) &&
          event.shiftKey,
        softWarpDeformationIndex,
        proportionalScaleAxis: null,
      };
      if (current.modeLock === 'warp' && parseWarpBezierHandle(hit.kind)) {
        warpPreviewMaxSubdivisionsRef.current = WARP_BEZIER_HANDLE_PREVIEW_MAX_SUBDIVISIONS;
      }
      logGpuTransformDiag('FreeTransform', 'handlePointerDown:captured', {
        pointerId: event.pointerId,
        handle: hit.kind,
        mode,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        ...buildGpuTransformSessionDiagPayload(current),
      });
      dragRef.current = drag;
      setDragState(drag);
      return true;
    },
    [applySnapshot, scale, setHoverHandleIfChanged]
  );

  const handlePointerMove = useCallback(
    (point: TransformPoint): void => {
      const current = sessionRef.current;
      if (!current) {
        setHoverHandleIfChanged('none');
        return;
      }
      const drag = dragRef.current;
      if (!drag) {
        const hit = hitTestTransformOverlay({
          point,
          quad: current.quad,
          pivot: current.pivot,
          warp: current.warp,
          enableWarpPoints: current.modeLock === 'warp',
          scale,
        });
        setHoverHandleIfChanged(hit.kind);
        return;
      }
      const dx = point.x - drag.startPoint.x;
      const dy = point.y - drag.startPoint.y;
      const mapWarpForQuad = (nextQuad: TransformPoint[]): WarpState =>
        mapWarpByHomography({
          warp: drag.startWarp,
          sourceQuad: drag.startQuad,
          destinationQuad: nextQuad,
        });

      if (drag.handle === 'warp-soft-body' && current.modeLock === 'warp') {
        if (drag.softWarpDeformationIndex === null) return;
        const nextWarp = cloneWarpState(drag.startWarp);
        updateWarpSoftDeformationDelta(nextWarp, drag.softWarpDeformationIndex, { x: dx, y: dy });
        const nextQuad = warpStateToQuad(nextWarp);
        applySnapshot(
          nextQuad,
          drag.startPivot,
          false,
          nextWarp,
          APPLY_SNAPSHOT_WARP_CLONED_OPTIONS
        );
        return;
      }

      if (drag.handle === 'pivot') {
        const snappedPivot = resolvePivotSnapTarget({
          point,
          quad: current.quad,
          scale,
        });
        applySnapshot(drag.startQuad, snappedPivot, false, drag.startWarp);
        return;
      }
      if (drag.handle === 'body') {
        const nextQuad = translatePoints(drag.startQuad, dx, dy);
        applySnapshot(
          nextQuad,
          { x: drag.startPivot.x + dx, y: drag.startPivot.y + dy },
          false,
          mapWarpForQuad(nextQuad),
          APPLY_SNAPSHOT_WARP_CLONED_OPTIONS
        );
        return;
      }
      if (drag.mode === 'rotate') {
        const a0 = Math.atan2(
          drag.startPoint.y - drag.startPivot.y,
          drag.startPoint.x - drag.startPivot.x
        );
        const a1 = Math.atan2(point.y - drag.startPivot.y, point.x - drag.startPivot.x);
        let delta = a1 - a0;
        if (drag.shiftKey) {
          const step = Math.PI / 12;
          delta = Math.round(delta / step) * step;
        }
        const nextQuad = rotatePointsAroundPivot(drag.startQuad, drag.startPivot, delta);
        applySnapshot(
          nextQuad,
          drag.startPivot,
          false,
          mapWarpForQuad(nextQuad),
          APPLY_SNAPSHOT_WARP_CLONED_OPTIONS
        );
        return;
      }

      if (drag.mode === 'distort' && isCornerHandle(drag.handle)) {
        const cornerIndex = resolveCornerIndex(drag.handle);
        if (cornerIndex !== null && drag.startQuad[cornerIndex]) {
          const nextQuad = clonePoints(drag.startQuad);
          nextQuad[cornerIndex] = clonePoint(point);
          applySnapshot(
            nextQuad,
            drag.startPivot,
            false,
            mapWarpForQuad(nextQuad),
            APPLY_SNAPSHOT_WARP_CLONED_OPTIONS
          );
        }
        return;
      }

      if (drag.mode === 'perspective' && isCornerHandle(drag.handle)) {
        const cornerIndex = resolveCornerIndex(drag.handle);
        if (cornerIndex !== null && drag.startQuad[cornerIndex]) {
          const oppositeIndex = (cornerIndex + 2) % 4;
          const nextQuad = clonePoints(drag.startQuad);
          nextQuad[cornerIndex] = clonePoint(point);
          const opposite = drag.startQuad[oppositeIndex];
          if (opposite) {
            nextQuad[oppositeIndex] = {
              x: opposite.x - dx,
              y: opposite.y - dy,
            };
          }
          applySnapshot(
            nextQuad,
            drag.startPivot,
            false,
            mapWarpForQuad(nextQuad),
            APPLY_SNAPSHOT_WARP_CLONED_OPTIONS
          );
        }
        return;
      }

      if (drag.mode === 'skew' && isEdgeHandle(drag.handle)) {
        const nextQuad = clonePoints(drag.startQuad);
        switch (drag.handle) {
          case 'edge-top':
            if (nextQuad[0] && nextQuad[1] && drag.startQuad[0] && drag.startQuad[1]) {
              nextQuad[0] = {
                x: drag.startQuad[0].x + dx,
                y: drag.startQuad[0].y + (drag.constrainedSkew ? 0 : dy),
              };
              nextQuad[1] = {
                x: drag.startQuad[1].x + dx,
                y: drag.startQuad[1].y + (drag.constrainedSkew ? 0 : dy),
              };
            }
            break;
          case 'edge-bottom':
            if (nextQuad[2] && nextQuad[3] && drag.startQuad[2] && drag.startQuad[3]) {
              nextQuad[2] = {
                x: drag.startQuad[2].x + dx,
                y: drag.startQuad[2].y + (drag.constrainedSkew ? 0 : dy),
              };
              nextQuad[3] = {
                x: drag.startQuad[3].x + dx,
                y: drag.startQuad[3].y + (drag.constrainedSkew ? 0 : dy),
              };
            }
            break;
          case 'edge-left':
            if (nextQuad[0] && nextQuad[3] && drag.startQuad[0] && drag.startQuad[3]) {
              nextQuad[0] = {
                x: drag.startQuad[0].x + (drag.constrainedSkew ? 0 : dx),
                y: drag.startQuad[0].y + dy,
              };
              nextQuad[3] = {
                x: drag.startQuad[3].x + (drag.constrainedSkew ? 0 : dx),
                y: drag.startQuad[3].y + dy,
              };
            }
            break;
          case 'edge-right':
            if (nextQuad[1] && nextQuad[2] && drag.startQuad[1] && drag.startQuad[2]) {
              nextQuad[1] = {
                x: drag.startQuad[1].x + (drag.constrainedSkew ? 0 : dx),
                y: drag.startQuad[1].y + dy,
              };
              nextQuad[2] = {
                x: drag.startQuad[2].x + (drag.constrainedSkew ? 0 : dx),
                y: drag.startQuad[2].y + dy,
              };
            }
            break;
        }
        applySnapshot(
          nextQuad,
          drag.startPivot,
          false,
          mapWarpForQuad(nextQuad),
          APPLY_SNAPSHOT_WARP_CLONED_OPTIONS
        );
        return;
      }

      if (isWarpHandle(drag.handle) && current.modeLock === 'warp') {
        const anchorIndex = parseWarpAnchorIndex(drag.handle);
        if (anchorIndex !== null) {
          if (anchorIndex >= 0 && anchorIndex < drag.startWarp.anchors.length) {
            const nextWarp = cloneWarpState(drag.startWarp);
            nextWarp.anchors[anchorIndex] = clonePoint(point);
            const cornerId = getWarpCornerIdFromAnchorIndex(anchorIndex);
            if (cornerId) {
              updateWarpCornerFromAnchor(nextWarp, cornerId, point);
            }
            const nextQuad = warpStateToQuad(nextWarp);
            applySnapshot(
              nextQuad,
              drag.startPivot,
              false,
              nextWarp,
              APPLY_SNAPSHOT_WARP_CLONED_OPTIONS
            );
          }
          return;
        }

        const bezierHandle = parseWarpBezierHandle(drag.handle);
        if (bezierHandle) {
          const nextWarp = cloneWarpState(drag.startWarp);
          const corner = nextWarp.corners[bezierHandle.cornerId];
          if (bezierHandle.side === 'in') {
            corner.handleIn = clonePoint(point);
          } else {
            corner.handleOut = clonePoint(point);
          }

          if (corner.smooth && !drag.altKey) {
            const anchor = corner.anchor;
            const vector = { x: point.x - anchor.x, y: point.y - anchor.y };
            const mirrored = {
              x: anchor.x - vector.x,
              y: anchor.y - vector.y,
            };
            if (bezierHandle.side === 'in') {
              corner.handleOut = mirrored;
            } else {
              corner.handleIn = mirrored;
            }
          }

          const nextQuad = warpStateToQuad(nextWarp);
          applySnapshot(
            nextQuad,
            drag.startPivot,
            false,
            nextWarp,
            APPLY_SNAPSHOT_WARP_CLONED_OPTIONS
          );
        }
        return;
      }

      if (isCornerHandle(drag.handle) || isEdgeHandle(drag.handle)) {
        const baseBounds = computeQuadBounds(drag.startQuad);
        const right = baseBounds.x + baseBounds.width;
        const bottom = baseBounds.y + baseBounds.height;
        const centerX = baseBounds.x + baseBounds.width / 2;
        const centerY = baseBounds.y + baseBounds.height / 2;

        const nextBounds = { ...baseBounds };
        if (isLeftHandle(drag.handle)) {
          nextBounds.x = drag.altKey
            ? centerX - Math.abs(point.x - centerX)
            : Math.min(point.x, right - 1);
          nextBounds.width = drag.altKey ? Math.abs(point.x - centerX) * 2 : right - nextBounds.x;
        }
        if (isRightHandle(drag.handle)) {
          nextBounds.width = drag.altKey
            ? Math.abs(point.x - centerX) * 2
            : Math.max(1, point.x - baseBounds.x);
          if (drag.altKey) {
            nextBounds.x = centerX - nextBounds.width / 2;
          }
        }
        if (isTopHandle(drag.handle)) {
          nextBounds.y = drag.altKey
            ? centerY - Math.abs(point.y - centerY)
            : Math.min(point.y, bottom - 1);
          nextBounds.height = drag.altKey ? Math.abs(point.y - centerY) * 2 : bottom - nextBounds.y;
        }
        if (isBottomHandle(drag.handle)) {
          nextBounds.height = drag.altKey
            ? Math.abs(point.y - centerY) * 2
            : Math.max(1, point.y - baseBounds.y);
          if (drag.altKey) {
            nextBounds.y = centerY - nextBounds.height / 2;
          }
        }

        const preserveAspect = resolveAspectLocked(current.linkEnabled, drag.shiftKey);
        if (preserveAspect) {
          let proportionalAxis = drag.proportionalScaleAxis;
          if (!proportionalAxis) {
            proportionalAxis = resolveInitialProportionalScaleAxis({
              handle: drag.handle,
              baseBounds,
              nextBounds,
            });
            const nextDragState: DragState = { ...drag, proportionalScaleAxis: proportionalAxis };
            dragRef.current = nextDragState;
            setDragState(nextDragState);
          }

          const baseWidth = Math.max(1e-6, baseBounds.width);
          const baseHeight = Math.max(1e-6, baseBounds.height);
          const aspect = baseWidth / baseHeight;
          if (proportionalAxis === 'x') {
            nextBounds.height = Math.max(1, nextBounds.width / Math.max(1e-6, aspect));
            if (drag.altKey || isHorizontalEdgeHandle(drag.handle)) {
              nextBounds.y = centerY - nextBounds.height * 0.5;
            } else if (isTopHandle(drag.handle)) {
              nextBounds.y = bottom - nextBounds.height;
            } else if (isBottomHandle(drag.handle)) {
              nextBounds.y = baseBounds.y;
            }
          } else {
            nextBounds.width = Math.max(1, nextBounds.height * aspect);
            if (drag.altKey || isVerticalEdgeHandle(drag.handle)) {
              nextBounds.x = centerX - nextBounds.width * 0.5;
            } else if (isLeftHandle(drag.handle)) {
              nextBounds.x = right - nextBounds.width;
            } else if (isRightHandle(drag.handle)) {
              nextBounds.x = baseBounds.x;
            }
          }
        }

        const scaled = scaleQuadFromBounds({
          quad: drag.startQuad,
          nextBounds,
          preserveAspect: false,
        });
        const nextPivot = remapPivotFromBounds({
          pivot: drag.startPivot,
          fromBounds: baseBounds,
          toBounds: nextBounds,
        });
        applySnapshot(
          scaled,
          nextPivot,
          false,
          mapWarpForQuad(scaled),
          APPLY_SNAPSHOT_WARP_CLONED_OPTIONS
        );
      }
    },
    [applySnapshot, scale, setHoverHandleIfChanged]
  );

  const handlePointerUp = useCallback(
    (pointerId: number): void => {
      const current = sessionRef.current;
      const drag = dragRef.current;
      if (!current || !drag || drag.pointerId !== pointerId) return;
      logGpuTransformDiag('FreeTransform', 'handlePointerUp:start', {
        pointerId,
        dragHandle: drag.handle,
        dragMode: drag.mode,
        ...buildGpuTransformSessionDiagPayload(current),
      });
      dragRef.current = null;
      setDragState(null);
      let finalWarp = current.warp;
      let finalWarpAlreadyCloned = false;
      if (drag.handle === 'warp-soft-body' && drag.softWarpDeformationIndex !== null) {
        const deformation =
          current.warp.softField?.deformations[drag.softWarpDeformationIndex] ?? null;
        const deltaX = deformation?.deltaCanvas.x ?? 0;
        const deltaY = deformation?.deltaCanvas.y ?? 0;
        if (deltaX * deltaX + deltaY * deltaY < WARP_SOFT_MIN_COMMIT_DELTA_PX ** 2) {
          const cleanedWarp = cloneWarpState(current.warp);
          removeWarpSoftDeformation(cleanedWarp, drag.softWarpDeformationIndex);
          finalWarp = cleanedWarp;
          finalWarpAlreadyCloned = true;
        }
      }
      applySnapshot(current.quad, current.pivot, true, finalWarp, {
        warpAlreadyCloned: finalWarpAlreadyCloned,
      });
      warpPreviewMaxSubdivisionsRef.current = null;
      const persisted = sessionRef.current;
      if (persisted && canUseGpuProjectivePath(persisted, false)) {
        logGpuTransformDiag('FreeTransform', 'handlePointerUp:schedule-post-up-preview', {
          ...buildGpuTransformSessionDiagPayload(persisted),
        });
        scheduleGpuPreview(persisted);
      } else {
        logGpuTransformDiag('FreeTransform', 'handlePointerUp:no-post-up-gpu-preview', {
          hasPersisted: !!persisted,
          ...buildGpuTransformSessionDiagPayload(current),
        });
      }
    },
    [applySnapshot, canUseGpuProjectivePath, scheduleGpuPreview]
  );

  const handleDoubleClick = useCallback(() => {
    if (!sessionRef.current) return;
    if (suppressNextDoubleClickCommitRef.current) {
      suppressNextDoubleClickCommitRef.current = false;
      return;
    }
    void commitSession({ restorePreviousTool: true });
  }, [commitSession]);

  useEffect(() => {
    if (!session) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isEditableDomTarget(event.target)) return;
      if (event.code === 'Enter' || event.code === 'NumpadEnter') {
        event.preventDefault();
        void commitSession({ restorePreviousTool: true });
      }
      if (event.code === 'Escape') {
        event.preventDefault();
        cancelSession({ restorePreviousTool: true });
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [cancelSession, commitSession, session]);

  useEffect(() => {
    const prevTool = prevObservedToolRef.current;
    const prevLayer = prevObservedLayerRef.current;

    if (sessionRef.current && !autoCommitRef.current) {
      if (prevTool === 'transform' && currentTool !== 'transform') {
        autoCommitRef.current = true;
        void commitSession({ restorePreviousTool: false })
          .then((committed) => {
            if (!committed) {
              pushToast(t('transform.toast.commitFailed'), { variant: 'error' });
            }
          })
          .finally(() => {
            autoCommitRef.current = false;
          });
      } else if (currentTool === 'transform' && prevLayer !== activeLayerId) {
        autoCommitRef.current = true;
        void commitSession({ restorePreviousTool: true })
          .then((committed) => {
            if (!committed) {
              pushToast(t('transform.toast.commitFailed'), { variant: 'error' });
            }
          })
          .finally(() => {
            autoCommitRef.current = false;
          });
      }
    }

    prevObservedToolRef.current = currentTool;
    prevObservedLayerRef.current = activeLayerId;
  }, [activeLayerId, commitSession, currentTool, pushToast, t]);

  useEffect(() => {
    return () => {
      if (!sessionRef.current) return;
      cleanupHandlersRef.current.restoreSource();
      cleanupHandlersRef.current.clearSession();
    };
  }, []);

  const canLocalUndo = (session?.undoStack.length ?? 0) > 1;
  const canLocalRedo = (session?.redoStack.length ?? 0) > 0;

  const displayBounds = useMemo(
    () => (session ? computeQuadBounds(session.quad) : null),
    [session]
  );
  const displayAngleDeg = useMemo(
    () => (session ? (getTopEdgeAngleRadians(session.quad) * 180) / Math.PI : 0),
    [session]
  );
  const previewSelectionPaths = useMemo(() => {
    if (!session) {
      return null;
    }
    if (dragState?.startSelectionPreviewPaths) {
      return dragState.startSelectionPreviewPaths.map((path) =>
        path.map((point) => ({ x: point.x, y: point.y }))
      );
    }
    return resolveSelectionPreviewPaths(session);
  }, [dragState, session]);

  return {
    isActive: !!session,
    session,
    dragState,
    hoverHandle,
    displayBounds,
    displayAngleDeg,
    canLocalUndo,
    canLocalRedo,
    previewSelectionPaths,
    openSession,
    commitSession,
    cancelSession,
    setModeLock,
    setLinkEnabled,
    updateProperties,
    rotateByDegrees,
    flipHorizontal,
    flipVertical,
    handleLocalUndo,
    handleLocalRedo,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handleDoubleClick,
  };
}
