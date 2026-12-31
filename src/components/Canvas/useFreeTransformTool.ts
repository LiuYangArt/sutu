import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { useDocumentStore, type Layer } from '@/stores/document';
import type { ToolType } from '@/stores/tool';
import { useToastStore } from '@/stores/toast';
import { useI18n } from '@/i18n';
import type { GpuTransformRenderParams } from '@/gpu';
import type { TransformPoint, TransformSessionState, WarpState } from '@/types/transform';
import { LayerRenderer } from '@/utils/layerRenderer';
import {
  appendWarpSoftDeformation,
  cloneWarpState,
  clonePoint,
  clonePoints,
  computeQuadBounds,
  getTopEdgeAngleRadians,
  ensureWarpSoftFieldState,
  mapWarpByHomography,
  projectPointToWarpUv,
  removeWarpSoftDeformation,
  resolveGestureMode,
  resolveAspectLocked,
  rotatePointsAroundPivot,
  scaleQuadFromBounds,
  translatePoints,
  type TransformHandleKind,
  updateWarpSoftDeformationDelta,
  getWarpCornerIdFromAnchorIndex,
  warpStateToQuad,
  updateWarpCornerFromAnchor,
} from './transformMath';
import { hitTestTransformOverlay } from './transformHitTest';
import { logGpuTransformDiag } from './transformGpuDiag';
import {
  isBottomHandle,
  isCornerHandle,
  isEdgeHandle,
  isHorizontalEdgeHandle,
  isLeftHandle,
  isRightHandle,
  isTopHandle,
  isVerticalEdgeHandle,
  isWarpHandle,
  parseWarpAnchorIndex,
  parseWarpBezierHandle,
  remapPivotFromBounds,
  resolveCornerIndex,
  resolveInitialProportionalScaleAxis,
  resolvePivotSnapTarget,
  resolveSelectionPreviewPaths,
} from './freeTransform/freeTransformSessionUtils';
import { buildGpuTransformSessionDiagPayload } from './freeTransform/freeTransformSessionStateUtils';
import {
  resolveEditableTargets,
  type EditableTarget,
} from './freeTransform/freeTransformTargetUtils';
import { isEditableDomTarget } from './freeTransform/domUtils';
import type {
  DragState,
  FreeTransformGpuCommitPayload,
  FreeTransformGpuPreviewPayload,
  TransformLayerSource,
} from './freeTransform/types';
import { useFreeTransformHistoryController } from './freeTransform/useFreeTransformHistoryController';
import { useFreeTransformPreviewController } from './freeTransform/useFreeTransformPreviewController';
import { useFreeTransformSessionController } from './freeTransform/useFreeTransformSessionController';
export type {
  FreeTransformGpuCommitPayload,
  FreeTransformGpuPreviewPayload,
} from './freeTransform/types';

const LOCAL_HISTORY_LIMIT = 200;
const WARP_SOFT_UV_PROJECT_SUBDIVISIONS = 28;
const WARP_SOFT_MIN_COMMIT_DELTA_PX = 0.5;
const WARP_BEZIER_HANDLE_PREVIEW_MAX_SUBDIVISIONS = 22;
const APPLY_SNAPSHOT_WARP_CLONED_OPTIONS = { warpAlreadyCloned: true } as const;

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
  onBeforeCanvasMutation?: (reason?: string) => void;
  compositeAndRender: (options?: { forceCpu?: boolean }) => void;
  markLayerDirty: (layerIds?: string | string[]) => void;
  updateThumbnail: (layerId: string) => void;
  preparePendingSource?: (id: string) => Promise<void> | void;
  readOnlyPreview?: boolean;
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
  restoreFloatingSelectionSession?: (
    handoff: import('./moveTool/floatingSelectionTransformHandoff').FloatingSelectionTransformHandoff
  ) => boolean;
  releaseFloatingSelectionSession?: (
    handoff: import('./moveTool/floatingSelectionTransformHandoff').FloatingSelectionTransformHandoff
  ) => boolean;
  renderFloatingSelectionSession?: (
    handoff: import('./moveTool/floatingSelectionTransformHandoff').FloatingSelectionTransformHandoff
  ) => boolean;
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
  preparePendingSource,
  readOnlyPreview = false,
  gpuTransformPipelineV1Enabled = false,
  gpuTransformWarpV1Enabled = false,
  renderGpuTransformPreview,
  commitGpuTransform,
  clearGpuTransformPreview,
  transformGpuSelectionMask,
  onGpuTransformFallback,
  restoreFloatingSelectionSession,
  releaseFloatingSelectionSession,
  renderFloatingSelectionSession,
}: UseFreeTransformToolParams) {
  const { t } = useI18n();
  const pushToast = useToastStore((s) => s.pushToast);
  const markDocumentDirty = useDocumentStore((s) => s.markDirty);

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
  const cpuPreviewRafRef = useRef<number | null>(null);
  const pendingCpuPreviewSessionRef = useRef<TransformSessionState | null>(null);
  const gpuTransformSourceIdsRef = useRef<Set<string>>(new Set());
  const warpPreviewMaxSubdivisionsRef = useRef<number | null>(null);

  useEffect(() => {
    if (session)
      logGpuTransformDiag('FreeTransform', 'react:session-commit', {
        sessionId: session.sessionId,
      });
  }, [session]);

  useEffect(() => {
    dragRef.current = dragState;
  }, [dragState]);

  const {
    applyPreview,
    applyPreviewCpu,
    canUseGpuProjectivePath,
    cancelScheduledCpuPreview,
    cancelScheduledGpuPreview,
    clearSession,
    notifyGpuFallback,
    resolveGpuTransformLayerPayload,
    restoreSource,
    scheduleCpuPreview,
    scheduleGpuPreview,
    setHoverHandleIfChanged,
  } = useFreeTransformPreviewController({
    preparePendingSource,
    width,
    height,
    gpuDisplayActive,
    gpuTransformPipelineV1Enabled,
    gpuTransformWarpV1Enabled,
    layerRendererRef,
    sourceMapRef,
    sessionRef,
    hoverHandleRef,
    gpuPreviewRafRef,
    pendingGpuPreviewSessionRef,
    cpuPreviewRafRef,
    pendingCpuPreviewSessionRef,
    gpuTransformSourceIdsRef,
    warpPreviewMaxSubdivisionsRef,
    setHoverHandle,
    clearDragState: () => {
      setDragState(null);
      dragRef.current = null;
      suppressNextDoubleClickCommitRef.current = false;
    },
    setSession,
    markLayerDirty,
    compositeAndRender,
    renderGpuTransformPreview,
    commitGpuTransform,
    clearGpuTransformPreview,
    onGpuTransformFallback,
    buildGpuTransformSessionDiagPayload,
  });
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

  const resolveTargets = useCallback(
    (selected = false): EditableTarget[] => {
      return resolveEditableTargets({
        lazy:
          selected &&
          readOnlyPreview &&
          gpuTransformPipelineV1Enabled &&
          gpuTransformWarpV1Enabled &&
          !!renderGpuTransformPreview &&
          !!clearGpuTransformPreview &&
          !!commitGpuTransform,
        layers,
        selectedLayerIds,
        activeLayerId,
        renderer: layerRendererRef.current,
      });
    },
    [
      activeLayerId,
      layerRendererRef,
      layers,
      selectedLayerIds,
      readOnlyPreview,
      gpuTransformPipelineV1Enabled,
      gpuTransformWarpV1Enabled,
      renderGpuTransformPreview,
      clearGpuTransformPreview,
      commitGpuTransform,
    ]
  );

  const { openSession, commitSession, cancelSession } = useFreeTransformSessionController({
    currentTool,
    setTool,
    activeLayerId,
    selectedLayerIds,
    layers,
    width,
    height,
    gpuDisplayActive,
    layerRendererRef,
    sourceMapRef,
    sessionRef,
    prevToolRef,
    onBeforeCanvasMutation,
    pushToast,
    t,
    setSession,
    markLayerDirty,
    compositeAndRender,
    markDocumentDirty,
    updateThumbnail,
    applyPreview,
    scheduleGpuPreview,
    applyPreviewCpu,
    canUseGpuProjectivePath,
    cancelScheduledCpuPreview,
    cancelScheduledGpuPreview,
    clearSession,
    notifyGpuFallback,
    restoreSource,
    resolveGpuTransformLayerPayload,
    commitGpuTransform,
    transformGpuSelectionMask,
    restoreFloatingSelectionSession,
    releaseFloatingSelectionSession,
    renderFloatingSelectionSession,
    preparePendingSource,
    resolveTargets,
  });
  const cancelSessionRef = useRef(cancelSession);

  useEffect(() => {
    cancelSessionRef.current = cancelSession;
  }, [cancelSession]);

  const {
    applySnapshot,
    handleLocalUndo,
    handleLocalRedo,
    setModeLock,
    setLinkEnabled,
    updateProperties,
    rotateByDegrees,
    flipHorizontal,
    flipVertical,
  } = useFreeTransformHistoryController({
    sessionRef,
    setSession,
    applyPreview,
    canUseGpuProjectivePath,
    scheduleCpuPreview,
    scheduleGpuPreview,
    historyLimit: LOCAL_HISTORY_LIMIT,
  });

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
      cancelScheduledCpuPreview();
      cancelScheduledGpuPreview();
      warpPreviewMaxSubdivisionsRef.current = null;
      applySnapshot(current.quad, current.pivot, true, finalWarp, {
        warpAlreadyCloned: finalWarpAlreadyCloned,
      });
    },
    [applySnapshot, cancelScheduledCpuPreview, cancelScheduledGpuPreview]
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
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [commitSession, session]);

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
      if (!cancelSessionRef.current({ restorePreviousTool: false })) {
        cleanupHandlersRef.current.restoreSource();
        cleanupHandlersRef.current.clearSession();
      }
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
      return dragState.startSelectionPreviewPaths;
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
