import type { GradientRampLutUpdateInput } from './GradientRampLut';
import type { TileRect } from './GpuLayerStore';
import { deferGpuResourceDestroy } from '../utils/deferGpuResourceDestroy';
import { TRANSPARENT_BACKDROP_EPS } from '@/utils/layerBlendMath';
import type {
  GpuGradientRenderParams,
  GpuRenderableLayer,
  GpuTransformRenderParams,
  StrokeCompositeMode,
} from '../types';
import type { Rect } from '@/utils/strokeBuffer';

export interface SelectionUniformBindingArgs {
  selectionOriginX?: number;
  selectionOriginY?: number;
  selectionMode?: number;
  selectionExtentPacked?: number;
}

export interface TileCompositeUniformWriteArgs extends SelectionUniformBindingArgs {
  canvasWidth: number;
  canvasHeight: number;
  tileOriginX: number;
  tileOriginY: number;
  positionOriginX: number;
  positionOriginY: number;
  strokeOpacity: number;
  compositeMode: StrokeCompositeMode;
  applyDither: boolean;
  ditherStrength: number;
  renderScale: number;
  scratchOriginX?: number;
  scratchOriginY?: number;
}

export interface GradientUniformWriteArgs extends SelectionUniformBindingArgs {
  canvasWidth: number;
  canvasHeight: number;
  tileOriginX: number;
  tileOriginY: number;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  opacity: number;
  ditherEnabled: boolean;
  ditherStrength: number;
  shape: number;
  blendMode: number;
}

export interface CurvesUniformWriteArgs extends SelectionUniformBindingArgs {
  canvasWidth: number;
  canvasHeight: number;
  tileOriginX: number;
  tileOriginY: number;
}

export interface SelectionFillUniformWriteArgs extends SelectionUniformBindingArgs {
  canvasWidth: number;
  canvasHeight: number;
  tileOriginX: number;
  tileOriginY: number;
  fillColor: [number, number, number, number];
}

export interface TransformUniformWriteArgs extends SelectionUniformBindingArgs {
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
}

const IDENTITY_TRANSFORM_MATRIX = [1, 0, 0, 0, 1, 0, 0, 0, 1] as const;

function toUintFlag(value: boolean): number {
  return value ? 1 : 0;
}

function clampUnitInterval(value: number): number {
  if (!Number.isFinite(value)) {
    return 1;
  }
  return Math.max(0, Math.min(1, value));
}

function normalizeHexColorInput(color: string): string {
  const trimmed = color.trim();
  const normalized = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
  if (normalized.length !== 3) {
    return normalized;
  }

  return normalized
    .split('')
    .map((segment) => `${segment}${segment}`)
    .join('');
}

export function createRendererUniformBuffer(args: {
  device: GPUDevice;
  label: string;
  stride: number;
  slots: number;
}): GPUBuffer {
  const { device, label, stride, slots } = args;
  const size = Math.max(stride, stride * slots);
  return device.createBuffer({
    label,
    size,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
}

export function ensureRendererUniformBufferCapacity(args: {
  device: GPUDevice;
  label: string;
  stride: number;
  currentSlots: number;
  requiredSlots: number;
  currentBuffer: GPUBuffer;
}): { buffer: GPUBuffer; slots: number } | null {
  if (args.requiredSlots <= args.currentSlots) return null;
  let nextSlots = args.currentSlots;
  while (nextSlots < args.requiredSlots) {
    nextSlots *= 2;
  }
  deferGpuResourceDestroy(args.device, args.currentBuffer);
  return {
    slots: nextSlots,
    buffer: createRendererUniformBuffer({
      device: args.device,
      label: args.label,
      stride: args.stride,
      slots: nextSlots,
    }),
  };
}

export function packTileCompositeUniform(
  view: DataView,
  byteOffset: number,
  data: TileCompositeUniformWriteArgs
): void {
  view.setUint32(byteOffset, data.canvasWidth, true);
  view.setUint32(byteOffset + 4, data.canvasHeight, true);
  view.setUint32(byteOffset + 8, data.tileOriginX, true);
  view.setUint32(byteOffset + 12, data.tileOriginY, true);
  view.setUint32(byteOffset + 16, data.positionOriginX, true);
  view.setUint32(byteOffset + 20, data.positionOriginY, true);
  view.setFloat32(byteOffset + 24, data.strokeOpacity, true);
  view.setUint32(byteOffset + 28, toUintFlag(data.applyDither), true);
  view.setFloat32(byteOffset + 32, data.ditherStrength, true);
  view.setFloat32(byteOffset + 36, data.renderScale, true);
  const tone = typeof data.compositeMode === 'object' ? data.compositeMode : null;
  const op = tone ? (tone.protectTones ? 2 : 3) : toUintFlag(data.compositeMode === 'erase');
  view.setUint32(byteOffset + 40, op, true);
  view.setUint32(byteOffset + 44, (data.selectionMode ?? 0) >>> 0, true);
  view.setUint32(byteOffset + 48, (data.selectionOriginX ?? 0) >>> 0, true);
  view.setUint32(byteOffset + 52, (data.selectionOriginY ?? 0) >>> 0, true);
  view.setUint32(byteOffset + 56, (data.selectionExtentPacked ?? 0) >>> 0, true);
  view.setFloat32(byteOffset + 60, tone?.gain ?? 0, true);
  view.setUint32(byteOffset + 64, (data.scratchOriginX ?? 0) >>> 0, true);
  view.setUint32(byteOffset + 68, (data.scratchOriginY ?? 0) >>> 0, true);
  view.setUint32(
    byteOffset + 72,
    tone?.range === 'shadows' ? 1 : tone?.range === 'highlights' ? 2 : 0,
    true
  );
  view.setUint32(byteOffset + 76, 0, true);
}

export function packLayerBlendUniform(
  view: DataView,
  byteOffset: number,
  args: {
    tileRect: TileRect;
    layerOpacity: number;
    blendMode: number;
  }
): void {
  view.setUint32(byteOffset, args.blendMode, true);
  view.setFloat32(byteOffset + 4, args.layerOpacity, true);
  view.setFloat32(byteOffset + 8, TRANSPARENT_BACKDROP_EPS, true);
  view.setUint32(byteOffset + 12, 0, true);
  view.setUint32(byteOffset + 16, args.tileRect.originX >>> 0, true);
  view.setUint32(byteOffset + 20, args.tileRect.originY >>> 0, true);
  view.setUint32(byteOffset + 24, 0, true);
  view.setUint32(byteOffset + 28, 0, true);
}

export function writeTileCompositeUniform(args: {
  device: GPUDevice;
  buffer: GPUBuffer;
  uniformData: ArrayBuffer;
  uniformStride: number;
  index: number;
  data: TileCompositeUniformWriteArgs;
}): number {
  const { device, buffer, uniformData, uniformStride, index, data } = args;
  const offset = index * uniformStride;
  const view = new DataView(uniformData);
  packTileCompositeUniform(view, 0, data);
  device.queue.writeBuffer(buffer, offset, uniformData);
  return offset;
}

export function writeLayerBlendUniform(args: {
  device: GPUDevice;
  buffer: GPUBuffer;
  offset: number;
  tileRect: TileRect;
  layerOpacity: number;
  blendMode: number;
  uniformBytes: number;
}): void {
  const { device, buffer, offset, tileRect, layerOpacity, blendMode, uniformBytes } = args;
  const blendData = new ArrayBuffer(uniformBytes);
  const blendView = new DataView(blendData);
  packLayerBlendUniform(blendView, 0, { tileRect, layerOpacity, blendMode });
  device.queue.writeBuffer(buffer, offset, blendData);
}

export function writeGradientUniform(args: {
  device: GPUDevice;
  buffer: GPUBuffer;
  offset: number;
  data: GradientUniformWriteArgs;
  uniformBytes: number;
}): number {
  const { device, buffer, offset, data, uniformBytes } = args;
  const gradientData = new ArrayBuffer(uniformBytes);
  const view = new DataView(gradientData);
  view.setUint32(0, data.canvasWidth >>> 0, true);
  view.setUint32(4, data.canvasHeight >>> 0, true);
  view.setUint32(8, data.tileOriginX >>> 0, true);
  view.setUint32(12, data.tileOriginY >>> 0, true);
  view.setFloat32(16, data.startX, true);
  view.setFloat32(20, data.startY, true);
  view.setFloat32(24, data.endX, true);
  view.setFloat32(28, data.endY, true);
  view.setFloat32(32, data.opacity, true);
  view.setUint32(36, toUintFlag(data.ditherEnabled), true);
  view.setFloat32(40, data.ditherStrength, true);
  view.setUint32(44, data.shape >>> 0, true);
  view.setUint32(48, data.blendMode >>> 0, true);
  view.setFloat32(52, TRANSPARENT_BACKDROP_EPS, true);
  view.setUint32(56, (data.selectionOriginX ?? 0) >>> 0, true);
  view.setUint32(60, (data.selectionOriginY ?? 0) >>> 0, true);
  view.setUint32(64, (data.selectionMode ?? 0) >>> 0, true);
  view.setUint32(68, (data.selectionExtentPacked ?? 0) >>> 0, true);
  view.setUint32(72, 0, true);
  view.setUint32(76, 0, true);
  device.queue.writeBuffer(buffer, offset, gradientData);
  return offset;
}

export function writeCurvesUniform(args: {
  device: GPUDevice;
  buffer: GPUBuffer;
  offset: number;
  data: CurvesUniformWriteArgs;
  uniformBytes: number;
}): number {
  const { device, buffer, offset, data, uniformBytes } = args;
  const curvesData = new ArrayBuffer(uniformBytes);
  const view = new DataView(curvesData);
  view.setUint32(0, data.canvasWidth >>> 0, true);
  view.setUint32(4, data.canvasHeight >>> 0, true);
  view.setUint32(8, data.tileOriginX >>> 0, true);
  view.setUint32(12, data.tileOriginY >>> 0, true);
  view.setUint32(16, (data.selectionOriginX ?? 0) >>> 0, true);
  view.setUint32(20, (data.selectionOriginY ?? 0) >>> 0, true);
  view.setUint32(24, (data.selectionMode ?? 0) >>> 0, true);
  view.setUint32(28, (data.selectionExtentPacked ?? 0) >>> 0, true);
  device.queue.writeBuffer(buffer, offset, curvesData);
  return offset;
}

export function writeSelectionFillUniform(args: {
  device: GPUDevice;
  buffer: GPUBuffer;
  offset: number;
  data: SelectionFillUniformWriteArgs;
  uniformBytes: number;
}): number {
  const { device, buffer, offset, data, uniformBytes } = args;
  const selectionData = new ArrayBuffer(uniformBytes);
  const view = new DataView(selectionData);
  view.setUint32(0, data.canvasWidth >>> 0, true);
  view.setUint32(4, data.canvasHeight >>> 0, true);
  view.setUint32(8, data.tileOriginX >>> 0, true);
  view.setUint32(12, data.tileOriginY >>> 0, true);
  view.setFloat32(16, data.fillColor[0], true);
  view.setFloat32(20, data.fillColor[1], true);
  view.setFloat32(24, data.fillColor[2], true);
  view.setFloat32(28, data.fillColor[3], true);
  view.setUint32(32, (data.selectionOriginX ?? 0) >>> 0, true);
  view.setUint32(36, (data.selectionOriginY ?? 0) >>> 0, true);
  view.setUint32(40, (data.selectionMode ?? 0) >>> 0, true);
  view.setUint32(44, (data.selectionExtentPacked ?? 0) >>> 0, true);
  device.queue.writeBuffer(buffer, offset, selectionData);
  return offset;
}

function writeTransformUniformData(
  view: DataView,
  byteOffset: number,
  data: TransformUniformWriteArgs
): void {
  const matrix = data.inverseMatrix ?? IDENTITY_TRANSFORM_MATRIX;
  const sourceBounds = data.sourceBounds ?? {
    left: 0,
    top: 0,
    right: data.canvasWidth,
    bottom: data.canvasHeight,
  };

  view.setUint32(byteOffset, data.tileOriginX >>> 0, true);
  view.setUint32(byteOffset + 4, data.tileOriginY >>> 0, true);
  view.setUint32(byteOffset + 8, data.canvasWidth >>> 0, true);
  view.setUint32(byteOffset + 12, data.canvasHeight >>> 0, true);

  view.setFloat32(byteOffset + 16, matrix[0] ?? 1, true);
  view.setFloat32(byteOffset + 20, matrix[1] ?? 0, true);
  view.setFloat32(byteOffset + 24, matrix[2] ?? 0, true);
  view.setFloat32(byteOffset + 28, data.sourceTextureOrigin[0], true);

  view.setFloat32(byteOffset + 32, matrix[3] ?? 0, true);
  view.setFloat32(byteOffset + 36, matrix[4] ?? 1, true);
  view.setFloat32(byteOffset + 40, matrix[5] ?? 0, true);
  view.setFloat32(byteOffset + 44, data.sourceTextureOrigin[1], true);

  view.setFloat32(byteOffset + 48, matrix[6] ?? 0, true);
  view.setFloat32(byteOffset + 52, matrix[7] ?? 0, true);
  view.setFloat32(byteOffset + 56, matrix[8] ?? 1, true);
  view.setFloat32(byteOffset + 60, 0, true);

  view.setFloat32(byteOffset + 64, sourceBounds.left, true);
  view.setFloat32(byteOffset + 68, sourceBounds.top, true);
  view.setFloat32(byteOffset + 72, sourceBounds.right, true);
  view.setFloat32(byteOffset + 76, sourceBounds.bottom, true);

  view.setFloat32(byteOffset + 80, data.destinationQuad[0] ?? 0, true);
  view.setFloat32(byteOffset + 84, data.destinationQuad[1] ?? 0, true);
  view.setFloat32(byteOffset + 88, data.destinationQuad[2] ?? 0, true);
  view.setFloat32(byteOffset + 92, data.destinationQuad[3] ?? 0, true);
  view.setFloat32(byteOffset + 96, data.destinationQuad[4] ?? 0, true);
  view.setFloat32(byteOffset + 100, data.destinationQuad[5] ?? 0, true);
  view.setFloat32(byteOffset + 104, data.destinationQuad[6] ?? 0, true);
  view.setFloat32(byteOffset + 108, data.destinationQuad[7] ?? 0, true);

  view.setUint32(byteOffset + 112, toUintFlag(data.quality === 'commit'), true);
  view.setUint32(byteOffset + 116, toUintFlag(data.clipToCell), true);
  view.setFloat32(byteOffset + 120, Math.max(0, data.sourceEdgePaddingPx), true);
  const samplingFlags =
    toUintFlag(data.clampSourceSamplingToBounds) |
    (toUintFlag(data.moveSourceSelectionAndHole) << 1) |
    (toUintFlag(data.sampleSelectionMaskAtSource) << 2) |
    (toUintFlag(data.skipDestinationPaste) << 3) |
    (toUintFlag(data.useSelectionMask) << 4) |
    (toUintFlag(!!data.ownedGpuSource) << 5);
  view.setUint32(byteOffset + 124, samplingFlags, true);
  view.setUint32(byteOffset + 128, (data.selectionOriginX ?? 0) >>> 0, true);
  view.setUint32(byteOffset + 132, (data.selectionOriginY ?? 0) >>> 0, true);
  view.setUint32(byteOffset + 136, (data.selectionMode ?? 0) >>> 0, true);
  view.setUint32(byteOffset + 140, (data.selectionExtentPacked ?? 0) >>> 0, true);
}

export function writeTransformUniform(args: {
  device: GPUDevice;
  buffer: GPUBuffer;
  offset: number;
  data: TransformUniformWriteArgs;
  uniformBytes: number;
}): number {
  const { device, buffer, offset, data, uniformBytes } = args;
  const transformData = new ArrayBuffer(uniformBytes);
  const view = new DataView(transformData);
  writeTransformUniformData(view, 0, data);
  device.queue.writeBuffer(buffer, offset, transformData);
  return offset;
}

export function writeTransformUniformBatch(args: {
  device: GPUDevice;
  buffer: GPUBuffer;
  offset: number;
  data: readonly TransformUniformWriteArgs[];
  uniformBytes: number;
  uniformStride: number;
}): number[] {
  const { device, buffer, offset, data, uniformBytes, uniformStride } = args;
  if (data.length <= 0) return [];
  const byteLength = (data.length - 1) * uniformStride + uniformBytes;
  const transformData = new ArrayBuffer(byteLength);
  const view = new DataView(transformData);
  const offsets: number[] = [];
  for (let i = 0; i < data.length; i += 1) {
    const uniform = data[i];
    if (!uniform) continue;
    const relativeOffset = i * uniformStride;
    writeTransformUniformData(view, relativeOffset, uniform);
    offsets.push(offset + relativeOffset);
  }
  device.queue.writeBuffer(buffer, offset, transformData);
  return offsets;
}

export function resolveSelectionFillColor(
  color: string,
  opacity: number
): [number, number, number, number] {
  const alpha = clampUnitInterval(opacity);
  const expanded = normalizeHexColorInput(color);
  if (!/^[0-9a-fA-F]{6}$/.test(expanded)) {
    return [0, 0, 0, alpha];
  }

  const r = Number.parseInt(expanded.slice(0, 2), 16) / 255;
  const g = Number.parseInt(expanded.slice(2, 4), 16) / 255;
  const b = Number.parseInt(expanded.slice(4, 6), 16) / 255;
  return [r, g, b, alpha];
}

export function toGradientLutInput(gradient: GpuGradientRenderParams): GradientRampLutUpdateInput {
  return {
    colorStops: gradient.colorStops,
    opacityStops: gradient.opacityStops,
    reverse: gradient.reverse,
    transparency: gradient.transparency,
    foregroundColor: gradient.foregroundColor,
    backgroundColor: gradient.backgroundColor,
  };
}

export function encodeGradientShape(shape: GpuGradientRenderParams['shape']): number {
  switch (shape) {
    case 'radial':
      return 1;
    case 'angle':
      return 2;
    case 'reflected':
      return 3;
    case 'diamond':
      return 4;
    case 'linear':
    default:
      return 0;
  }
}

export function encodeLayerBlendMode(blendMode: GpuRenderableLayer['blendMode']): number {
  switch (blendMode) {
    case 'normal':
      return 0;
    case 'dissolve':
      return 1;
    case 'darken':
      return 2;
    case 'multiply':
      return 3;
    case 'color-burn':
      return 4;
    case 'linear-burn':
      return 5;
    case 'darker-color':
      return 6;
    case 'lighten':
      return 7;
    case 'screen':
      return 8;
    case 'color-dodge':
      return 9;
    case 'linear-dodge':
      return 10;
    case 'lighter-color':
      return 11;
    case 'overlay':
      return 12;
    case 'soft-light':
      return 13;
    case 'hard-light':
      return 14;
    case 'vivid-light':
      return 15;
    case 'linear-light':
      return 16;
    case 'pin-light':
      return 17;
    case 'hard-mix':
      return 18;
    case 'difference':
      return 19;
    case 'exclusion':
      return 20;
    case 'subtract':
      return 21;
    case 'divide':
      return 22;
    case 'hue':
      return 23;
    case 'saturation':
      return 24;
    case 'color':
      return 25;
    case 'luminosity':
      return 26;
    default:
      return 0;
  }
}
