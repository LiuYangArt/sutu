import { invoke } from '@/platform/adapter';
import type { ProjectDataV2, ProjectFormat } from '@/platform/formats/types';
import type { WorkspaceCheckpointSaveRequest } from '@/platform/workspace/types';
import type { FileFormat } from './document';
import { useDocumentStore } from './document';
import { useSettingsStore } from './settings';
import { getCanvasFlattenedImageDataRaw, getCanvasLayerImageDataRaw } from './fileCanvasExport';
import { resolveWebDraftFormatHint } from './fileStoreUtils';

const RAW_SAVE_MAGIC_BYTES = Uint8Array.from([0x53, 0x55, 0x54, 0x42]);
const RAW_SAVE_VERSION = 1;
const RAW_SAVE_PREFIX_LEN = 12;
const RASTER_CODEC_RAW_RGBA = 'raw_rgba';

export interface FileOperationResult {
  success: boolean;
  path?: string;
  error?: string;
}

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
  codec: typeof RASTER_CODEC_RAW_RGBA;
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

export type RawSaveWorkspaceCheckpoint = Omit<WorkspaceCheckpointSaveRequest, 'project'>;

interface RawSaveHeader {
  path: string;
  format: ProjectFormat;
  workspaceCheckpoint: RawSaveWorkspaceCheckpoint | null;
  project: ProjectDataV2;
  layerBlobs: RawLayerBlobDescriptor[];
  flattenedBlob: RawBlobDescriptor | null;
}

export interface BuildRawSaveFrameArgs {
  path: string;
  format: ProjectFormat;
  workspaceCheckpoint: RawSaveWorkspaceCheckpoint | null;
  project: ProjectDataV2;
  layerImages: RawSaveLayerImageData[];
  flattenedImageData: RawSaveImageData | null;
}

interface PreparedBlob {
  bytes: Uint8Array | Uint8ClampedArray;
  offset: number;
  byteLength: number;
}

export interface DesktopSavePayload {
  path: string;
  format: FileFormat;
  project: ProjectDataV2;
  workspaceCheckpoint: RawSaveWorkspaceCheckpoint;
}

export interface DesktopRawSaveFallbackArgs {
  payload: DesktopSavePayload;
  useRaw: boolean;
  buildJsonFallbackProject: () => Promise<ProjectDataV2>;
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

export function buildRawSaveFrame(args: BuildRawSaveFrameArgs): Uint8Array {
  let blobOffset = 0;
  const preparedBlobs: PreparedBlob[] = [];
  const layerBlobs: RawLayerBlobDescriptor[] = args.layerImages.map(({ layerId, imageData }) => {
    const byteLength = getRgbaByteLength(imageData, `layer ${layerId}`);
    const descriptor: RawLayerBlobDescriptor = {
      layerId,
      width: imageData.width,
      height: imageData.height,
      offset: blobOffset,
      byteLength,
      codec: RASTER_CODEC_RAW_RGBA,
    };
    preparedBlobs.push({ bytes: imageData.data, offset: blobOffset, byteLength });
    blobOffset = checkedAdd(blobOffset, byteLength, 'blob area');
    return descriptor;
  });

  let flattenedBlob: RawBlobDescriptor | null = null;
  if (args.flattenedImageData) {
    const byteLength = getRgbaByteLength(args.flattenedImageData, 'flattened image');
    flattenedBlob = {
      width: args.flattenedImageData.width,
      height: args.flattenedImageData.height,
      offset: blobOffset,
      byteLength,
      codec: RASTER_CODEC_RAW_RGBA,
    };
    preparedBlobs.push({ bytes: args.flattenedImageData.data, offset: blobOffset, byteLength });
    blobOffset = checkedAdd(blobOffset, byteLength, 'blob area');
  }

  const header: RawSaveHeader = {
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

export async function invokeRawProjectSave(frame: Uint8Array): Promise<FileOperationResult> {
  return invoke<FileOperationResult>('save_project_v2_raw', frame);
}

export function createManualSaveWorkspaceCheckpoint(
  targetPath: string,
  targetFormat: FileFormat
): RawSaveWorkspaceCheckpoint {
  return {
    reason: 'manual-save-sync',
    sourceFilePath: targetPath,
    sourceFormatHint: resolveWebDraftFormatHint(targetPath, targetFormat),
    clearRecoverable: true,
    keepAutosaveCount: useSettingsStore.getState().general.desktopWorkspaceCheckpointLimit,
  };
}

export function canUseRawDesktopSave(runtime: 'web' | 'tauri', targetFormat: FileFormat): boolean {
  return runtime === 'tauri' && (targetFormat === 'psd' || targetFormat === 'ora');
}

async function collectRawLayerImages(): Promise<RawSaveLayerImageData[] | null> {
  const layers = useDocumentStore.getState().layers.filter((layer) => layer.type === 'raster');
  const rawImages: RawSaveLayerImageData[] = [];
  for (const layer of layers) {
    const imageData = await getCanvasLayerImageDataRaw(layer.id);
    if (!imageData) return null;
    rawImages.push({ layerId: layer.id, imageData });
  }
  return rawImages;
}

async function trySaveProjectRaw(payload: DesktopSavePayload): Promise<boolean> {
  if (payload.format !== 'psd' && payload.format !== 'ora') return false;
  const layerImages = await collectRawLayerImages();
  if (!layerImages) return false;
  const flattenedImageData =
    payload.format === 'psd' ? await getCanvasFlattenedImageDataRaw() : null;
  if (payload.format === 'psd' && !flattenedImageData) return false;

  const frame = buildRawSaveFrame({
    path: payload.path,
    format: payload.format,
    workspaceCheckpoint: payload.workspaceCheckpoint,
    project: payload.project,
    layerImages,
    flattenedImageData,
  });
  const result = await invokeRawProjectSave(frame);
  if (result?.success) return true;
  console.warn(
    '[file] Raw project save returned failure, falling back to JSON save',
    result?.error
  );
  return false;
}

async function saveProjectJson(payload: DesktopSavePayload): Promise<FileOperationResult> {
  return invoke<FileOperationResult>('save_project_v2', {
    path: payload.path,
    format: payload.format,
    project: payload.project,
    workspaceCheckpoint: payload.workspaceCheckpoint,
  });
}

export async function saveDesktopProjectWithRawFallback(
  args: DesktopRawSaveFallbackArgs
): Promise<FileOperationResult> {
  let savedRaw = false;
  if (args.useRaw) {
    try {
      savedRaw = await trySaveProjectRaw(args.payload);
    } catch (rawError) {
      console.warn('[file] Raw project save failed, falling back to JSON save', rawError);
    }
  }
  if (savedRaw) return { success: true, path: args.payload.path };
  const project = args.useRaw ? await args.buildJsonFallbackProject() : args.payload.project;
  return saveProjectJson({ ...args.payload, project });
}
