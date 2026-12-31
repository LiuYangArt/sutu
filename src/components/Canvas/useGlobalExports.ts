import { waitForCanvasEdits } from './layerOperations/canvasEditOrder';
import type { CanvasLayerPng } from '@/stores/fileCanvasExport';
import { useEffect, useRef, type RefObject } from 'react';
import {
  BaseDirectory,
  invoke,
  isTauriRuntime,
  join,
  mkdir,
  tempDir,
  writeFile,
} from '@/platform/adapter';
import { type BlendMode, type ResizeCanvasOptions } from '@/stores/document';
import { CANVAS_DIRTY_TILE_SIZE } from '@/stores/canvasDirtyTiles';
import { useSettingsStore } from '@/stores/settings';
import { floatingEditSessionStore } from './floatingEdit/public';
import { logMoveSelectionPerfDiag } from './moveSelectionPerfDiag';
import { LayerRenderer } from '@/utils/layerRenderer';
import { type M4ParityGateOptions, type M4ParityGateResult } from '@/test/m4FeatureParityGate';
import type { KritaPressureGateResult } from '@/engine/kritaParityInput/testing/gateRunner';
import type {
  FixedStrokeCaptureLoadResult,
  FixedStrokeCaptureSaveResult,
} from '@/test/strokeCaptureFixedFile';
import type { StrokeCaptureData, StrokeReplayOptions } from '@/test/StrokeCapture';
import { appHyphenStorageKey } from '@/constants/appMeta';
import {
  canvasToDisplayUrl,
  cloneCanvasElement,
  imageDataToCanvas,
} from '@/components/Canvas/displayPreview';
import { encodeCanvasToPngBytes, encodeImageDataToPngBytesWithTiming } from '@/utils/pngEncode';
import { consumeLastGpuLayerReadbackTileCount } from '@/stores/desktopWorkspaceMetrics';
import { bytesToBase64 } from '@/artboard/utils';
import { compressLz4PrependSize } from '@/utils/lz4';
import type { StrokeFinalizeDebugSnapshot } from '@/utils/strokeBuffer';
import {
  getTabletInputTraceFileHint,
  isTabletInputTraceEnabled,
  logTabletTrace,
  setTabletInputTraceEnabled,
} from '@/utils/tabletTrace';
import {
  GPUContext,
  type GpuBrushCommitReadbackMode,
  persistResidencyBudgetFromProbe,
  type GpuBrushCommitMetricsSnapshot,
} from '@/gpu';
import {
  type SplineLabLoadResult,
  type SplineLabSaveResult,
} from './splineStroke/splineLabArtifact';
import {
  loadFixedStrokeCapture,
  loadSplineLabLatest,
  parseStrokeCaptureInput,
  saveFixedStrokeCapture,
  saveSplineLabCase,
} from './strokeCaptureDebugPersistence';
import {
  createLoadLayerImagesHandler,
  type LoadLayerImagesFn,
} from './useGlobalExportsLayerLoader';
import { applyStrokeCaptureReplayContext } from './useGlobalExportsReplayContext';
import type {
  ArtboardManagedDirtyTileCoord,
  ArtboardManagedDirtyTileRasterPayload,
} from '@/artboard/types';

type M4ParityGateModule = typeof import('@/test/m4FeatureParityGate');
type KritaPressureGateModule = typeof import('@/engine/kritaParityInput/testing/gateRunner');

interface UseGlobalExportsParams {
  layerRendererRef: RefObject<LayerRenderer | null>;
  compositeAndRender: () => void;
  fillActiveLayer: (color: string) => void;
  handleClearSelection: () => void;
  handleUndo: () => void;
  handleRedo: () => void;
  jumpToHistoryIndex?: (targetIndex: number) => Promise<boolean>;
  handleClearLayer: () => void;
  handleDuplicateLayer: (from: string, to: string) => void;
  handleDuplicateActiveLayer?: () => void;
  handleCopyImage?: () => void | Promise<void>;
  handlePreviewLayerBlendMode?: (ids: string[], blendMode: BlendMode) => number;
  handleClearLayerBlendModePreview?: () => number;
  handleSetLayerOpacity?: (ids: string[], opacity: number) => number;
  handleSetLayerBlendMode?: (ids: string[], blendMode: BlendMode) => number;
  handleRemoveLayer: (id: string) => void;
  handleRemoveLayers?: (ids: string[]) => number;
  handleMergeSelectedLayers?: (ids?: string[]) => number;
  handleMergeAllLayers?: () => number;
  handleResizeCanvas: (options: ResizeCanvasOptions) => void;
  getGpuDiagnosticsSnapshot?: () => unknown;
  resetGpuDiagnostics?: () => boolean;
  getGpuStrokeHistoryStats?: () => unknown;
  getGpuLayerStackCacheStats?: () => unknown;
  getGpuBrushCommitMetricsSnapshot?: () => GpuBrushCommitMetricsSnapshot | null;
  resetGpuBrushCommitMetrics?: () => boolean;
  getGpuBrushCommitReadbackMode?: () => GpuBrushCommitReadbackMode;
  setGpuBrushCommitReadbackMode?: (mode: GpuBrushCommitReadbackMode) => boolean;
  getGpuBrushNoReadbackPilot?: () => boolean;
  setGpuBrushNoReadbackPilot?: (enabled: boolean) => boolean;
  getStrokeFinalizeDebugSnapshot?: () => StrokeFinalizeDebugSnapshot | null;
  markGpuLayerDirty?: (layerIds?: string | string[]) => void;
  getLayerRevision?: (layerId: string) => number;
  exportGpuLayerImageData?: (layerId: string) => Promise<ImageData | null>;
  exportGpuFlattenedImageData?: () => Promise<ImageData | null>;
  syncGpuLayerToCpu?: (layerId: string) => Promise<boolean>;
  syncAllGpuLayersToCpu?: () => Promise<number>;
  finalizeFloatingSelectionSession?: (reason?: string) => void;
  startStrokeCapture?: () => boolean;
  stopStrokeCapture?: () => StrokeCaptureData | null;
  getLastStrokeCapture?: () => StrokeCaptureData | null;
  replayStrokeCapture?: (
    capture?: StrokeCaptureData | string,
    options?: StrokeReplayOptions
  ) => Promise<{ events: number; durationMs: number } | null>;
  downloadStrokeCapture?: (fileName?: string, capture?: StrokeCaptureData | string) => boolean;
}
function waitForAnimationFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}
function imageDataToDataUrl(imageData: ImageData): string | undefined {
  const canvas = document.createElement('canvas');
  canvas.width = imageData.width;
  canvas.height = imageData.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return undefined;
  ctx.putImageData(imageData, 0, 0);
  return canvas.toDataURL('image/png');
}
async function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array | undefined> {
  return await encodeCanvasToPngBytes(canvas);
}
const ARTBOARD_THUMBNAIL_SIZE = 256;

function renderThumbnailCanvas(sourceCanvas: HTMLCanvasElement): HTMLCanvasElement | null {
  const thumbnailCanvas = document.createElement('canvas');
  thumbnailCanvas.width = ARTBOARD_THUMBNAIL_SIZE;
  thumbnailCanvas.height = ARTBOARD_THUMBNAIL_SIZE;
  const ctx = thumbnailCanvas.getContext('2d');
  if (!ctx) return null;

  const scale = Math.min(
    ARTBOARD_THUMBNAIL_SIZE / sourceCanvas.width,
    ARTBOARD_THUMBNAIL_SIZE / sourceCanvas.height
  );
  const drawWidth = sourceCanvas.width * scale;
  const drawHeight = sourceCanvas.height * scale;
  const drawX = (ARTBOARD_THUMBNAIL_SIZE - drawWidth) / 2;
  const drawY = (ARTBOARD_THUMBNAIL_SIZE - drawHeight) / 2;

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, ARTBOARD_THUMBNAIL_SIZE, ARTBOARD_THUMBNAIL_SIZE);
  ctx.drawImage(sourceCanvas, drawX, drawY, drawWidth, drawHeight);
  return thumbnailCanvas;
}
const SUTU_DIRTY_TILE_SIZE = CANVAS_DIRTY_TILE_SIZE;
const TILE_READ_SLICE_BUDGET_MS = 6;

function readLayerTileRgbaPayload(args: {
  ctx: CanvasRenderingContext2D;
  canvas: HTMLCanvasElement;
  tile: ArtboardManagedDirtyTileCoord;
}): ArtboardManagedDirtyTileRasterPayload {
  const tileLeft = args.tile.x * SUTU_DIRTY_TILE_SIZE;
  const tileTop = args.tile.y * SUTU_DIRTY_TILE_SIZE;
  const tileRight = tileLeft + SUTU_DIRTY_TILE_SIZE;
  const tileBottom = tileTop + SUTU_DIRTY_TILE_SIZE;
  const copyLeft = Math.max(0, tileLeft);
  const copyTop = Math.max(0, tileTop);
  const copyRight = Math.min(args.canvas.width, tileRight);
  const copyBottom = Math.min(args.canvas.height, tileBottom);
  const rgba = new Uint8ClampedArray(SUTU_DIRTY_TILE_SIZE * SUTU_DIRTY_TILE_SIZE * 4);

  if (copyLeft < copyRight && copyTop < copyBottom) {
    const imageData = args.ctx.getImageData(
      copyLeft,
      copyTop,
      copyRight - copyLeft,
      copyBottom - copyTop
    );
    const destOriginX = copyLeft - tileLeft;
    const destOriginY = copyTop - tileTop;
    for (let row = 0; row < imageData.height; row += 1) {
      const srcOffset = row * imageData.width * 4;
      const destOffset = ((destOriginY + row) * SUTU_DIRTY_TILE_SIZE + destOriginX) * 4;
      rgba.set(imageData.data.subarray(srcOffset, srcOffset + imageData.width * 4), destOffset);
    }
  }

  const rawBytes = new Uint8Array(rgba.buffer.slice(0));
  const compressedBytes = compressLz4PrependSize(rawBytes);

  const transportBytes = compressedBytes ?? rawBytes;

  return {
    x: args.tile.x,
    y: args.tile.y,
    rgbaBase64: bytesToBase64(transportBytes),
    rgbaByteLength: transportBytes.length,
    rgbaCodec: compressedBytes ? 'raw_rgba_lz4' : 'raw_rgba',
  };
}

function registerLayerImageLoader(args: {
  win: Window & {
    __loadLayerImages?: LoadLayerImagesFn;
  };
  layerRendererRef: RefObject<LayerRenderer | null>;
  bridgeScaleStagingRef: RefObject<{
    canvas: HTMLCanvasElement;
    ctx: CanvasRenderingContext2D;
  } | null>;
  markGpuLayerDirty?: (layerIds?: string | string[]) => void;
  compositeAndRender: () => void;
}): () => void {
  const loadLayerImages = createLoadLayerImagesHandler({
    layerRendererRef: args.layerRendererRef,
    bridgeScaleStagingRef: args.bridgeScaleStagingRef,
    markGpuLayerDirty: args.markGpuLayerDirty,
    compositeAndRender: args.compositeAndRender,
    waitForAnimationFrame,
  });
  args.win.__loadLayerImages = loadLayerImages;
  window.dispatchEvent(new Event('sutu:layer-image-loader-ready'));

  return () => {
    if (args.win.__loadLayerImages === loadLayerImages) {
      delete args.win.__loadLayerImages;
    }
  };
}

export function useGlobalExports({
  layerRendererRef,
  compositeAndRender,
  fillActiveLayer,
  handleClearSelection,
  handleUndo,
  handleRedo,
  jumpToHistoryIndex,
  handleClearLayer,
  handleDuplicateLayer,
  handleDuplicateActiveLayer,
  handleCopyImage,
  handlePreviewLayerBlendMode,
  handleClearLayerBlendModePreview,
  handleSetLayerOpacity,
  handleSetLayerBlendMode,
  handleRemoveLayer,
  handleRemoveLayers,
  handleMergeSelectedLayers,
  handleMergeAllLayers,
  handleResizeCanvas,
  getGpuDiagnosticsSnapshot,
  resetGpuDiagnostics,
  getGpuStrokeHistoryStats,
  getGpuLayerStackCacheStats,
  getGpuBrushCommitMetricsSnapshot,
  resetGpuBrushCommitMetrics,
  getGpuBrushCommitReadbackMode,
  setGpuBrushCommitReadbackMode,
  getGpuBrushNoReadbackPilot,
  setGpuBrushNoReadbackPilot,
  getStrokeFinalizeDebugSnapshot,
  markGpuLayerDirty,
  getLayerRevision,
  exportGpuLayerImageData,
  exportGpuFlattenedImageData,
  syncGpuLayerToCpu,
  syncAllGpuLayersToCpu,
  finalizeFloatingSelectionSession,
  startStrokeCapture,
  stopStrokeCapture,
  getLastStrokeCapture,
  replayStrokeCapture,
  downloadStrokeCapture,
}: UseGlobalExportsParams): void {
  const bridgeScaleStagingRef = useRef<{
    canvas: HTMLCanvasElement;
    ctx: CanvasRenderingContext2D;
  } | null>(null);
  const markGpuLayerDirtyRef = useRef(markGpuLayerDirty);
  markGpuLayerDirtyRef.current = markGpuLayerDirty;
  const compositeAndRenderRef = useRef(compositeAndRender);
  compositeAndRenderRef.current = compositeAndRender;

  useEffect(() => {
    const win = window as Window & {
      __loadLayerImages?: LoadLayerImagesFn;
    };
    return registerLayerImageLoader({
      win,
      layerRendererRef,
      bridgeScaleStagingRef,
      markGpuLayerDirty: (layerIds) => markGpuLayerDirtyRef.current?.(layerIds),
      compositeAndRender: () => compositeAndRenderRef.current(),
    });
  }, [layerRendererRef]);

  useEffect(() => {
    const win = window as Window & {
      __canvasFillLayer?: (color: string) => void;
      __canvasClearSelection?: () => void;
      __getLayerImageData?: (layerId: string) => Promise<string | undefined>;
      __getLayerImageBytes?: (layerId: string) => Promise<number[] | undefined>;
      __getLayerImagePng?: (
        layerId: string,
        purpose?: 'recovery'
      ) => Promise<CanvasLayerPng | undefined>;
      __getLayerImageDataRaw?: (layerId: string) => Promise<ImageData | null>;
      __getLayerTileRgbaPayloads?: (
        layerId: string,
        tiles: ArtboardManagedDirtyTileCoord[]
      ) => Promise<ArtboardManagedDirtyTileRasterPayload[]>;
      __getLayerBitmapRevision?: (layerId: string) => number | undefined;
      __getFlattenedImageDisplayCanvas?: () => Promise<HTMLCanvasElement | undefined>;
      __getFlattenedImageDisplayUrl?: () => Promise<string | undefined>;
      __getFlattenedImage?: () => Promise<string | undefined>;
      __getFlattenedImageBytes?: () => Promise<number[] | undefined>;
      __getFlattenedImageDataRaw?: () => Promise<ImageData | null>;
      __getThumbnail?: () => Promise<string | undefined>;
      __getThumbnailBytes?: () => Promise<number[] | undefined>;
      __canvasUndo?: () => void;
      __canvasRedo?: () => void;
      __canvasHistoryJumpTo?: (targetIndex: number) => Promise<boolean>;
      __canvasClearLayer?: () => void;
      __canvasDuplicateLayer?: (from: string, to: string) => void;
      __canvasDuplicateActiveLayer?: () => void;
      __canvasCopyImage?: () => void | Promise<void>;
      __canvasPreviewLayerBlendMode?: (ids: string[], blendMode: BlendMode) => number;
      __canvasClearLayerBlendModePreview?: () => number;
      __canvasSetLayerOpacity?: (ids: string[], opacity: number) => number;
      __canvasSetLayerBlendMode?: (ids: string[], blendMode: BlendMode) => number;
      __canvasRemoveLayer?: (id: string) => void;
      __canvasRemoveLayers?: (ids: string[]) => number;
      __canvasMergeSelectedLayers?: (ids?: string[]) => number;
      __canvasMergeAllLayers?: () => number;
      __canvasResize?: (options: ResizeCanvasOptions) => void;
      __gpuM0Baseline?: () => Promise<void>;
      __gpuFormatCompare?: (options?: {
        size?: number;
        ditherStrength?: number;
        includeLinearNoDither?: boolean;
      }) => Promise<string[]>;
      __gpuTileSizeCompare?: (options?: {
        canvasSize?: number;
        tileSizes?: number[];
        frames?: number;
        budgetRatio?: number;
        viewportTiles?: number;
      }) => Promise<unknown>;
      __gpuBrushDiagnostics?: () => unknown;
      __gpuBrushDiagnosticsReset?: () => boolean;
      __gpuStrokeHistoryStats?: () => unknown;
      __gpuLayerStackCacheStats?: () => unknown;
      __gpuBrushCommitMetrics?: () => GpuBrushCommitMetricsSnapshot | null;
      __gpuBrushCommitMetricsReset?: () => boolean;
      __gpuBrushCommitReadbackMode?: () => GpuBrushCommitReadbackMode;
      __gpuBrushCommitReadbackModeSet?: (mode: GpuBrushCommitReadbackMode) => boolean;
      __gpuBrushNoReadbackPilot?: () => boolean;
      __gpuBrushNoReadbackPilotSet?: (enabled: boolean) => boolean;
      __brushStrokeFinalizeDebug?: () => StrokeFinalizeDebugSnapshot | null;
      __brushTailTaperDebug?: () => StrokeFinalizeDebugSnapshot | null;
      __strokeCaptureStart?: () => boolean;
      __strokeCaptureStop?: () => StrokeCaptureData | null;
      __strokeCaptureLast?: () => StrokeCaptureData | null;
      __strokeCaptureReplay?: (
        capture?: StrokeCaptureData | string,
        options?: StrokeReplayOptions
      ) => Promise<{ events: number; durationMs: number } | null>;
      __strokeCaptureDownload?: (
        fileName?: string,
        capture?: StrokeCaptureData | string
      ) => boolean;
      __strokeCaptureSaveFixed?: (
        capture?: StrokeCaptureData | string
      ) => Promise<FixedStrokeCaptureSaveResult>;
      __strokeCaptureLoadFixed?: () => Promise<FixedStrokeCaptureLoadResult | null>;
      __splineLabSaveCase?: (capture?: StrokeCaptureData | string) => Promise<SplineLabSaveResult>;
      __splineLabLoadLatest?: () => Promise<SplineLabLoadResult | null>;
      __gpuM4ParityGate?: (options?: M4ParityGateOptions) => Promise<M4ParityGateResult>;
      __kritaPressureFullGate?: (options?: {
        capture?: StrokeCaptureData | string;
        baselineVersion?: string;
        thresholdVersion?: string;
      }) => Promise<KritaPressureGateResult>;
      __tabletInputTraceGet?: () => boolean;
      __tabletInputTraceSet?: (enabled: boolean) => Promise<{
        frontendEnabled: boolean;
        backendEnabled: boolean;
        traceFile: { baseDir: 'AppConfig'; relativePath: string };
      }>;
      __tabletInputTraceEnabled?: boolean;
    };

    const tauriRuntime = isTauriRuntime();
    let m4ParityGateModulePromise: Promise<M4ParityGateModule> | null = null;
    let kritaPressureGateModulePromise: Promise<KritaPressureGateModule> | null = null;

    const loadM4ParityGateModule = async (): Promise<M4ParityGateModule> => {
      if (!m4ParityGateModulePromise) {
        m4ParityGateModulePromise = import('@/test/m4FeatureParityGate');
      }
      return m4ParityGateModulePromise;
    };

    const loadKritaPressureGateModule = async (): Promise<KritaPressureGateModule> => {
      if (!kritaPressureGateModulePromise) {
        kritaPressureGateModulePromise = import('@/engine/kritaParityInput/testing/gateRunner');
      }
      return kritaPressureGateModulePromise;
    };

    win.__canvasFillLayer = fillActiveLayer;
    win.__canvasClearSelection = handleClearSelection;
    win.__canvasUndo = handleUndo;
    win.__canvasRedo = handleRedo;
    win.__canvasHistoryJumpTo = async (targetIndex: number) => {
      if (!Number.isInteger(targetIndex)) return false;
      return (await jumpToHistoryIndex?.(targetIndex)) ?? false;
    };
    win.__canvasClearLayer = handleClearLayer;
    win.__canvasDuplicateLayer = handleDuplicateLayer;
    if (handleDuplicateActiveLayer) {
      win.__canvasDuplicateActiveLayer = handleDuplicateActiveLayer;
    }
    if (handleCopyImage) {
      win.__canvasCopyImage = handleCopyImage;
    }
    if (handlePreviewLayerBlendMode) {
      win.__canvasPreviewLayerBlendMode = handlePreviewLayerBlendMode;
    }
    if (handleClearLayerBlendModePreview) {
      win.__canvasClearLayerBlendModePreview = handleClearLayerBlendModePreview;
    }
    if (handleSetLayerOpacity) {
      win.__canvasSetLayerOpacity = handleSetLayerOpacity;
    }
    if (handleSetLayerBlendMode) {
      win.__canvasSetLayerBlendMode = handleSetLayerBlendMode;
    }
    win.__canvasRemoveLayer = handleRemoveLayer;
    if (handleRemoveLayers) {
      win.__canvasRemoveLayers = handleRemoveLayers;
    }
    if (handleMergeSelectedLayers) {
      win.__canvasMergeSelectedLayers = handleMergeSelectedLayers;
    }
    if (handleMergeAllLayers) {
      win.__canvasMergeAllLayers = handleMergeAllLayers;
    }
    win.__canvasResize = handleResizeCanvas;
    win.__tabletInputTraceGet = () => isTabletInputTraceEnabled();
    win.__tabletInputTraceSet = async (enabled) => {
      const requestedEnabled = !!enabled;
      setTabletInputTraceEnabled(requestedEnabled);
      let backendEnabled = false;
      try {
        backendEnabled = await invoke<boolean>('set_wintab_trace_enabled', {
          enabled: requestedEnabled,
        });
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error('[TabletTrace] failed to toggle backend trace:', error);
      }
      const frontendEnabled = isTabletInputTraceEnabled();
      const traceFile = getTabletInputTraceFileHint();
      const result = { frontendEnabled, backendEnabled, traceFile };
      logTabletTrace('frontend.trace_toggle', {
        requested_enabled: requestedEnabled,
        frontend_enabled: frontendEnabled,
        backend_enabled: backendEnabled,
        trace_file_base_dir: traceFile.baseDir,
        trace_file_relative_path: traceFile.relativePath,
      });
      // eslint-disable-next-line no-console
      console.info('[TabletTrace] toggle result', result);
      return result;
    };
    win.__gpuM0Baseline = async () => {
      const device = GPUContext.getInstance().device;
      if (!device) {
        console.warn('[M0Baseline] GPU device not available');
        return;
      }
      const { runM0Baseline } = await import('@/gpu/benchmarks/m0Baseline');
      const result = await runM0Baseline(device);
      const residency = persistResidencyBudgetFromProbe(result.allocationProbe, 0.6);
      // eslint-disable-next-line no-console
      console.log('[M0Baseline] result', { ...result, residencyBudget: residency });
    };

    win.__gpuFormatCompare = async (options): Promise<string[]> => {
      const device = GPUContext.getInstance().device;
      if (!device) {
        console.warn('[FormatCompare] GPU device not available');
        return [];
      }

      const { runFormatCompare } = await import('@/gpu/benchmarks/formatCompare');
      const result = await runFormatCompare(device, {
        includeLinearNoDither: options?.includeLinearNoDither ?? true,
        size: options?.size,
        ditherStrength: options?.ditherStrength,
      });

      try {
        const folder = appHyphenStorageKey('gpu-compare');
        await mkdir(folder, { baseDir: BaseDirectory.Temp, recursive: true });
        const tempRoot = await tempDir();
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');

        const paths: string[] = [];
        for (const image of result.images) {
          const fileName = `${folder}/gpu-format-${stamp}-${image.name}.png`;
          await writeFile(fileName, image.pngBytes, { baseDir: BaseDirectory.Temp });
          const absPath = await join(tempRoot, fileName);
          paths.push(absPath);
        }

        // eslint-disable-next-line no-console
        console.log('[FormatCompare] saved', paths);
        return paths;
      } catch (error) {
        console.warn('[FormatCompare] write temp files failed', error);
        return [];
      }
    };

    win.__gpuTileSizeCompare = async (options): Promise<unknown> => {
      const device = GPUContext.getInstance().device;
      if (!device) {
        console.warn('[TileSizeCompare] GPU device not available');
        return null;
      }

      const { runTileSizeCompare } = await import('@/gpu/benchmarks/tileSizeCompare');
      const result = await runTileSizeCompare(device, {
        canvasSize: options?.canvasSize,
        tileSizes: options?.tileSizes,
        frames: options?.frames,
        budgetRatio: options?.budgetRatio,
        viewportTiles: options?.viewportTiles,
      });

      // eslint-disable-next-line no-console
      console.log('[TileSizeCompare] result', result);
      return result;
    };

    win.__gpuBrushDiagnostics = () => {
      return getGpuDiagnosticsSnapshot?.() ?? null;
    };
    win.__gpuBrushDiagnosticsReset = () => {
      return resetGpuDiagnostics?.() ?? false;
    };
    win.__gpuStrokeHistoryStats = () => {
      return getGpuStrokeHistoryStats?.() ?? null;
    };
    win.__gpuLayerStackCacheStats = () => {
      return getGpuLayerStackCacheStats?.() ?? null;
    };
    win.__gpuBrushCommitMetrics = () => {
      return getGpuBrushCommitMetricsSnapshot?.() ?? null;
    };
    win.__gpuBrushCommitMetricsReset = () => {
      return resetGpuBrushCommitMetrics?.() ?? false;
    };
    win.__gpuBrushCommitReadbackMode = () => {
      return getGpuBrushCommitReadbackMode?.() ?? 'enabled';
    };
    win.__gpuBrushCommitReadbackModeSet = (mode) => {
      if (mode !== 'enabled' && mode !== 'disabled') return false;
      return setGpuBrushCommitReadbackMode?.(mode) ?? false;
    };
    win.__gpuBrushNoReadbackPilot = () => {
      return getGpuBrushNoReadbackPilot?.() ?? false;
    };
    win.__gpuBrushNoReadbackPilotSet = (enabled) => {
      if (typeof enabled !== 'boolean') return false;
      return setGpuBrushNoReadbackPilot?.(enabled) ?? false;
    };
    win.__brushStrokeFinalizeDebug = () => {
      return getStrokeFinalizeDebugSnapshot?.() ?? null;
    };
    // Deprecated alias kept for one release cycle.
    win.__brushTailTaperDebug = () => {
      return getStrokeFinalizeDebugSnapshot?.() ?? null;
    };

    win.__strokeCaptureStart = () => {
      const started = startStrokeCapture?.() ?? false;
      if (started) {
        // eslint-disable-next-line no-console
        console.log('[StrokeCapture] recording started');
      }
      return started;
    };
    win.__strokeCaptureStop = () => {
      const capture = stopStrokeCapture?.() ?? null;
      if (capture) {
        // eslint-disable-next-line no-console
        console.log('[StrokeCapture] recording stopped', {
          samples: capture.samples.length,
          createdAt: capture.createdAt,
        });
      }
      return capture;
    };
    win.__strokeCaptureLast = () => {
      return getLastStrokeCapture?.() ?? null;
    };
    win.__strokeCaptureReplay = async (capture, options) => {
      const resolvedCapture = parseStrokeCaptureInput(capture, getLastStrokeCapture?.() ?? null);
      if (!resolvedCapture) {
        console.warn('[StrokeCapture] replay skipped: invalid capture input');
        return null;
      }

      await applyStrokeCaptureReplayContext({
        capture: resolvedCapture,
        handleResizeCanvas,
      });
      // Let React commit zoom/offset/tool updates before converting replay points to client coords.
      await waitForAnimationFrame();
      await waitForAnimationFrame();
      const result = await replayStrokeCapture?.(resolvedCapture, options);
      // eslint-disable-next-line no-console
      console.log('[StrokeCapture] replay result', result);
      return result ?? null;
    };
    win.__strokeCaptureDownload = (fileName, capture) => {
      return downloadStrokeCapture?.(fileName, capture) ?? false;
    };
    win.__strokeCaptureSaveFixed = async (capture): Promise<FixedStrokeCaptureSaveResult> => {
      return saveFixedStrokeCapture({
        capture,
        fallbackCapture: getLastStrokeCapture?.() ?? null,
        tauriRuntime,
      });
    };
    win.__strokeCaptureLoadFixed = async (): Promise<FixedStrokeCaptureLoadResult | null> => {
      return loadFixedStrokeCapture(tauriRuntime);
    };
    win.__splineLabSaveCase = async (capture): Promise<SplineLabSaveResult> => {
      return saveSplineLabCase({
        capture,
        fallbackCapture: getLastStrokeCapture?.() ?? null,
        tauriRuntime,
      });
    };
    win.__splineLabLoadLatest = async (): Promise<SplineLabLoadResult | null> => {
      return loadSplineLabLatest(tauriRuntime);
    };

    let m4ParityGate: ((options?: M4ParityGateOptions) => Promise<M4ParityGateResult>) | null =
      null;
    win.__gpuM4ParityGate = async (options?: M4ParityGateOptions): Promise<M4ParityGateResult> => {
      if (!m4ParityGate) {
        const { createM4ParityGate } = await loadM4ParityGateModule();
        m4ParityGate = createM4ParityGate({
          replay: async (
            capture,
            replayOptions
          ): Promise<{ events: number; durationMs: number } | null> => {
            const fn = win.__strokeCaptureReplay;
            if (typeof fn !== 'function') {
              throw new Error('Missing API: window.__strokeCaptureReplay');
            }
            return fn(capture, replayOptions);
          },
          clearLayer: () => {
            const fn = win.__canvasClearLayer;
            if (typeof fn !== 'function') {
              throw new Error('Missing API: window.__canvasClearLayer');
            }
            fn();
          },
          getFlattenedImage: async () => {
            const fn = win.__getFlattenedImage;
            if (typeof fn !== 'function') {
              throw new Error('Missing API: window.__getFlattenedImage');
            }
            return fn();
          },
          loadFixedCapture: async () => {
            const fn = win.__strokeCaptureLoadFixed;
            if (typeof fn !== 'function') {
              throw new Error('Missing API: window.__strokeCaptureLoadFixed');
            }
            return fn();
          },
          parseStrokeCaptureInput,
          getRenderMode: () => useSettingsStore.getState().brush.renderMode,
          setRenderMode: (mode) => useSettingsStore.getState().setRenderMode(mode),
          waitForAnimationFrame,
          resetGpuDiagnostics,
          getGpuDiagnosticsSnapshot,
        });
      }
      return m4ParityGate(options);
    };

    win.__kritaPressureFullGate = async (options): Promise<KritaPressureGateResult> => {
      const resolvedOptions = options ?? {};
      const fallbackCapture = getLastStrokeCapture?.() ?? null;
      const { resolveGateCaptureInput } = await loadM4ParityGateModule();
      const resolvedCapture = await resolveGateCaptureInput({
        capture: resolvedOptions.capture,
        fallbackCapture,
        parseStrokeCaptureInput,
        loadFixedCapture: async () => {
          const fixed = await win.__strokeCaptureLoadFixed?.();
          return fixed ?? null;
        },
        invalidCaptureError: 'Invalid capture input for krita pressure full gate',
        missingCaptureError: 'Missing capture input for krita pressure full gate',
      });

      const { runKritaPressureGate } = await loadKritaPressureGateModule();
      return runKritaPressureGate(resolvedCapture.capture, {
        baseline_version: resolvedOptions.baselineVersion ?? 'krita-5.2-default-wintab',
        threshold_version: resolvedOptions.thresholdVersion ?? 'krita-pressure-thresholds.v1',
      });
    };

    const finalizeFloatingSelectionForReadback = async (): Promise<void> => {
      await waitForCanvasEdits(layerRendererRef);
      if (!floatingEditSessionStore.hasActive()) return;
      logMoveSelectionPerfDiag('flatten-forced', { reason: 'export-readback' });
      finalizeFloatingSelectionSession?.('export-readback');
      await waitForAnimationFrame();
    };

    async function tryGpuLayerExportDataUrl(layerId: string): Promise<string | undefined> {
      if (!exportGpuLayerImageData) return undefined;
      try {
        const image = await exportGpuLayerImageData(layerId);
        return image ? imageDataToDataUrl(image) : undefined;
      } catch (error) {
        console.warn('[M5] GPU layer export failed, fallback to CPU path', error);
        return undefined;
      }
    }

    async function tryGpuFlattenedExportImageData(
      context: 'flattened' | 'thumbnail'
    ): Promise<ImageData | null> {
      if (!exportGpuFlattenedImageData) return null;
      try {
        return await exportGpuFlattenedImageData();
      } catch (error) {
        console.warn(`[M5] GPU ${context} export failed, fallback to CPU path`, error);
        return null;
      }
    }

    win.__getLayerImageData = async (layerId: string): Promise<string | undefined> => {
      await finalizeFloatingSelectionForReadback();
      const gpuDataUrl = await tryGpuLayerExportDataUrl(layerId);
      if (gpuDataUrl) return gpuDataUrl;

      await syncGpuLayerToCpu?.(layerId);
      if (!layerRendererRef.current) return undefined;
      const layer = layerRendererRef.current.getLayer(layerId);
      if (!layer) return undefined;

      return layer.canvas.toDataURL('image/png');
    };

    win.__getLayerImageDataRaw = async (layerId: string): Promise<ImageData | null> => {
      await finalizeFloatingSelectionForReadback();
      if (!exportGpuLayerImageData) return null;
      return await exportGpuLayerImageData(layerId);
    };
    const readLayerPng = async (
      layerId: string,
      purpose?: 'recovery'
    ): Promise<CanvasLayerPng | undefined> => {
      if (purpose !== 'recovery') await finalizeFloatingSelectionForReadback();
      else await waitForCanvasEdits(layerRendererRef);
      if (exportGpuLayerImageData) {
        try {
          const readbackStart = performance.now();
          const image = await exportGpuLayerImageData(layerId);
          const gpuReadbackMs = Math.max(0, performance.now() - readbackStart);
          const allocatedTileCount = consumeLastGpuLayerReadbackTileCount(layerId);
          if (image) {
            const encoded = await encodeImageDataToPngBytesWithTiming(image);
            return encoded
              ? {
                  bytes: encoded.bytes,
                  source: 'gpu',
                  timing: {
                    gpuReadbackMs,
                    imageBitmapMs: encoded.timing.imageBitmapMs,
                    pngEncodeMs: encoded.timing.pngEncodeMs,
                    allocatedTileCount,
                  },
                }
              : undefined;
          }
        } catch (error) {
          if (purpose === 'recovery') throw error;
          console.warn('[M5] GPU layer bytes export failed, fallback to CPU path', error);
        }
      }

      const cpuStart = performance.now();
      await syncGpuLayerToCpu?.(layerId);
      if (!layerRendererRef.current) return undefined;
      const layer = layerRendererRef.current.getLayer(layerId);
      if (!layer) return undefined;
      const bytes = await canvasToPngBytes(layer.canvas);
      return bytes
        ? {
            bytes,
            source: 'cpu',
            timing: {
              gpuReadbackMs: 0,
              imageBitmapMs: 0,
              pngEncodeMs: Math.max(0, performance.now() - cpuStart),
              allocatedTileCount: 0,
            },
          }
        : undefined;
    };
    win.__getLayerImagePng = readLayerPng;
    win.__getLayerImageBytes = async (layerId: string): Promise<number[] | undefined> => {
      const png = await readLayerPng(layerId);
      return png ? Array.from(png.bytes) : undefined;
    };
    win.__getLayerTileRgbaPayloads = async (
      layerId: string,
      tiles: ArtboardManagedDirtyTileCoord[]
    ): Promise<ArtboardManagedDirtyTileRasterPayload[]> => {
      await waitForCanvasEdits(layerRendererRef);
      if (tiles.length === 0) {
        return [];
      }
      await syncGpuLayerToCpu?.(layerId);
      const layer = layerRendererRef.current?.getLayer(layerId);
      if (!layer) {
        return [];
      }
      const payloads: ArtboardManagedDirtyTileRasterPayload[] = [];
      let sliceStart = performance.now();

      for (const tile of tiles) {
        payloads.push(
          readLayerTileRgbaPayload({
            ctx: layer.ctx,
            canvas: layer.canvas,
            tile,
          })
        );

        if (performance.now() - sliceStart > TILE_READ_SLICE_BUDGET_MS) {
          await waitForAnimationFrame();
          sliceStart = performance.now();
        }
      }

      return payloads;
    };

    win.__getLayerBitmapRevision = (layerId: string): number | undefined => {
      return getLayerRevision?.(layerId);
    };

    async function readFlattenedExportImageData(
      context: 'flattened' | 'thumbnail'
    ): Promise<ImageData | null> {
      await finalizeFloatingSelectionForReadback();
      return tryGpuFlattenedExportImageData(context);
    }

    async function readFlattenedCompositeCanvas(
      context: 'flattened' | 'thumbnail'
    ): Promise<HTMLCanvasElement | undefined> {
      const gpuImage = await readFlattenedExportImageData(context);
      if (gpuImage) {
        return imageDataToCanvas(gpuImage) ?? undefined;
      }

      await syncAllGpuLayersToCpu?.();
      if (!layerRendererRef.current) return undefined;
      const compositeCanvas = layerRendererRef.current.composite();
      return cloneCanvasElement(compositeCanvas) ?? compositeCanvas;
    }

    win.__getFlattenedImageDisplayCanvas = async (): Promise<HTMLCanvasElement | undefined> => {
      return readFlattenedCompositeCanvas('flattened');
    };

    win.__getFlattenedImageDisplayUrl = async (): Promise<string | undefined> => {
      const displayCanvas = await win.__getFlattenedImageDisplayCanvas?.();
      if (!displayCanvas) return undefined;
      return await canvasToDisplayUrl(displayCanvas);
    };

    win.__getFlattenedImage = async (): Promise<string | undefined> => {
      const compositeCanvas = await readFlattenedCompositeCanvas('flattened');
      return compositeCanvas?.toDataURL('image/png');
    };

    win.__getFlattenedImageBytes = async (): Promise<number[] | undefined> => {
      const compositeCanvas = await readFlattenedCompositeCanvas('flattened');
      if (!compositeCanvas) return undefined;
      const bytes = await canvasToPngBytes(compositeCanvas);
      return bytes ? Array.from(bytes) : undefined;
    };

    // Get thumbnail (256x256)
    win.__getFlattenedImageDataRaw = async (): Promise<ImageData | null> =>
      readFlattenedExportImageData('flattened');

    win.__getThumbnail = async (): Promise<string | undefined> => {
      const compositeCanvas = await readFlattenedCompositeCanvas('thumbnail');
      if (!compositeCanvas) return undefined;

      const thumbCanvas = renderThumbnailCanvas(compositeCanvas);
      if (!thumbCanvas) return undefined;

      return thumbCanvas.toDataURL('image/png');
    };

    win.__getThumbnailBytes = async (): Promise<number[] | undefined> => {
      const compositeCanvas = await readFlattenedCompositeCanvas('thumbnail');
      if (!compositeCanvas) return undefined;

      const thumbCanvas = renderThumbnailCanvas(compositeCanvas);
      if (!thumbCanvas) return undefined;
      const bytes = await canvasToPngBytes(thumbCanvas);
      return bytes ? Array.from(bytes) : undefined;
    };

    return () => {
      delete win.__canvasFillLayer;
      delete win.__canvasClearSelection;
      delete win.__getLayerImageData;
      delete win.__getLayerImageBytes;
      delete win.__getLayerImagePng;
      delete win.__getLayerImageDataRaw;
      delete win.__getLayerTileRgbaPayloads;
      delete win.__getLayerBitmapRevision;
      delete win.__getFlattenedImageDisplayCanvas;
      delete win.__getFlattenedImageDisplayUrl;
      delete win.__getFlattenedImage;
      delete win.__getFlattenedImageBytes;
      delete win.__getFlattenedImageDataRaw;
      delete win.__getThumbnail;
      delete win.__getThumbnailBytes;
      delete win.__canvasUndo;
      delete win.__canvasRedo;
      delete win.__canvasHistoryJumpTo;
      delete win.__canvasClearLayer;
      delete win.__canvasDuplicateLayer;
      delete win.__canvasDuplicateActiveLayer;
      delete win.__canvasCopyImage;
      delete win.__canvasPreviewLayerBlendMode;
      delete win.__canvasClearLayerBlendModePreview;
      delete win.__canvasSetLayerOpacity;
      delete win.__canvasSetLayerBlendMode;
      delete win.__canvasRemoveLayer;
      delete win.__canvasRemoveLayers;
      delete win.__canvasMergeSelectedLayers;
      delete win.__canvasMergeAllLayers;
      delete win.__canvasResize;
      delete win.__gpuM0Baseline;
      delete win.__gpuFormatCompare;
      delete win.__gpuTileSizeCompare;
      delete win.__gpuBrushDiagnostics;
      delete win.__gpuBrushDiagnosticsReset;
      delete win.__gpuStrokeHistoryStats;
      delete win.__gpuLayerStackCacheStats;
      delete win.__gpuBrushCommitMetrics;
      delete win.__gpuBrushCommitMetricsReset;
      delete win.__gpuBrushCommitReadbackMode;
      delete win.__gpuBrushCommitReadbackModeSet;
      delete win.__gpuBrushNoReadbackPilot;
      delete win.__gpuBrushNoReadbackPilotSet;
      delete win.__brushStrokeFinalizeDebug;
      delete win.__brushTailTaperDebug;
      delete win.__strokeCaptureStart;
      delete win.__strokeCaptureStop;
      delete win.__strokeCaptureLast;
      delete win.__strokeCaptureReplay;
      delete win.__strokeCaptureDownload;
      delete win.__strokeCaptureSaveFixed;
      delete win.__strokeCaptureLoadFixed;
      delete win.__splineLabSaveCase;
      delete win.__splineLabLoadLatest;
      delete win.__gpuM4ParityGate;
      delete win.__kritaPressureFullGate;
      delete win.__tabletInputTraceGet;
      delete win.__tabletInputTraceSet;
    };
  }, [
    layerRendererRef,
    compositeAndRender,
    fillActiveLayer,
    handleClearSelection,
    handleUndo,
    handleRedo,
    jumpToHistoryIndex,
    handleClearLayer,
    handleDuplicateLayer,
    handleDuplicateActiveLayer,
    handleCopyImage,
    handlePreviewLayerBlendMode,
    handleClearLayerBlendModePreview,
    handleSetLayerOpacity,
    handleSetLayerBlendMode,
    handleRemoveLayer,
    handleRemoveLayers,
    handleMergeSelectedLayers,
    handleMergeAllLayers,
    handleResizeCanvas,
    getGpuDiagnosticsSnapshot,
    resetGpuDiagnostics,
    getGpuStrokeHistoryStats,
    getGpuLayerStackCacheStats,
    getGpuBrushCommitMetricsSnapshot,
    resetGpuBrushCommitMetrics,
    getGpuBrushCommitReadbackMode,
    setGpuBrushCommitReadbackMode,
    getGpuBrushNoReadbackPilot,
    setGpuBrushNoReadbackPilot,
    getStrokeFinalizeDebugSnapshot,
    markGpuLayerDirty,
    getLayerRevision,
    exportGpuLayerImageData,
    exportGpuFlattenedImageData,
    syncGpuLayerToCpu,
    syncAllGpuLayersToCpu,
    finalizeFloatingSelectionSession,
    startStrokeCapture,
    stopStrokeCapture,
    getLastStrokeCapture,
    replayStrokeCapture,
    downloadStrokeCapture,
  ]);
}
