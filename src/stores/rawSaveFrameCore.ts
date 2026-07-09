import type { ProjectDataV2, ProjectFormat } from '@/platform/formats/types';
import type { WorkspaceCheckpointSaveRequest } from '@/platform/workspace/types';
import { compressLz4PrependSize } from '@/utils/lz4';

export const RAW_SAVE_MAGIC_BYTES = Uint8Array.from([0x53, 0x55, 0x54, 0x42]);
export const RAW_SAVE_VERSION = 1;
export const RAW_SAVE_PREFIX_LEN = 12;
export const RASTER_CODEC_RAW_RGBA = 'raw_rgba';
export const RASTER_CODEC_RAW_RGBA_LZ4 = 'raw_rgba_lz4';

export type RawSaveRasterCodec = typeof RASTER_CODEC_RAW_RGBA | typeof RASTER_CODEC_RAW_RGBA_LZ4;
export type RawSaveWorkspaceCheckpoint = Omit<WorkspaceCheckpointSaveRequest, 'project'>;

export interface RawSaveImageData {
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
}

export interface RawBlobDescriptor {
  width: number;
  height: number;
  offset: number;
  byteLength: number;
  codec: RawSaveRasterCodec;
}

export interface RawLayerBlobDescriptor extends RawBlobDescriptor {
  layerId: string;
}

export interface RawSaveFrameHeaderForTest {
  path: string;
  format: ProjectFormat;
  workspaceCheckpoint: RawSaveWorkspaceCheckpoint | null;
  project: ProjectDataV2;
  layerBlobs: RawLayerBlobDescriptor[];
  flattenedBlob: RawBlobDescriptor | null;
}

export interface RawSaveLayerImageData {
  layerId: string;
  imageData: RawSaveImageData;
}

export interface BuildRawSaveFrameArgs {
  path: string;
  format: ProjectFormat;
  workspaceCheckpoint: RawSaveWorkspaceCheckpoint | null;
  project: ProjectDataV2;
  layerImages: RawSaveLayerImageData[];
  flattenedImageData: RawSaveImageData | null;
}

export interface BuildRawSaveFrameOptions {
  compress?: boolean;
}

interface PreparedBlob {
  bytes: Uint8Array;
  offset: number;
  byteLength: number;
  codec: RawSaveRasterCodec;
}

function checkedAdd(left: number, right: number, label: string): number {
  const value = left + right;
  if (!Number.isSafeInteger(value)) {
    throw new Error(`[fileRawSave] ${label} length overflow`);
  }
  return value;
}

function getRgbaByteLength(imageData: RawSaveImageData, label: string): number {
  const { width, height, data } = imageData;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`[fileRawSave] Invalid ${label} dimensions: ${width}x${height}`);
  }
  const pixelCount = width * height;
  if (!Number.isSafeInteger(pixelCount)) {
    throw new Error(`[fileRawSave] ${label} pixel count overflow`);
  }
  const expectedLength = pixelCount * 4;
  if (!Number.isSafeInteger(expectedLength)) {
    throw new Error(`[fileRawSave] ${label} byte length overflow`);
  }
  if (data.byteLength !== expectedLength) {
    throw new Error(
      `[fileRawSave] Invalid ${label} byte length: expected ${expectedLength}, got ${data.byteLength}`
    );
  }
  return expectedLength;
}

function stripInlinePixelPayloads(project: ProjectDataV2): ProjectDataV2 {
  return {
    width: project.width,
    height: project.height,
    dpi: project.dpi,
    metadata: project.metadata,
    layers: project.layers.map((layer) => ({
      id: layer.id,
      name: layer.name,
      type: layer.type,
      visible: layer.visible,
      locked: layer.locked,
      opacity: layer.opacity,
      blendMode: layer.blendMode,
      isBackground: layer.isBackground,
      offsetX: layer.offsetX,
      offsetY: layer.offsetY,
    })),
    thumbnailPngBytes: project.thumbnailPngBytes,
    legacyThumbnailBase64: project.legacyThumbnailBase64,
    benchmark: project.benchmark,
  };
}

function writeU32Le(target: Uint8Array, offset: number, value: number): void {
  target[offset] = value & 0xff;
  target[offset + 1] = (value >>> 8) & 0xff;
  target[offset + 2] = (value >>> 16) & 0xff;
  target[offset + 3] = (value >>> 24) & 0xff;
}

function asUint8Array(data: Uint8Array | Uint8ClampedArray): Uint8Array {
  return data instanceof Uint8Array
    ? data
    : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function prepareBlobBytes(
  imageData: RawSaveImageData,
  label: string,
  compress: boolean
): Omit<PreparedBlob, 'offset'> {
  const byteLength = getRgbaByteLength(imageData, label);
  const rawBytes = asUint8Array(imageData.data);
  if (!compress) {
    return { bytes: rawBytes, byteLength, codec: RASTER_CODEC_RAW_RGBA };
  }

  const compressed = compressLz4PrependSize(rawBytes);
  if (compressed && compressed.byteLength < rawBytes.byteLength) {
    return {
      bytes: compressed,
      byteLength: compressed.byteLength,
      codec: RASTER_CODEC_RAW_RGBA_LZ4,
    };
  }
  return { bytes: rawBytes, byteLength, codec: RASTER_CODEC_RAW_RGBA };
}

export function buildRawSaveFrame(
  args: BuildRawSaveFrameArgs,
  options: BuildRawSaveFrameOptions = {}
): Uint8Array {
  const compress = options.compress === true;
  let blobOffset = 0;
  const preparedBlobs: PreparedBlob[] = [];
  const layerBlobs: RawLayerBlobDescriptor[] = args.layerImages.map(({ layerId, imageData }) => {
    const prepared = prepareBlobBytes(imageData, `layer ${layerId}`, compress);
    const descriptor: RawLayerBlobDescriptor = {
      layerId,
      width: imageData.width,
      height: imageData.height,
      offset: blobOffset,
      byteLength: prepared.byteLength,
      codec: prepared.codec,
    };
    preparedBlobs.push({ ...prepared, offset: blobOffset });
    blobOffset = checkedAdd(blobOffset, prepared.byteLength, 'blob area');
    return descriptor;
  });

  let flattenedBlob: RawBlobDescriptor | null = null;
  if (args.flattenedImageData) {
    const prepared = prepareBlobBytes(args.flattenedImageData, 'flattened image', compress);
    flattenedBlob = {
      width: args.flattenedImageData.width,
      height: args.flattenedImageData.height,
      offset: blobOffset,
      byteLength: prepared.byteLength,
      codec: prepared.codec,
    };
    preparedBlobs.push({ ...prepared, offset: blobOffset });
    blobOffset = checkedAdd(blobOffset, prepared.byteLength, 'blob area');
  }

  const header: RawSaveFrameHeaderForTest = {
    path: args.path,
    format: args.format,
    workspaceCheckpoint: args.workspaceCheckpoint,
    project: stripInlinePixelPayloads(args.project),
    layerBlobs,
    flattenedBlob,
  };
  const headerBytes = new TextEncoder().encode(JSON.stringify(header));
  if (headerBytes.byteLength > 0xffffffff) {
    throw new Error('[fileRawSave] Raw save header is too large');
  }

  const frameLength = checkedAdd(
    checkedAdd(RAW_SAVE_PREFIX_LEN, headerBytes.byteLength, 'frame'),
    blobOffset,
    'frame'
  );
  const frame = new Uint8Array(frameLength);
  frame.set(RAW_SAVE_MAGIC_BYTES, 0);
  writeU32Le(frame, 4, RAW_SAVE_VERSION);
  writeU32Le(frame, 8, headerBytes.byteLength);
  frame.set(headerBytes, RAW_SAVE_PREFIX_LEN);

  const blobStart = RAW_SAVE_PREFIX_LEN + headerBytes.byteLength;
  for (const blob of preparedBlobs) {
    frame.set(blob.bytes, blobStart + blob.offset);
  }
  return frame;
}
