import { pendingReadback } from '@/document/surfaceActions';
import { onDocumentRetired } from '@/stores/desktopWorkspaceState';
import { documentTarget, requireDocumentRecovery, sameDocument } from '@/document/transactions';
import { syncTransformBase } from './transformBaseSync';
import { advancePendingVersion } from './gpuBackgroundSyncScheduler';
import { markLayerContentChanged } from '@/stores/canvasContentActivity';
import { useCallback, useEffect, useRef, type MutableRefObject, type RefObject } from 'react';
import { createHistoryEntryId, useHistoryStore } from '@/stores/history';
import { floatingEditSessionStore } from '../floatingEdit/public';
import { useDocumentStore, type Layer } from '@/stores/document';
import type { LayerRenderer, LayerMovePreview } from '@/utils/layerRenderer';
import type {
  GpuBrushCommitReadbackMode,
  GpuCanvasRenderer,
  GpuRenderableLayer,
  GpuStrokeCommitCoordinator,
  GpuStrokeHistoryStore,
} from '@/gpu';
import type { FreeTransformGpuPreviewPayload } from '../useFreeTransformTool';
import { floatingEditPresentationOwner } from '../floatingEdit/presentationOwner';
import { runGpuMovePreviewFrame } from '../movePreviewGpuSync';
import { bumpLayerRevisions, reconcileLayerRevisionMap } from '../gpuLayerStackPolicy';
import { isGpuTransformDiagEnabled, logGpuTransformDiag } from '../transformGpuDiag';
import {
  logMoveSelectionPerfDiag,
  logMoveSelectionPerfPhaseEnd,
} from '../moveTool/moveSelectionPerfTracking';
import { buildIdleMoveTransformPreview } from './gpuIdleTransformPreview';
import { syncSelectionMaskSnapshotToGpu, syncTransformMask } from './useCanvasGpuSelectionSync';
import { getAllocatedOrFilledLayerCanvas, syncLayerCanvasToGpu } from './syncLayerToGpu';
import {
  toGpuGradientRenderParams,
  type ActiveGpuGradientPreview,
} from './useCanvasGradientRuntime';
import {
  type CompositeClipRect,
  type CompositeRenderOptions,
  GPU_TILE_SIZE,
  resolveTileCoordsForRectWithFallback,
  tileCoordKey,
} from './shared';
import { GpuBackgroundSyncController } from './gpuBackgroundSyncScheduler';

interface NormalizedCompositeRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface NormalizedMovePreviewRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function normalizeCompositeRegion(
  clipRect: CompositeClipRect | null | undefined,
  docWidth: number,
  docHeight: number
): NormalizedCompositeRegion | null {
  if (!clipRect) return null;
  const x = Math.max(0, Math.floor(clipRect.left));
  const y = Math.max(0, Math.floor(clipRect.top));
  const right = Math.min(docWidth, Math.ceil(clipRect.right));
  const bottom = Math.min(docHeight, Math.ceil(clipRect.bottom));
  const width = right - x;
  const height = bottom - y;
  if (width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

function normalizeMovePreviewRect(
  dirtyRect: CompositeClipRect | null | undefined,
  docWidth: number,
  docHeight: number
): NormalizedMovePreviewRect | null {
  if (!dirtyRect) return null;
  const left = Math.max(0, Math.floor(dirtyRect.left));
  const top = Math.max(0, Math.floor(dirtyRect.top));
  const right = Math.min(docWidth, Math.ceil(dirtyRect.right));
  const bottom = Math.min(docHeight, Math.ceil(dirtyRect.bottom));
  if (right <= left || bottom <= top) return null;
  return { left, top, right, bottom };
}

interface UseCanvasGpuSyncRuntimeParams {
  layers: Layer[];
  activeLayerId: string | null;
  gpuDisplayActive: boolean;
  tilingEnabled: boolean;
  tilingPreviewEnabled: boolean;
  gpuTilingPreviewRuntimeSupported: boolean;
  gpuHistoryEnabled: boolean;
  needsRenderRef: MutableRefObject<boolean>;
  layerRevisionMapRef: MutableRefObject<Map<string, number>>;
  pendingGpuCpuSyncTilesRef: MutableRefObject<Map<string, Set<string>>>;
  pendingGpuCpuSyncLayerRef: MutableRefObject<string | null>;
  pendingGpuCpuSyncRafRef: MutableRefObject<number | null>;
  syncPendingGpuCpuPromiseRef: MutableRefObject<Promise<number> | null>;
  isDrawingRef: MutableRefObject<boolean>;
  tilingPreviewStrokeEndOnlyRef: MutableRefObject<boolean>;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  layerRendererRef: RefObject<LayerRenderer | null>;
  gpuRendererRef: RefObject<GpuCanvasRenderer | null>;
  gpuCommitCoordinatorRef: RefObject<GpuStrokeCommitCoordinator | null>;
  gpuStrokeHistoryStoreRef: RefObject<GpuStrokeHistoryStore | null>;
  pendingGpuHistoryEntryIdRef: MutableRefObject<string | null>;
  pendingMovePreviewRestoreRef: MutableRefObject<{
    layerId: string;
    dirtyRect: CompositeClipRect | null;
  } | null>;
  activeGpuTransformPreviewRef: MutableRefObject<FreeTransformGpuPreviewPayload | null>;
  activeGpuGradientPreviewRef?: MutableRefObject<ActiveGpuGradientPreview | null>;
  gpuCanvasClearedForCpuRef: MutableRefObject<boolean>;
  requestTilingPreviewRefreshRef: MutableRefObject<(mode?: 'normal' | 'force') => void>;
  getGpuRenderScale: () => number;
  clearPendingGpuHistoryEntry: () => void;
}

export function useCanvasGpuSyncRuntime({
  layers,
  activeLayerId,
  gpuDisplayActive,
  tilingEnabled,
  tilingPreviewEnabled,
  gpuTilingPreviewRuntimeSupported,
  gpuHistoryEnabled,
  needsRenderRef,
  layerRevisionMapRef,
  pendingGpuCpuSyncTilesRef,
  pendingGpuCpuSyncLayerRef,
  pendingGpuCpuSyncRafRef,
  syncPendingGpuCpuPromiseRef,
  isDrawingRef,
  tilingPreviewStrokeEndOnlyRef,
  canvasRef,
  layerRendererRef,
  gpuRendererRef,
  gpuCommitCoordinatorRef,
  gpuStrokeHistoryStoreRef,
  pendingGpuHistoryEntryIdRef,
  pendingMovePreviewRestoreRef,
  activeGpuTransformPreviewRef,
  activeGpuGradientPreviewRef,
  gpuCanvasClearedForCpuRef,
  requestTilingPreviewRefreshRef,
  getGpuRenderScale,
  clearPendingGpuHistoryEntry,
}: UseCanvasGpuSyncRuntimeParams) {
  const requestRender = useCallback(() => {
    needsRenderRef.current = true;
  }, [needsRenderRef]);

  const backgroundSyncControllerRef = useRef<GpuBackgroundSyncController | null>(null);
  useEffect(() => {
    const controller = new GpuBackgroundSyncController({
      pendingGpuCpuSyncTilesRef,
      pendingGpuCpuSyncLayerRef,
      pendingGpuCpuSyncRafRef,
      isDrawingRef,
      layerRendererRef,
      gpuRendererRef,
    });
    backgroundSyncControllerRef.current = controller;
    const lost = () => {
      if ([...pendingGpuCpuSyncTilesRef.current.values()].some((set) => set.size))
        requireDocumentRecovery(documentTarget());
    };
    window.addEventListener('sutu:gpu-device-lost', lost);
    const detach = onDocumentRetired(() => {
      controller.cancelPendingTimers();
      pendingGpuCpuSyncTilesRef.current = new Map();
      syncPendingGpuCpuPromiseRef.current = null;
      pendingGpuHistoryEntryIdRef.current = null;
      gpuStrokeHistoryStoreRef.current?.clear();
      for (const id of layerRevisionMapRef.current.keys()) gpuRendererRef.current?.removeLayer(id);
      layerRevisionMapRef.current.clear();
    });
    return () => {
      detach();
      window.removeEventListener('sutu:gpu-device-lost', lost);
      controller.dispose();
      backgroundSyncControllerRef.current = null;
    };
  }, [
    pendingGpuHistoryEntryIdRef,
    gpuStrokeHistoryStoreRef,
    layerRevisionMapRef,
    syncPendingGpuCpuPromiseRef,
    pendingGpuCpuSyncTilesRef,
    pendingGpuCpuSyncLayerRef,
    pendingGpuCpuSyncRafRef,
    isDrawingRef,
    layerRendererRef,
    gpuRendererRef,
  ]);

  useEffect(() => {
    const liveIds = new Set(layers.map((layer) => layer.id));
    if (
      activeGpuGradientPreviewRef?.current &&
      !liveIds.has(activeGpuGradientPreviewRef.current.layerId)
    ) {
      activeGpuGradientPreviewRef.current = null;
    }
    for (const trackedLayerId of Array.from(layerRevisionMapRef.current.keys())) {
      if (!liveIds.has(trackedLayerId)) {
        pendingGpuCpuSyncTilesRef.current.delete(trackedLayerId);
        gpuRendererRef.current?.removeLayer(trackedLayerId);
      }
    }
    layerRevisionMapRef.current = reconcileLayerRevisionMap(
      layerRevisionMapRef.current,
      layers.map((layer) => layer.id)
    );
  }, [
    activeGpuGradientPreviewRef,
    gpuRendererRef,
    layerRevisionMapRef,
    layers,
    pendingGpuCpuSyncTilesRef,
  ]);

  const markLayerDirty = useCallback(
    (dirtyLayerIds?: string | string[]) => {
      const storeLayers = useDocumentStore.getState().layers;
      const allLayerIds = (storeLayers.length > 0 ? storeLayers : layers).map((layer) => layer.id);
      const normalizedDirtyLayerIds =
        typeof dirtyLayerIds === 'string'
          ? [dirtyLayerIds]
          : Array.isArray(dirtyLayerIds)
            ? dirtyLayerIds
            : undefined;
      const activeGradientPreview = activeGpuGradientPreviewRef?.current;
      if (
        activeGpuGradientPreviewRef &&
        activeGradientPreview &&
        (!normalizedDirtyLayerIds ||
          normalizedDirtyLayerIds.length === 0 ||
          normalizedDirtyLayerIds.includes(activeGradientPreview.layerId))
      ) {
        activeGpuGradientPreviewRef.current = null;
      }
      layerRevisionMapRef.current = bumpLayerRevisions({
        current: layerRevisionMapRef.current,
        allLayerIds,
        dirtyLayerIds: normalizedDirtyLayerIds,
      });
      // bumpLayerRevisions treats an empty list as all layers; mark the same set.
      markLayerContentChanged(
        normalizedDirtyLayerIds && normalizedDirtyLayerIds.length > 0
          ? normalizedDirtyLayerIds
          : undefined
      );
    },
    [activeGpuGradientPreviewRef, layerRevisionMapRef, layers]
  );

  const getLayerRevision = useCallback(
    (layerId: string): number => {
      return layerRevisionMapRef.current.get(layerId) ?? 0;
    },
    [layerRevisionMapRef]
  );

  const getVisibleGpuRenderableLayers = useCallback((): GpuRenderableLayer[] => {
    const storeLayers = useDocumentStore.getState().layers;
    const activeLayers = storeLayers.length > 0 ? storeLayers : layers;
    return activeLayers
      .filter((layer) => layer.visible)
      .map((layer) => ({
        id: layer.id,
        visible: layer.visible,
        opacity: layer.opacity,
        blendMode: layer.blendMode,
        revision: getLayerRevision(layer.id),
      }));
  }, [getLayerRevision, layers]);

  const trackPendingGpuCpuSyncTiles = useCallback(
    (layerId: string, tiles: Array<{ x: number; y: number }>) => {
      if (tiles.length === 0) return;
      let layerTiles = pendingGpuCpuSyncTilesRef.current.get(layerId);
      if (!layerTiles) {
        layerTiles = new Set<string>();
        pendingGpuCpuSyncTilesRef.current.set(layerId, layerTiles);
      }
      advancePendingVersion(layerTiles, pendingGpuCpuSyncTilesRef.current, layerId);
      for (const tile of tiles) {
        layerTiles.add(tileCoordKey(tile.x, tile.y));
      }
      gpuRendererRef.current?.setLayerTilesPinned(layerId, tiles, true);
    },
    [gpuRendererRef, pendingGpuCpuSyncTilesRef]
  );

  const hasPendingGpuCpuSyncTiles = useCallback(
    (layerId: string): boolean => (pendingGpuCpuSyncTilesRef.current.get(layerId)?.size ?? 0) > 0,
    [pendingGpuCpuSyncTilesRef]
  );

  useEffect(() => pendingReadback.register(hasPendingGpuCpuSyncTiles), [hasPendingGpuCpuSyncTiles]);
  const syncGpuLayerTilesToCpu = useCallback(
    async (layerId: string, tiles: Array<{ x: number; y: number }>): Promise<boolean> => {
      return (
        backgroundSyncControllerRef.current?.syncLayerTilesToCpu(layerId, tiles, {
          cooperative: false,
        }) ?? false
      );
    },
    []
  );

  const syncGpuLayerToCpu = useCallback(
    async (layerId: string): Promise<boolean> => {
      const synced = await backgroundSyncControllerRef.current?.syncLayerToCpuForced(layerId);
      const floating = floatingEditSessionStore.peek();
      if (
        hasPendingGpuCpuSyncTiles(layerId) &&
        !(floating?.ownerTool === 'move' && floating.layerId === layerId)
      ) {
        throw new Error('GPU layer synchronization incomplete: ' + layerId);
      }
      return synced ?? false;
    },
    [hasPendingGpuCpuSyncTiles]
  );

  const syncAllPendingGpuLayersToCpu = useCallback(async (): Promise<number> => {
    if (syncPendingGpuCpuPromiseRef.current) {
      return syncPendingGpuCpuPromiseRef.current;
    }
    const pending = (async (): Promise<number> => {
      const owner = documentTarget();
      const layerIds = Array.from(pendingGpuCpuSyncTilesRef.current.keys());
      if (layerIds.length === 0) return 0;
      let synced = 0;
      for (const layerId of layerIds) {
        if (await syncGpuLayerToCpu(layerId)) {
          synced += 1;
        }
        if (!sameDocument(owner)) throw Error('STALE_GPU_EXPORT');
      }
      if (Array.from(pendingGpuCpuSyncTilesRef.current.values()).some((keys) => keys.size))
        throw new Error('GPU export synchronization incomplete');
      return synced;
    })().finally(() => {
      if (syncPendingGpuCpuPromiseRef.current === pending) {
        syncPendingGpuCpuPromiseRef.current = null;
      }
    });
    syncPendingGpuCpuPromiseRef.current = pending;
    return pending;
  }, [pendingGpuCpuSyncTilesRef, syncPendingGpuCpuPromiseRef, syncGpuLayerToCpu]);

  const schedulePendingGpuCpuSync = useCallback((layerId: string) => {
    backgroundSyncControllerRef.current?.schedule(layerId);
  }, []);

  const getGpuBrushNoReadbackPilot = useCallback((): boolean => {
    return gpuCommitCoordinatorRef.current?.getReadbackMode() === 'disabled';
  }, [gpuCommitCoordinatorRef]);

  const setGpuCommitReadbackMode = useCallback(
    (mode: GpuBrushCommitReadbackMode): boolean => {
      const coordinator = gpuCommitCoordinatorRef.current;
      if (!coordinator) {
        return false;
      }
      coordinator.setReadbackMode(mode);
      if (mode === 'enabled') {
        void syncAllPendingGpuLayersToCpu();
      }
      return true;
    },
    [gpuCommitCoordinatorRef, syncAllPendingGpuLayersToCpu]
  );

  const setGpuBrushNoReadbackPilot = useCallback(
    (enabled: boolean): boolean => {
      return setGpuCommitReadbackMode(enabled ? 'disabled' : 'enabled');
    },
    [setGpuCommitReadbackMode]
  );

  const resolveGpuTilingPreviewEnabled = useCallback(
    (mode?: 'normal' | 'force'): boolean => {
      if (!gpuDisplayActive || !tilingEnabled || !tilingPreviewEnabled) return false;
      if (!gpuTilingPreviewRuntimeSupported) return false;
      if (mode === 'force') return true;
      const drawing = isDrawingRef.current;
      if (!drawing) return true;
      const effectiveMode = mode ?? 'normal';
      if (effectiveMode !== 'normal') return false;
      return !tilingPreviewStrokeEndOnlyRef.current;
    },
    [
      gpuDisplayActive,
      gpuTilingPreviewRuntimeSupported,
      isDrawingRef,
      tilingEnabled,
      tilingPreviewEnabled,
      tilingPreviewStrokeEndOnlyRef,
    ]
  );

  const compositeAndRender = useCallback(
    (options?: CompositeRenderOptions) => {
      const canvas = canvasRef.current;
      const renderer = layerRendererRef.current;
      if (!canvas || !renderer) return;
      try {
        const { width: docWidth, height: docHeight } = useDocumentStore.getState();
        if (canvas.width !== docWidth) canvas.width = docWidth;
        if (canvas.height !== docHeight) canvas.height = docHeight;
        const documentKind = useDocumentStore.getState().metadata.documentKind;
        const tilingPreviewLayout = documentKind === 'skysphere' ? 'panoramaX' : 'tileXY';
        const clipRect = options?.clipRect ?? null;
        const movePreview = options?.movePreview ?? null;
        const normalizedRegion = normalizeCompositeRegion(clipRect, docWidth, docHeight);

        const useGpuPath =
          gpuDisplayActive &&
          !!gpuRendererRef.current &&
          !options?.forceCpu &&
          (normalizedRegion === null || !!movePreview);
        if (isGpuTransformDiagEnabled()) {
          logGpuTransformDiag('Canvas', 'compositeAndRender:decision', {
            useGpuPath,
            gpuDisplayActive,
            hasGpuRenderer: !!gpuRendererRef.current,
            forceCpu: options?.forceCpu === true,
            hasNormalizedRegion: normalizedRegion !== null,
            hasMovePreview: !!movePreview,
            hasTransformPreview: !!activeGpuTransformPreviewRef.current,
          });
        }
        const gpuTilingPreviewEnabled = resolveGpuTilingPreviewEnabled(options?.tilingPreviewMode);
        if (useGpuPath) {
          const gpuRenderer = gpuRendererRef.current;
          if (!gpuRenderer) return;
          const visibleGpuLayers = getVisibleGpuRenderableLayers();
          const floatingSession = floatingEditSessionStore.peek();
          const idleMoveTransformPreview = movePreview
            ? null
            : buildIdleMoveTransformPreview({
                session: floatingSession,
                canvasWidth: docWidth,
                canvasHeight: docHeight,
              });
          const currentPresentation = floatingEditPresentationOwner.current();
          if (activeGpuTransformPreviewRef.current) {
            if (currentPresentation?.kind !== 'transform') {
              floatingEditPresentationOwner.beginTransform(activeGpuTransformPreviewRef.current);
            }
          } else if (movePreview) {
            if (
              currentPresentation?.kind !== 'move' ||
              currentPresentation.payload !== movePreview
            ) {
              floatingEditPresentationOwner.present({ kind: 'move', payload: movePreview });
            }
          } else {
            floatingEditPresentationOwner.clear();
          }
          const presentation = floatingEditPresentationOwner.current();
          const ownedMovePreview = presentation?.kind === 'move' ? presentation.payload : null;
          const activeTransformPreview =
            presentation?.kind === 'transform' ? presentation.payload : null;
          const transformPreviewCandidate =
            activeTransformPreview?.transforms[0] ?? idleMoveTransformPreview;
          const transformPreviewActiveLayerId =
            activeTransformPreview?.activeLayerId ?? idleMoveTransformPreview?.layerId ?? null;
          const transformPreviewTransforms =
            activeTransformPreview?.transforms ??
            (idleMoveTransformPreview ? [idleMoveTransformPreview] : []);
          const canRenderTransformPreview =
            transformPreviewTransforms.length > 0 &&
            !!transformPreviewActiveLayerId &&
            !!transformPreviewCandidate &&
            transformPreviewCandidate.layerId === transformPreviewActiveLayerId;
          const floatingSessionNeedsOverlay =
            floatingSession?.ownerTool === 'move' &&
            (floatingSession.status === 'active' || floatingSession.status === 'finalizing') &&
            !!floatingSession.sourceId;
          const hasOverlayTransform = !!ownedMovePreview || canRenderTransformPreview;
          logMoveSelectionPerfDiag('present-frame', {
            path: 'gpu',
            hasOverlayTransform,
            floatingSessionActive: floatingSessionNeedsOverlay,
            floatingSessionStatus: floatingSession?.status ?? null,
            source: ownedMovePreview
              ? 'cpu-move-preview'
              : idleMoveTransformPreview
                ? 'idle-move'
                : 'layer-stack',
          });
          if (floatingSessionNeedsOverlay && floatingSession && !hasOverlayTransform) {
            logMoveSelectionPerfDiag('present-overlay-missing', {
              path: 'gpu',
              floatingSessionStatus: floatingSession.status,
              sessionId: floatingSession.sessionId,
              layerId: floatingSession.layerId,
              stack: new Error('Missing floating move overlay during GPU present').stack,
            });
          }

          if ((activeTransformPreview || idleMoveTransformPreview) && !canRenderTransformPreview) {
            logGpuTransformDiag('Canvas', 'compositeAndRender:transform-preview-skip', {
              activeLayerId: transformPreviewActiveLayerId,
              transformCount: transformPreviewTransforms.length,
              hasTransform: !!transformPreviewCandidate,
              transformLayerId: transformPreviewCandidate?.layerId ?? null,
              hasBaseLayerCanvas: !!transformPreviewCandidate?.baseLayerCanvas,
              isIdleMovePreview: !!idleMoveTransformPreview,
            });
          }
          if (canRenderTransformPreview && transformPreviewCandidate) {
            const transform = transformPreviewCandidate;
            if (activeGpuTransformPreviewRef.current)
              syncTransformMask(
                gpuRenderer,
                activeGpuTransformPreviewRef.current.selectionMask ?? null
              );
            logGpuTransformDiag('Canvas', 'compositeAndRender:transform-preview-hit', {
              layerId: transform.layerId,
              quality: transform.quality,
              dirtyRect: transform.dirtyRect,
            });
            for (const visibleLayer of visibleGpuLayers) {
              if (transformPreviewTransforms.some((t) => t.layerId === visibleLayer.id)) {
                if (transform.baseLayerCanvas) {
                  syncTransformBase(
                    gpuRenderer,
                    visibleLayer.id,
                    transform.baseLayerCanvas,
                    resolveTileCoordsForRectWithFallback(
                      transform.dirtyRect,
                      docWidth,
                      docHeight,
                      GPU_TILE_SIZE
                    )
                  );
                }
                continue;
              }
              if (hasPendingGpuCpuSyncTiles(visibleLayer.id)) continue;
              const sourceLayer = renderer.getLayer(visibleLayer.id);
              if (!sourceLayer) continue;
              syncLayerCanvasToGpu(
                gpuRenderer,
                sourceLayer,
                visibleLayer.revision,
                visibleLayer.id
              );
            }
            pendingMovePreviewRestoreRef.current = null;
            if (idleMoveTransformPreview && floatingSession?.ownerTool === 'move') {
              syncSelectionMaskSnapshotToGpu(gpuRenderer, floatingSession.mask, {
                left: 0,
                top: 0,
                right: floatingSession.mask.width,
                bottom: floatingSession.mask.height,
              });
            }
            gpuRenderer.renderLayerStackFrameWithTransformPreview({
              layers: visibleGpuLayers,
              activeLayerId: transform.layerId,
              transforms: transformPreviewTransforms,
              tilingPreviewEnabled: gpuTilingPreviewEnabled,
              tilingPreviewLayout,
            });
            const ctx = canvas.getContext('2d');
            if (ctx) ctx.clearRect(0, 0, docWidth, docHeight);
            gpuCanvasClearedForCpuRef.current = false;
            logGpuTransformDiag('Canvas', 'compositeAndRender:transform-preview-rendered', {
              layerId: transform.layerId,
            });
            return;
          }
          const activeGradientPreview = activeGpuGradientPreviewRef?.current ?? null;
          if (
            !ownedMovePreview &&
            activeGradientPreview &&
            visibleGpuLayers.some((layer) => layer.id === activeGradientPreview.layerId)
          ) {
            for (const visibleLayer of visibleGpuLayers) {
              if (hasPendingGpuCpuSyncTiles(visibleLayer.id)) continue;
              const sourceLayer = renderer.getLayer(visibleLayer.id);
              if (!sourceLayer) continue;
              syncLayerCanvasToGpu(
                gpuRenderer,
                sourceLayer,
                visibleLayer.revision,
                visibleLayer.id
              );
            }
            gpuRenderer.renderLayerStackFrameWithGradientPreview({
              layers: visibleGpuLayers,
              activeLayerId: activeGradientPreview.layerId,
              tilingPreviewEnabled: gpuTilingPreviewEnabled,
              tilingPreviewLayout,
              gradient: toGpuGradientRenderParams(
                activeGradientPreview.gradientParams,
                activeGradientPreview.dirtyRect
              ),
            });
            const ctx = canvas.getContext('2d');
            if (ctx) ctx.clearRect(0, 0, docWidth, docHeight);
            gpuCanvasClearedForCpuRef.current = false;
            return;
          }
          logGpuTransformDiag('Canvas', 'compositeAndRender:move-preview-path', {
            hasMovePreview: !!ownedMovePreview,
            pendingRestoreLayerId: pendingMovePreviewRestoreRef.current?.layerId ?? null,
          });
          pendingMovePreviewRestoreRef.current = runGpuMovePreviewFrame({
            gpuRenderer,
            visibleLayers: visibleGpuLayers,
            movePreview: ownedMovePreview
              ? {
                  layerId: ownedMovePreview.layerId,
                  canvas: ownedMovePreview.canvas,
                  dirtyRect: normalizeMovePreviewRect(
                    ownedMovePreview.dirtyRect,
                    docWidth,
                    docHeight
                  ),
                }
              : null,
            pendingRestore: pendingMovePreviewRestoreRef.current,
            getLayerCanvas: (layerId: string) =>
              getAllocatedOrFilledLayerCanvas(renderer.getLayer(layerId)),
            syncLayer: (layerId: string, revision: number) => {
              const sourceLayer = renderer.getLayer(layerId);
              if (sourceLayer) syncLayerCanvasToGpu(gpuRenderer, sourceLayer, revision, layerId);
            },
            width: docWidth,
            height: docHeight,
            tileSize: GPU_TILE_SIZE,
            shouldSkipLayerSyncFromCanvas: hasPendingGpuCpuSyncTiles,
            onRender: (visibleLayers) => {
              gpuRenderer.renderLayerStackFrame({
                layers: visibleLayers,
                activeLayerId,
                scratchTexture: null,
                strokeOpacity: 1,
                compositeMode: 'paint',
                renderScale: getGpuRenderScale(),
                tilingPreview: gpuTilingPreviewEnabled
                  ? { enabled: true, layout: tilingPreviewLayout }
                  : null,
              });
            },
          });
          const ctx = canvas.getContext('2d');
          if (ctx) ctx.clearRect(0, 0, docWidth, docHeight);
          gpuCanvasClearedForCpuRef.current = false;
          logGpuTransformDiag('Canvas', 'compositeAndRender:move-preview-rendered', {
            restoreLayerId: pendingMovePreviewRestoreRef.current?.layerId ?? null,
          });
          return;
        }
        const cpuFloatingSession = floatingEditSessionStore.peek();
        const cpuFloatingSessionNeedsOverlay =
          cpuFloatingSession?.ownerTool === 'move' &&
          (cpuFloatingSession.status === 'active' || cpuFloatingSession.status === 'finalizing') &&
          !!cpuFloatingSession.sourceId;
        logMoveSelectionPerfDiag('present-frame', {
          path: 'cpu',
          hasOverlayTransform: !!movePreview,
          floatingSessionActive: cpuFloatingSessionNeedsOverlay,
          floatingSessionStatus: cpuFloatingSession?.status ?? null,
          source: movePreview ? 'cpu-move-preview' : 'layer-stack',
        });
        if (cpuFloatingSessionNeedsOverlay && cpuFloatingSession && !movePreview) {
          logMoveSelectionPerfDiag('present-overlay-missing', {
            path: 'cpu',
            floatingSessionStatus: cpuFloatingSession.status,
            sessionId: cpuFloatingSession.sessionId,
            layerId: cpuFloatingSession.layerId,
            stack: new Error('Missing floating move overlay during CPU present').stack,
          });
        }
        if (activeGpuTransformPreviewRef.current) {
          logGpuTransformDiag('Canvas', 'compositeAndRender:cpu-path-with-transform-preview', {
            gpuDisplayActive,
            forceCpu: options?.forceCpu === true,
            hasNormalizedRegion: normalizedRegion !== null,
            hasMovePreview: !!movePreview,
          });
        }
        if (gpuDisplayActive && gpuRendererRef.current && !gpuCanvasClearedForCpuRef.current) {
          gpuRendererRef.current.renderLayerStackFrame({
            layers: [],
            activeLayerId: null,
            scratchTexture: null,
            strokeOpacity: 1,
            compositeMode: 'paint',
            renderScale: 1,
            tilingPreview: null,
          });
          gpuCanvasClearedForCpuRef.current = true;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        const movePreviewSource: LayerMovePreview | undefined = movePreview
          ? {
              activeLayerId: movePreview.layerId,
              canvas: movePreview.canvas,
            }
          : undefined;
        const compositeCanvas = renderer.composite(
          undefined,
          normalizedRegion ?? undefined,
          movePreviewSource
        );
        if (normalizedRegion) {
          logGpuTransformDiag('Canvas', 'compositeAndRender:cpu-region', normalizedRegion);
          ctx.clearRect(
            normalizedRegion.x,
            normalizedRegion.y,
            normalizedRegion.width,
            normalizedRegion.height
          );
          ctx.drawImage(
            compositeCanvas,
            normalizedRegion.x,
            normalizedRegion.y,
            normalizedRegion.width,
            normalizedRegion.height,
            normalizedRegion.x,
            normalizedRegion.y,
            normalizedRegion.width,
            normalizedRegion.height
          );
          return;
        }
        logGpuTransformDiag('Canvas', 'compositeAndRender:cpu-full');
        ctx.clearRect(0, 0, docWidth, docHeight);
        ctx.drawImage(compositeCanvas, 0, 0);
      } finally {
        if (!gpuDisplayActive && options?.skipTilingPreviewRefresh !== true) {
          requestTilingPreviewRefreshRef.current('normal');
        }
      }
    },
    [
      activeGpuGradientPreviewRef,
      activeGpuTransformPreviewRef,
      activeLayerId,
      canvasRef,
      getGpuRenderScale,
      getVisibleGpuRenderableLayers,
      gpuCanvasClearedForCpuRef,
      gpuDisplayActive,
      gpuRendererRef,
      hasPendingGpuCpuSyncTiles,
      layerRendererRef,
      pendingMovePreviewRestoreRef,
      requestTilingPreviewRefreshRef,
      resolveGpuTilingPreviewEnabled,
    ]
  );

  const beginGpuStrokeHistory = useCallback(
    async (
      layerId: string,
      options: { expectedBytes?: number; forceCpu?: boolean } = {}
    ): Promise<{ entryId: string; snapshotMode: 'cpu' | 'gpu' } | null> => {
      if (!gpuHistoryEnabled) {
        clearPendingGpuHistoryEntry();
        return null;
      }
      const historyStore = gpuStrokeHistoryStoreRef.current;
      if (!historyStore) {
        clearPendingGpuHistoryEntry();
        return null;
      }
      const entryId = createHistoryEntryId();
      const expectedBytes = Math.max(0, Math.floor(options.expectedBytes ?? 0));
      const beginOptions = { ...options };
      if (!options.forceCpu) {
        const bytesToReserve = Math.max(expectedBytes, historyStore.getBytesPerTileSnapshot() * 2);
        const evictedEntryIds = historyStore.evictOldestCommittedUntilFits(bytesToReserve);
        useHistoryStore.getState().removeEntriesById(evictedEntryIds);
        if (expectedBytes === 0) {
          beginOptions.expectedBytes = historyStore.getBytesPerTileSnapshot() * 2;
        }
      }
      const statsBeforeHistory = historyStore.getStats();
      const snapshotMode = historyStore.beginStroke(entryId, layerId, beginOptions);
      pendingGpuHistoryEntryIdRef.current = snapshotMode === 'gpu' ? entryId : null;
      if (snapshotMode !== 'gpu') {
        console.warn(
          '[GPU History] GPU snapshot unavailable; using CPU history for this operation',
          {
            layerId,
            entryId,
            expectedBytes,
            forceCpu: beginOptions.forceCpu === true,
            stats: statsBeforeHistory,
          }
        );
      }
      return { entryId, snapshotMode };
    },
    [
      clearPendingGpuHistoryEntry,
      gpuHistoryEnabled,
      gpuStrokeHistoryStoreRef,
      pendingGpuHistoryEntryIdRef,
    ]
  );

  const applyGpuStrokeHistory = useCallback(
    async (
      entryId: string,
      direction: 'undo' | 'redo',
      layerId: string,
      group?: { layerId: string; entryId: string }[]
    ): Promise<boolean> => {
      const historyStore = gpuStrokeHistoryStoreRef.current;
      const gpuRenderer = gpuRendererRef.current;
      if (!historyStore || !gpuRenderer) return false;
      if (group) {
        const payloads = group.map((item) => historyStore.apply(item.entryId, direction));
        if (payloads.some((p, i) => !p || !p.tiles.length || p.layerId !== group[i]?.layerId))
          return false;
        const items = payloads.map((p) => p!);
        const applied = gpuRenderer.applyHistoryTiles({ ...items[0]!, group: items });
        if (!applied.length) return false;
        if (applied.length !== items.reduce((n, p) => n + p.tiles.length, 0)) {
          requireDocumentRecovery(documentTarget());
          throw Error('INCOMPLETE_GROUP_REPLAY');
        }
        for (const item of items) {
          trackPendingGpuCpuSyncTiles(
            item.layerId,
            item.tiles.map((t) => t.coord)
          );
          schedulePendingGpuCpuSync(item.layerId);
        }
        return true;
      }
      const applyPayload = historyStore.apply(entryId, direction);
      if (!applyPayload || applyPayload.layerId !== layerId) {
        return false;
      }
      const phase = direction === 'undo' ? 'undo-gpu-apply' : 'redo-gpu-apply';
      const startedAt = performance.now();
      logMoveSelectionPerfDiag(`${phase}-start`, { entryId, layerId });
      try {
        const appliedTiles = gpuRenderer.applyHistoryTiles({
          layerId: applyPayload.layerId,
          tiles: applyPayload.tiles,
        });
        if (appliedTiles.length === 0) {
          logMoveSelectionPerfPhaseEnd(`${phase}-end`, startedAt, {
            entryId,
            layerId,
            dirtyTileCount: 0,
            result: 'empty',
          });
          return false;
        }
        if (appliedTiles.length !== applyPayload.tiles.length) {
          requireDocumentRecovery(documentTarget());
          throw Error('INCOMPLETE_TILE_REPLAY');
        }
        trackPendingGpuCpuSyncTiles(applyPayload.layerId, appliedTiles);
        schedulePendingGpuCpuSync(applyPayload.layerId);
        logMoveSelectionPerfPhaseEnd(`${phase}-end`, startedAt, {
          entryId,
          layerId,
          dirtyTileCount: appliedTiles.length,
          result: 'applied',
        });
        return true;
      } catch (error) {
        logMoveSelectionPerfPhaseEnd(`${phase}-end`, startedAt, {
          entryId,
          layerId,
          result: 'failed',
          error: error instanceof Error ? error.message : String(error),
        });
        const contextualError = new Error(
          `Failed to apply GPU ${direction} history ${entryId} for layer ${layerId}`
        );
        Object.defineProperty(contextualError, 'cause', { value: error });
        console.error(contextualError);
        return false;
      }
    },
    [
      gpuRendererRef,
      gpuStrokeHistoryStoreRef,
      schedulePendingGpuCpuSync,
      trackPendingGpuCpuSyncTiles,
    ]
  );

  return {
    requestRender,
    markLayerDirty,
    getLayerRevision,
    getVisibleGpuRenderableLayers,
    trackPendingGpuCpuSyncTiles,
    hasPendingGpuCpuSyncTiles,
    syncGpuLayerTilesToCpu,
    syncGpuLayerToCpu,
    syncAllPendingGpuLayersToCpu,
    schedulePendingGpuCpuSync,
    getGpuBrushNoReadbackPilot,
    setGpuCommitReadbackMode,
    setGpuBrushNoReadbackPilot,
    resolveGpuTilingPreviewEnabled,
    compositeAndRender,
    beginGpuStrokeHistory,
    applyGpuStrokeHistory,
  };
}
