import { useSelectionStore } from '@/stores/selection';
import type { Rect } from '@/utils/strokeBuffer';
import type { SparseScratchCompositeSource } from '@/gpu/types';
import { isLargePreviewReadback, runPreviewReadbackUpdate } from './previewReadback';

interface PreviewUpdateHost {
  previewReadbackEnabled: boolean;
  previewNeedsUpdate: boolean;
  previewUpdatePending: boolean;
  currentPreviewPromise: Promise<void> | null;
  previewReadbackBuffer: GPUBuffer | null;
  pendingPreviewRect: Rect | null;
  previewPendingSinceMs: number | null;
  previewUpdateSkipCount: number;
  diagPreviewSkipCount: number;
  previewMaxCopyBytes: number;
  diagPreviewMaxCopyBytes: number;
  previewUpdateCount: number;
  diagPreviewUpdateCount: number;
  lastPreviewUpdateRect: Rect | null;
  lastPreviewUpdateSource: 'combined-dirty' | 'batch-union' | null;
  lastPreviewUpdateMs: number | null;
  width: number;
  height: number;
  currentRenderScale: number;
  device: GPUDevice;
  previewCtx: CanvasRenderingContext2D;
  primaryScratch?: {
    textureWidth: number;
    textureHeight: number;
  };
  pingPongBuffer?: {
    textureWidth: number;
    textureHeight: number;
  };
  lastPreviewPendingWarnMs: number;
  ensurePreviewCanvasSize?: () => void;
  flushPendingReadbackBufferRecreate: () => void;
  getPreviewUpdateRect: () => { rect: Rect; source: 'combined-dirty' | 'batch-union' };
  ensurePreviewReadbackBufferCapacity: (minBytes: number) => void;
  getScratchSource?: () => SparseScratchCompositeSource | null;
  getPresentableTexture: () => GPUTexture;
  submitEncoder: (encoder: GPUCommandEncoder, label: string) => void;
  nowMs: () => number;
  getDiagnosticCopyBytesThreshold: () => number;
  getDiagnosticPendingThresholdMs: () => number;
  rectArea: (rect: Rect | null) => number;
  serializeError: (error: unknown) => { name: string; message: string; constructorName: string };
  pushDiagnosticEvent: (kind: string, payload: Record<string, unknown>, forceLog?: boolean) => void;
}

export async function updateStrokeAccumulatorPreview(hostInput: unknown): Promise<void> {
  const host = hostInput as PreviewUpdateHost;

  if (!host.previewReadbackEnabled) {
    host.previewNeedsUpdate = false;
    host.previewUpdatePending = false;
    return;
  }
  if (host.currentPreviewPromise) {
    return host.currentPreviewPromise;
  }

  host.ensurePreviewCanvasSize?.();
  host.flushPendingReadbackBufferRecreate();

  if (!host.previewReadbackBuffer) {
    return;
  }
  if (!host.previewNeedsUpdate && !host.pendingPreviewRect) {
    return;
  }

  if (host.previewReadbackBuffer.mapState === 'mapped') {
    try {
      host.previewReadbackBuffer.unmap();
    } catch {
      // Ignore unmap errors.
    }
  }

  if (host.previewReadbackBuffer.mapState !== 'unmapped') {
    const pendingMs =
      host.previewPendingSinceMs === null ? 0 : host.nowMs() - host.previewPendingSinceMs;
    host.pushDiagnosticEvent('preview-buffer-busy', {
      mapState: host.previewReadbackBuffer.mapState,
      pendingMs,
      pendingRectArea: host.rectArea(host.pendingPreviewRect),
    });
    host.previewNeedsUpdate = true;
    host.previewUpdateSkipCount += 1;
    host.diagPreviewSkipCount += 1;
    return;
  }

  host.previewUpdatePending = true;
  host.previewNeedsUpdate = false;
  host.previewPendingSinceMs = host.nowMs();

  host.currentPreviewPromise = (async () => {
    const updateStart = host.nowMs();
    let previewDiagContext: Record<string, unknown> = {};
    try {
      const preferred = host.getPreviewUpdateRect();
      const scale = host.currentRenderScale;
      const maxBufferSize = host.device.limits.maxBufferSize;
      const selectionState = useSelectionStore.getState();
      const sparseSource = host.getScratchSource?.() ?? null;
      const textureWidth =
        sparseSource?.textureWidth ??
        host.primaryScratch?.textureWidth ??
        host.pingPongBuffer?.textureWidth ??
        Math.max(1, Math.floor(host.width * scale));
      const textureHeight =
        sparseSource?.textureHeight ??
        host.primaryScratch?.textureHeight ??
        host.pingPongBuffer?.textureHeight ??
        Math.max(1, Math.floor(host.height * scale));
      const result = await runPreviewReadbackUpdate({
        preferredRect: preferred.rect,
        source: preferred.source,
        width: host.width,
        height: host.height,
        scale,
        textureWidth,
        textureHeight,
        maxBufferSize,
        ensureReadbackBufferCapacity: (minBytes) =>
          host.ensurePreviewReadbackBufferCapacity(minBytes),
        getReadbackBuffer: () => host.previewReadbackBuffer,
        device: host.device,
        sparseSource,
        presentableTexture: sparseSource ? null : host.getPresentableTexture(),
        previewCtx: host.previewCtx,
        selectionMask: selectionState.hasSelection ? selectionState.selectionMask : null,
        submitEncoder: (encoder, label) => host.submitEncoder(encoder, label),
        nowMs: () => host.nowMs(),
      });
      if (!result) {
        return;
      }
      const { plan, mapMs, diagContext } = result;

      host.previewMaxCopyBytes = Math.max(host.previewMaxCopyBytes, plan.copyBytes);
      host.diagPreviewMaxCopyBytes = Math.max(host.diagPreviewMaxCopyBytes, plan.copyBytes);
      previewDiagContext = diagContext;
      if (
        isLargePreviewReadback({
          plan,
          copyBytesThreshold: host.getDiagnosticCopyBytesThreshold(),
        })
      ) {
        host.pushDiagnosticEvent('preview-copy-large', previewDiagContext);
      }

      host.lastPreviewUpdateRect = plan.rect;
      host.lastPreviewUpdateSource = preferred.source;
      host.previewUpdateCount += 1;
      host.diagPreviewUpdateCount += 1;
      host.lastPreviewUpdateMs = host.nowMs() - updateStart;
      if (
        host.lastPreviewUpdateMs >= host.getDiagnosticPendingThresholdMs() ||
        plan.copyBytes >= host.getDiagnosticCopyBytesThreshold()
      ) {
        host.pushDiagnosticEvent('preview-update-timing', {
          ...previewDiagContext,
          mapMs,
          totalMs: host.lastPreviewUpdateMs,
          pendingRectArea: host.rectArea(host.pendingPreviewRect),
        });
      }
    } catch (error) {
      host.previewNeedsUpdate = true;
      host.pushDiagnosticEvent(
        'preview-update-failed',
        {
          ...previewDiagContext,
          mapState: host.previewReadbackBuffer?.mapState ?? 'unknown',
          pendingMs:
            host.previewPendingSinceMs === null ? 0 : host.nowMs() - host.previewPendingSinceMs,
          error: host.serializeError(error),
        },
        true
      );
      console.error('[GPUStrokeAccumulator] Preview update failed:', error);
    } finally {
      host.currentPreviewPromise = null;
      host.previewUpdatePending = false;
      host.previewPendingSinceMs = null;
      host.lastPreviewPendingWarnMs = 0;
      host.flushPendingReadbackBufferRecreate();
      if (host.previewNeedsUpdate) {
        void updateStrokeAccumulatorPreview(hostInput);
      }
    }
  })();

  await host.currentPreviewPromise;
}
