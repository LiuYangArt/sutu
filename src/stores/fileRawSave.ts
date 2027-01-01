import { invoke } from '@/platform/adapter';
import { t } from '@/i18n';
import { useToastStore } from './toast';
import type { ProjectDataV2, ProjectFormat } from '@/platform/formats/types';
import type { FileFormat } from './document';
import { useDocumentStore } from './document';
import { useSettingsStore } from './settings';
import { getCanvasFlattenedImageDataRaw, getCanvasLayerImageDataRaw } from './fileCanvasExport';
import { resolveWebDraftFormatHint } from './fileStoreUtils';
import {
  buildRawSaveFrame,
  type BuildRawSaveFrameArgs,
  type RawSaveImageData,
  type RawSaveLayerImageData,
  type RawSaveWorkspaceCheckpoint,
} from './rawSaveFrameCore';

export { buildRawSaveFrame } from './rawSaveFrameCore';
export type {
  BuildRawSaveFrameArgs,
  RawBlobDescriptor,
  RawLayerBlobDescriptor,
  RawSaveFrameHeaderForTest,
  RawSaveImageData,
  RawSaveLayerImageData,
  RawSaveWorkspaceCheckpoint,
} from './rawSaveFrameCore';

export interface FileOperationResult {
  success: boolean;
  path?: string;
  error?: string;
  workspaceSynced?: boolean;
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

interface RawSaveFrameWorkerLayer {
  layerId: string;
  width: number;
  height: number;
  buffer: ArrayBuffer;
}

interface RawSaveFrameWorkerImage {
  width: number;
  height: number;
  buffer: ArrayBuffer;
}

interface RawSaveFrameWorkerRequest {
  type: 'build_raw_save_frame';
  requestId: number;
  path: string;
  format: ProjectFormat;
  workspaceCheckpoint: RawSaveWorkspaceCheckpoint | null;
  project: ProjectDataV2;
  layers: RawSaveFrameWorkerLayer[];
  flattened: RawSaveFrameWorkerImage | null;
  compress: boolean;
}

interface RawSaveFrameWorkerSuccessResponse {
  type: 'build_raw_save_frame_success';
  requestId: number;
  frame: ArrayBuffer;
}

interface RawSaveFrameWorkerErrorResponse {
  type: 'build_raw_save_frame_error';
  requestId: number;
  error: string;
}

type RawSaveFrameWorkerResponse =
  | RawSaveFrameWorkerSuccessResponse
  | RawSaveFrameWorkerErrorResponse;

interface PendingRawFrameRequest {
  resolve: (frame: ArrayBuffer) => void;
  reject: (error: Error) => void;
}

let rawSaveFrameWorker: Worker | null | undefined;
let rawSaveFrameRequestSeq = 1;
const pendingRawFrameRequests = new Map<number, PendingRawFrameRequest>();

function clearPendingRawFrameRequests(error: Error): void {
  const pending = Array.from(pendingRawFrameRequests.values());
  pendingRawFrameRequests.clear();
  for (const entry of pending) {
    entry.reject(error);
  }
}

function ensureRawSaveFrameWorker(): Worker {
  if (rawSaveFrameWorker) return rawSaveFrameWorker;
  if (rawSaveFrameWorker === null || typeof Worker === 'undefined') {
    rawSaveFrameWorker = null;
    throw new Error('[fileRawSave] Raw save frame worker is unavailable');
  }

  try {
    const worker = new Worker(new URL('./rawSaveFrame.worker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onmessage = (event: MessageEvent<RawSaveFrameWorkerResponse>) => {
      const payload = event.data;
      const pending = pendingRawFrameRequests.get(payload.requestId);
      if (!pending) return;
      pendingRawFrameRequests.delete(payload.requestId);
      if (payload.type === 'build_raw_save_frame_success') {
        pending.resolve(payload.frame);
        return;
      }
      pending.reject(new Error(payload.error));
    };
    worker.onerror = (event) => {
      rawSaveFrameWorker = null;
      clearPendingRawFrameRequests(
        new Error(event.message || '[fileRawSave] Raw save frame worker failed')
      );
    };
    rawSaveFrameWorker = worker;
  } catch (error) {
    rawSaveFrameWorker = null;
    throw error instanceof Error ? error : new Error(String(error));
  }
  return rawSaveFrameWorker;
}

function imageDataToTransferable(imageData: RawSaveImageData): RawSaveFrameWorkerImage {
  if (!(imageData.data.buffer instanceof ArrayBuffer)) {
    throw new Error('[fileRawSave] Raw image data is not backed by an ArrayBuffer');
  }
  if (
    imageData.data.byteOffset !== 0 ||
    imageData.data.byteLength !== imageData.data.buffer.byteLength
  ) {
    throw new Error('[fileRawSave] Raw image data is not backed by a whole transferable buffer');
  }
  return {
    width: imageData.width,
    height: imageData.height,
    buffer: imageData.data.buffer,
  };
}

async function buildRawSaveFrameWithWorker(args: BuildRawSaveFrameArgs): Promise<ArrayBuffer> {
  const worker = ensureRawSaveFrameWorker();
  const requestId = rawSaveFrameRequestSeq++;
  const layers = args.layerImages.map((layer) => ({
    layerId: layer.layerId,
    ...imageDataToTransferable(layer.imageData),
  }));
  const flattened = args.flattenedImageData
    ? imageDataToTransferable(args.flattenedImageData)
    : null;
  const transfers: Transferable[] = [
    ...layers.map((layer) => layer.buffer),
    ...(flattened ? [flattened.buffer] : []),
  ];
  const request: RawSaveFrameWorkerRequest = {
    type: 'build_raw_save_frame',
    requestId,
    path: args.path,
    format: args.format,
    workspaceCheckpoint: args.workspaceCheckpoint,
    project: args.project,
    layers,
    flattened,
    compress: true,
  };

  return await new Promise<ArrayBuffer>((resolve, reject) => {
    pendingRawFrameRequests.set(requestId, { resolve, reject });
    try {
      worker.postMessage(request, transfers);
    } catch (error) {
      pendingRawFrameRequests.delete(requestId);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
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

async function collectRawSaveFrameArgs(
  payload: DesktopSavePayload
): Promise<BuildRawSaveFrameArgs | null> {
  const layerImages = await collectRawLayerImages();
  if (!layerImages) return null;
  const flattenedImageData =
    payload.format === 'psd' ? await getCanvasFlattenedImageDataRaw() : null;
  if (payload.format === 'psd' && !flattenedImageData) return null;
  const format: ProjectFormat = payload.format === 'psd' ? 'psd' : 'ora';
  return {
    path: payload.path,
    format,
    workspaceCheckpoint: payload.workspaceCheckpoint,
    project: payload.project,
    layerImages,
    flattenedImageData,
  };
}

async function trySaveProjectRaw(payload: DesktopSavePayload): Promise<FileOperationResult | null> {
  if (payload.format !== 'psd' && payload.format !== 'ora') return null;
  const frameArgs = await collectRawSaveFrameArgs(payload);
  if (!frameArgs) return null;

  let frame: Uint8Array;
  try {
    frame = new Uint8Array(await buildRawSaveFrameWithWorker(frameArgs));
  } catch (error) {
    console.warn(
      '[file] Raw save frame worker failed, falling back to main thread frame build',
      error
    );
    const fallbackFrameArgs = await collectRawSaveFrameArgs(payload);
    if (!fallbackFrameArgs) return null;
    frame = buildRawSaveFrame(fallbackFrameArgs);
  }
  const result = await invokeRawProjectSave(frame);
  if (result?.success) {
    return {
      success: true,
      path: result.path ?? payload.path,
      workspaceSynced: result.workspaceSynced,
    };
  }
  if (isProtectedPsdError(result)) return result;
  console.warn(
    '[file] Raw project save returned failure, falling back to JSON save',
    result?.error
  );
  return null;
}

function isProtectedPsdError(result: FileOperationResult | null): boolean {
  return /PSD_(ORIGINAL_PROTECTED|WRITE_FAILED):/.test(result?.error ?? '');
}

function reportPsdFailure(result: FileOperationResult): FileOperationResult {
  if (!isProtectedPsdError(result)) return result;
  const error = t(
    result.error?.includes('PSD_ORIGINAL_PROTECTED:')
      ? 'fileStore.error.psdOriginalProtected'
      : 'fileStore.error.psdWriteFailed'
  );
  useToastStore.getState().pushToast(error, { variant: 'error' });
  return { ...result, error };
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
  let rawResult: FileOperationResult | null = null;
  if (args.useRaw) {
    try {
      rawResult = await trySaveProjectRaw(args.payload);
    } catch (rawError) {
      console.warn('[file] Raw project save failed, falling back to JSON save', rawError);
    }
  }
  // Only transport failures can retry. A refused disk write must stay refused.
  if (rawResult) return reportPsdFailure(rawResult);
  const project = args.useRaw ? await args.buildJsonFallbackProject() : args.payload.project;
  return reportPsdFailure(await saveProjectJson({ ...args.payload, project }));
}
