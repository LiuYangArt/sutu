import { useCallback, useEffect, useRef } from 'react';
import { createHistoryEntryId } from '@/stores/history';
import { useSelectionStore } from '@/stores/selection';
import { useDocumentStore, type Layer } from '@/stores/document';
import type { LayerRenderer } from '@/utils/layerRenderer';
import type {
  CurvesCommitRequest,
  CurvesCommitResult,
  CurvesHistogramByChannel,
  CurvesPreviewPayload,
  CurvesPreviewResult,
  CurvesRuntimeError,
  CurvesSessionInfo,
} from '@/types/curves';
import { computeHistogramsByChannel } from '@/utils/curvesRenderer';
import { createCurvesRuntimeError } from './curvesSessionUtils';

export interface CurvesSessionState {
  sessionId: string;
  layerId: string;
  renderMode: 'gpu' | 'cpu';
  baseImageData: ImageData;
  selectionMask: ImageData | null;
  selectionBounds: { x: number; y: number; width: number; height: number } | null;
  histogram: number[];
  histogramByChannel: CurvesHistogramByChannel;
  previewCanvas: HTMLCanvasElement;
  previewRafId: number | null;
  pendingPayload: CurvesPreviewPayload | null;
  gpuError: CurvesRuntimeError | null;
  previewHalted: boolean;
  lastPreviewResult: CurvesPreviewResult;
}

interface UseCurvesSessionControllerParams {
  activeLayerId: string | null;
  layers: Layer[];
  width: number;
  height: number;
  layerRendererRef: React.RefObject<LayerRenderer | null>;
  gpuCurvesPathAvailable: boolean;
  enableGpuCurves: boolean;
  clearCurvesPreviewVisual: () => void;
  restoreGpuSelectionMaskFromStore: () => void;
  applySessionSelectionMask: (
    mask: ImageData | null,
    bounds?: { x: number; y: number; width: number; height: number } | null
  ) => void;
  renderCurvesPreviewCpu: (session: CurvesSessionState, payload: CurvesPreviewPayload) => void;
  renderCurvesPreviewGpu: (session: CurvesSessionState, payload: CurvesPreviewPayload) => void;
  commitCurvesGpu: (
    session: CurvesSessionState,
    payload: CurvesPreviewPayload
  ) => Promise<CurvesCommitResult>;
  commitCurvesCpu: (
    session: CurvesSessionState,
    payload: CurvesPreviewPayload
  ) => Promise<CurvesCommitResult>;
}

function createCurvesSessionInvalidPreviewResult(): CurvesPreviewResult {
  return {
    ok: false,
    renderMode: 'cpu',
    halted: false,
    error: createCurvesRuntimeError({
      code: 'SESSION_INVALID',
      stage: 'preview',
      message: 'Curves session is no longer active.',
    }),
  };
}

function createCurvesSessionInvalidCommitResult(): CurvesCommitResult {
  return {
    ok: false,
    canForceCpuCommit: false,
    error: createCurvesRuntimeError({
      code: 'SESSION_INVALID',
      stage: 'commit',
      message: 'Curves session is no longer active.',
    }),
  };
}

export function useCurvesSessionController({
  activeLayerId,
  layers,
  width,
  height,
  layerRendererRef,
  gpuCurvesPathAvailable,
  enableGpuCurves,
  clearCurvesPreviewVisual,
  restoreGpuSelectionMaskFromStore,
  applySessionSelectionMask,
  renderCurvesPreviewCpu,
  renderCurvesPreviewGpu,
  commitCurvesGpu,
  commitCurvesCpu,
}: UseCurvesSessionControllerParams) {
  const curvesSessionRef = useRef<CurvesSessionState | null>(null);

  const cancelCurvesPreviewSchedule = useCallback(() => {
    const session = curvesSessionRef.current;
    if (!session) return;
    if (session.previewRafId !== null) {
      window.cancelAnimationFrame(session.previewRafId);
      session.previewRafId = null;
    }
    session.pendingPayload = null;
  }, []);

  const disposeCurvesSession = useCallback(
    (options?: { clearVisual?: boolean }) => {
      const session = curvesSessionRef.current;
      if (!session) return;
      cancelCurvesPreviewSchedule();
      if (options?.clearVisual !== false) {
        clearCurvesPreviewVisual();
      }
      useDocumentStore.getState().setLayerSwitchLockedLayerId(null);
      curvesSessionRef.current = null;
      restoreGpuSelectionMaskFromStore();
    },
    [cancelCurvesPreviewSchedule, clearCurvesPreviewVisual, restoreGpuSelectionMaskFromStore]
  );

  const disposeCurvesSessionRef = useRef(disposeCurvesSession);
  useEffect(() => {
    disposeCurvesSessionRef.current = disposeCurvesSession;
  }, [disposeCurvesSession]);

  const runCurvesPreviewFrame = useCallback(() => {
    const session = curvesSessionRef.current;
    if (!session) return;

    session.previewRafId = null;
    const payload = session.pendingPayload;
    if (!payload) return;
    session.pendingPayload = null;

    if (session.previewHalted) {
      return;
    }

    if (session.renderMode === 'gpu') {
      try {
        renderCurvesPreviewGpu(session, payload);
        session.gpuError = null;
        session.lastPreviewResult = {
          ok: true,
          renderMode: 'gpu',
          halted: false,
        };
      } catch (error) {
        const runtimeError = createCurvesRuntimeError({
          code: 'GPU_PREVIEW_FAILED',
          stage: 'preview',
          message: 'GPU 曲线预览失败，预览已停止。',
          error,
        });
        session.gpuError = runtimeError;
        session.previewHalted = true;
        session.lastPreviewResult = {
          ok: false,
          renderMode: 'gpu',
          halted: true,
          error: runtimeError,
        };
        console.error('[CurvesGpuFailFast]', {
          sessionId: session.sessionId,
          layerId: session.layerId,
          stage: 'preview',
          code: runtimeError.code,
          error,
        });
      }
      return;
    }

    renderCurvesPreviewCpu(session, payload);
    session.lastPreviewResult = {
      ok: true,
      renderMode: 'cpu',
      halted: false,
    };
  }, [renderCurvesPreviewCpu, renderCurvesPreviewGpu]);

  const beginCurvesSession = useCallback((): CurvesSessionInfo | null => {
    disposeCurvesSession();

    const renderer = layerRendererRef.current;
    if (!renderer || !activeLayerId) return null;

    const layerState = layers.find((layer) => layer.id === activeLayerId);
    if (!layerState || layerState.locked || !layerState.visible) return null;

    const baseLayerImage = renderer.getLayerImageData(activeLayerId);
    if (!baseLayerImage) return null;

    const selectionState = useSelectionStore.getState();
    if (selectionState.selectionMaskPending) return null;

    let selectionMaskSnapshot: ImageData | null = null;
    if (selectionState.hasSelection) {
      if (!selectionState.selectionMask) return null;
      selectionMaskSnapshot = new ImageData(
        new Uint8ClampedArray(selectionState.selectionMask.data),
        selectionState.selectionMask.width,
        selectionState.selectionMask.height
      );
    }

    const baseImageData = new ImageData(
      new Uint8ClampedArray(baseLayerImage.data),
      baseLayerImage.width,
      baseLayerImage.height
    );
    const previewCanvas = document.createElement('canvas');
    previewCanvas.width = width;
    previewCanvas.height = height;
    const renderMode: 'gpu' | 'cpu' = enableGpuCurves && gpuCurvesPathAvailable ? 'gpu' : 'cpu';
    const sessionId = createHistoryEntryId('curves');
    const histogramByChannel = computeHistogramsByChannel(baseImageData, selectionMaskSnapshot);
    const histogram = histogramByChannel.rgb;

    curvesSessionRef.current = {
      sessionId,
      layerId: activeLayerId,
      renderMode,
      baseImageData,
      selectionMask: selectionMaskSnapshot,
      selectionBounds: selectionState.bounds ? { ...selectionState.bounds } : null,
      histogram,
      histogramByChannel,
      previewCanvas,
      previewRafId: null,
      pendingPayload: null,
      gpuError: null,
      previewHalted: false,
      lastPreviewResult: {
        ok: true,
        renderMode,
        halted: false,
      },
    };

    useDocumentStore.getState().setLayerSwitchLockedLayerId(activeLayerId);

    if (renderMode === 'gpu') {
      applySessionSelectionMask(selectionMaskSnapshot, selectionState.bounds);
    }

    return {
      sessionId,
      layerId: activeLayerId,
      hasSelection: !!selectionMaskSnapshot,
      histogram,
      histogramByChannel,
      renderMode,
    };
  }, [
    activeLayerId,
    applySessionSelectionMask,
    disposeCurvesSession,
    enableGpuCurves,
    gpuCurvesPathAvailable,
    height,
    layerRendererRef,
    layers,
    width,
  ]);

  const previewCurvesSession = useCallback(
    (sessionId: string, payload: CurvesPreviewPayload): CurvesPreviewResult => {
      const session = curvesSessionRef.current;
      if (!session || session.sessionId !== sessionId) {
        console.error('[CurvesGpuFailFast]', {
          stage: 'preview',
          code: 'SESSION_INVALID',
          requestedSessionId: sessionId,
          activeSessionId: session?.sessionId ?? null,
        });
        return createCurvesSessionInvalidPreviewResult();
      }

      if (session.previewHalted) {
        const haltedError =
          session.gpuError ??
          createCurvesRuntimeError({
            code: 'GPU_PREVIEW_HALTED',
            stage: 'preview',
            message: 'GPU 曲线预览已停止，请先处理错误。',
          });
        session.lastPreviewResult = {
          ok: false,
          renderMode: session.renderMode,
          halted: true,
          error: haltedError,
        };
        return session.lastPreviewResult;
      }

      session.pendingPayload = payload;
      if (session.previewRafId === null) {
        session.previewRafId = window.requestAnimationFrame(() => {
          runCurvesPreviewFrame();
        });
      }
      return session.lastPreviewResult;
    },
    [runCurvesPreviewFrame]
  );

  const commitCurvesSession = useCallback(
    async (
      sessionId: string,
      payload: CurvesPreviewPayload,
      request?: CurvesCommitRequest
    ): Promise<CurvesCommitResult> => {
      const session = curvesSessionRef.current;
      if (!session || session.sessionId !== sessionId) {
        console.error('[CurvesGpuFailFast]', {
          stage: 'commit',
          code: 'SESSION_INVALID',
          requestedSessionId: sessionId,
          activeSessionId: session?.sessionId ?? null,
        });
        return createCurvesSessionInvalidCommitResult();
      }

      cancelCurvesPreviewSchedule();
      clearCurvesPreviewVisual();
      const forceCpu = request?.forceCpu === true;

      if (session.renderMode === 'gpu' && !forceCpu) {
        let gpuResult: CurvesCommitResult;
        try {
          gpuResult = await commitCurvesGpu(session, payload);
        } catch (error) {
          console.error('[CurvesGpuFailFast]', {
            sessionId: session.sessionId,
            layerId: session.layerId,
            stage: 'commit',
            code: 'GPU_COMMIT_FAILED',
            error,
          });
          gpuResult = {
            ok: false,
            canForceCpuCommit: true,
            error: createCurvesRuntimeError({
              code: 'GPU_COMMIT_FAILED',
              stage: 'commit',
              message: 'GPU 曲线提交失败。',
              error,
            }),
          };
        }
        if (gpuResult.ok) {
          useDocumentStore.getState().setLayerSwitchLockedLayerId(null);
          curvesSessionRef.current = null;
          restoreGpuSelectionMaskFromStore();
          return gpuResult;
        }
        session.gpuError = gpuResult.error ?? null;
        session.previewHalted = true;
        return gpuResult;
      }

      const cpuResult = await commitCurvesCpu(session, payload);
      if (cpuResult.ok) {
        useDocumentStore.getState().setLayerSwitchLockedLayerId(null);
        curvesSessionRef.current = null;
        restoreGpuSelectionMaskFromStore();
      }
      return cpuResult;
    },
    [
      cancelCurvesPreviewSchedule,
      clearCurvesPreviewVisual,
      commitCurvesCpu,
      commitCurvesGpu,
      restoreGpuSelectionMaskFromStore,
    ]
  );

  const cancelCurvesSession = useCallback(
    (sessionId: string): void => {
      const session = curvesSessionRef.current;
      if (!session || session.sessionId !== sessionId) return;
      disposeCurvesSession();
    },
    [disposeCurvesSession]
  );

  useEffect(() => {
    window.__canvasCurvesBeginSession = beginCurvesSession;
    window.__canvasCurvesPreview = previewCurvesSession;
    window.__canvasCurvesCommit = commitCurvesSession;
    window.__canvasCurvesCancel = cancelCurvesSession;
    return () => {
      delete window.__canvasCurvesBeginSession;
      delete window.__canvasCurvesPreview;
      delete window.__canvasCurvesCommit;
      delete window.__canvasCurvesCancel;
    };
  }, [beginCurvesSession, cancelCurvesSession, commitCurvesSession, previewCurvesSession]);

  useEffect(() => {
    return () => {
      disposeCurvesSessionRef.current();
    };
  }, []);

  const hasActiveCurvesSession = useCallback(() => curvesSessionRef.current !== null, []);

  return {
    beginCurvesSession,
    previewCurvesSession,
    commitCurvesSession,
    cancelCurvesSession,
    hasActiveCurvesSession,
  };
}
