import { useEffect } from 'react';
import type { MutableRefObject } from 'react';
import type { GpuTransformDiagEvent, GpuTransformDiagSnapshot } from '../transformGpuDiag';
import {
  getMoveSelectionPerfDiagEvents,
  getMoveSelectionPerfDiagSnapshot,
  isMoveSelectionPerfDiagEnabled,
  resetMoveSelectionPerfDiagEvents,
  setMoveSelectionPerfDiagEnabled,
} from '../moveSelectionPerfDiag';

interface GpuTransformMetricsSnapshot {
  previewFrames: number;
  previewTotalMs: number;
  commitCount: number;
  commitTotalMs: number;
  fallbackCount: number;
  lastFallbackReason: string | null;
}

function buildGpuTransformMetricsSnapshot(metrics: GpuTransformMetricsSnapshot): {
  previewFrames: number;
  avgPreviewMs: number;
  commitCount: number;
  avgCommitMs: number;
  fallbackCount: number;
  lastFallbackReason: string | null;
} {
  return {
    previewFrames: metrics.previewFrames,
    avgPreviewMs: metrics.previewFrames > 0 ? metrics.previewTotalMs / metrics.previewFrames : 0,
    commitCount: metrics.commitCount,
    avgCommitMs: metrics.commitCount > 0 ? metrics.commitTotalMs / metrics.commitCount : 0,
    fallbackCount: metrics.fallbackCount,
    lastFallbackReason: metrics.lastFallbackReason,
  };
}

interface UseCanvasDebugBridgeParams {
  onBeforeSelectionMutation: (reason?: string) => void;
  gpuSelectionPipelineV2Enabled: boolean;
  setGpuSelectionPipelineV2Enabled: (enabled: boolean) => void;
  gpuTransformPipelineV1Enabled: boolean;
  setGpuTransformPipelineV1Enabled: (enabled: boolean) => void;
  gpuTransformWarpV1Enabled: boolean;
  setGpuTransformWarpV1Enabled: (enabled: boolean) => void;
  gpuTransformMetricsRef: MutableRefObject<GpuTransformMetricsSnapshot>;
  isGpuTransformDiagEnabled: () => boolean;
  setGpuTransformDiagEnabled: (enabled: boolean) => boolean;
  getGpuTransformDiagEvents: () => GpuTransformDiagEvent[];
  getGpuTransformDiagSnapshot: () => GpuTransformDiagSnapshot;
  resetGpuTransformDiagEvents: () => boolean;
  openFreeTransform: () => boolean | Promise<boolean>;
  isFreeTransformActive: boolean;
  commitFreeTransformSession: (options: { restorePreviousTool: boolean }) => Promise<boolean>;
}

export function useCanvasDebugBridge({
  onBeforeSelectionMutation,
  gpuSelectionPipelineV2Enabled,
  setGpuSelectionPipelineV2Enabled,
  gpuTransformPipelineV1Enabled,
  setGpuTransformPipelineV1Enabled,
  gpuTransformWarpV1Enabled,
  setGpuTransformWarpV1Enabled,
  gpuTransformMetricsRef,
  isGpuTransformDiagEnabled,
  setGpuTransformDiagEnabled,
  getGpuTransformDiagEvents,
  getGpuTransformDiagSnapshot,
  resetGpuTransformDiagEvents,
  openFreeTransform,
  isFreeTransformActive,
  commitFreeTransformSession,
}: UseCanvasDebugBridgeParams): void {
  useEffect(() => {
    window.__canvasBeforeSelectionMutation = onBeforeSelectionMutation;
    window.__canvasBeforeLayerMutation = onBeforeSelectionMutation;
    return () => {
      delete window.__canvasBeforeSelectionMutation;
      delete window.__canvasBeforeLayerMutation;
    };
  }, [onBeforeSelectionMutation]);

  useEffect(() => {
    window.__gpuSelectionPipelineV2 = () => gpuSelectionPipelineV2Enabled;
    window.__gpuSelectionPipelineV2Set = (enabled: boolean) => {
      if (typeof enabled !== 'boolean') return false;
      setGpuSelectionPipelineV2Enabled(enabled);
      return true;
    };
    return () => {
      delete window.__gpuSelectionPipelineV2;
      delete window.__gpuSelectionPipelineV2Set;
    };
  }, [gpuSelectionPipelineV2Enabled, setGpuSelectionPipelineV2Enabled]);

  useEffect(() => {
    window.__gpuTransformPipelineV1 = () => gpuTransformPipelineV1Enabled;
    window.__gpuTransformPipelineV1Set = (enabled: boolean) => {
      if (typeof enabled !== 'boolean') return false;
      setGpuTransformPipelineV1Enabled(enabled);
      return true;
    };
    window.__gpuTransformWarpV1 = () => gpuTransformWarpV1Enabled;
    window.__gpuTransformWarpV1Set = (enabled: boolean) => {
      if (typeof enabled !== 'boolean') return false;
      setGpuTransformWarpV1Enabled(enabled);
      return true;
    };
    window.__gpuTransformPipelineV1Metrics = () => {
      return buildGpuTransformMetricsSnapshot(gpuTransformMetricsRef.current);
    };
    return () => {
      delete window.__gpuTransformPipelineV1;
      delete window.__gpuTransformPipelineV1Set;
      delete window.__gpuTransformWarpV1;
      delete window.__gpuTransformWarpV1Set;
      delete window.__gpuTransformPipelineV1Metrics;
    };
  }, [
    gpuTransformPipelineV1Enabled,
    gpuTransformWarpV1Enabled,
    gpuTransformMetricsRef,
    setGpuTransformPipelineV1Enabled,
    setGpuTransformWarpV1Enabled,
  ]);

  useEffect(() => {
    window.__gpuTransformDiag = () => isGpuTransformDiagEnabled();
    window.__gpuTransformDiagSet = (enabled: boolean) => {
      if (typeof enabled !== 'boolean') return false;
      return setGpuTransformDiagEnabled(enabled);
    };
    window.__gpuTransformDiagEvents = () => getGpuTransformDiagEvents();
    window.__gpuTransformDiagSnapshot = () => getGpuTransformDiagSnapshot();
    window.__gpuTransformDiagReset = () => resetGpuTransformDiagEvents();
    return () => {
      delete window.__gpuTransformDiag;
      delete window.__gpuTransformDiagSet;
      delete window.__gpuTransformDiagEvents;
      delete window.__gpuTransformDiagSnapshot;
      delete window.__gpuTransformDiagReset;
    };
  }, [
    getGpuTransformDiagEvents,
    getGpuTransformDiagSnapshot,
    isGpuTransformDiagEnabled,
    resetGpuTransformDiagEvents,
    setGpuTransformDiagEnabled,
  ]);

  useEffect(() => {
    window.__moveSelectionPerfDiag = () => isMoveSelectionPerfDiagEnabled();
    window.__moveSelectionPerfDiagSet = (enabled: boolean) => {
      if (typeof enabled !== 'boolean') return false;
      return setMoveSelectionPerfDiagEnabled(enabled);
    };
    window.__moveSelectionPerfDiagEvents = () => getMoveSelectionPerfDiagEvents();
    window.__moveSelectionPerfDiagSnapshot = () => getMoveSelectionPerfDiagSnapshot();
    window.__moveSelectionPerfDiagReset = () => resetMoveSelectionPerfDiagEvents();
    window.__moveSelectionPerfDiagExportIssue237 = async () => {
      const main = document.querySelector(
        '[data-testid="main-canvas"]'
      ) as HTMLCanvasElement | null;
      const gpu = document.querySelector('[data-testid="gpu-canvas"]') as HTMLCanvasElement | null;
      const source =
        gpu && window.getComputedStyle(gpu).display !== 'none' && gpu.width > 0 && gpu.height > 0
          ? gpu
          : main;
      const previewImage =
        source?.getContext('2d')?.getImageData(0, 0, source.width, source.height) ?? null;
      const pngBytes = source
        ? await new Promise<number[] | undefined>((resolve) => {
            source.toBlob(async (blob) => {
              if (!blob) {
                resolve(undefined);
                return;
              }
              resolve(Array.from(new Uint8Array(await blob.arrayBuffer())));
            }, 'image/png');
          })
        : undefined;
      const committedImage =
        source?.getContext('2d')?.getImageData(0, 0, source.width, source.height) ?? null;
      let maxChannelDelta = 0;
      let changedPixels = 0;
      let compared = false;
      if (
        previewImage &&
        committedImage &&
        previewImage.data.length === committedImage.data.length
      ) {
        compared = true;
        for (let i = 0; i < previewImage.data.length; i += 4) {
          let pixelChanged = false;
          for (let c = 0; c < 4; c += 1) {
            const delta = Math.abs(
              (previewImage.data[i + c] ?? 0) - (committedImage.data[i + c] ?? 0)
            );
            maxChannelDelta = Math.max(maxChannelDelta, delta);
            pixelChanged ||= delta > 0;
          }
          if (pixelChanged) changedPixels += 1;
        }
      }
      return {
        summary: getMoveSelectionPerfDiagSnapshot(),
        previewPngBytes: pngBytes,
        committedPngBytes: pngBytes,
        diff: {
          compared,
          maxChannelDelta,
          changedPixels,
          reason: compared ? undefined : 'missing-image',
        },
      };
    };
    return () => {
      delete window.__moveSelectionPerfDiag;
      delete window.__moveSelectionPerfDiagSet;
      delete window.__moveSelectionPerfDiagEvents;
      delete window.__moveSelectionPerfDiagSnapshot;
      delete window.__moveSelectionPerfDiagReset;
      delete window.__moveSelectionPerfDiagExportIssue237;
    };
  }, []);

  useEffect(() => {
    window.__canvasOpenFreeTransform = () => openFreeTransform();
    return () => {
      delete window.__canvasOpenFreeTransform;
    };
  }, [openFreeTransform]);

  useEffect(() => {
    window.__canvasCommitTransformBeforeLayerSwitch = async (_nextLayerId: string) => {
      if (!isFreeTransformActive) return true;
      return commitFreeTransformSession({ restorePreviousTool: true });
    };
    return () => {
      delete window.__canvasCommitTransformBeforeLayerSwitch;
    };
  }, [commitFreeTransformSession, isFreeTransformActive]);
}
