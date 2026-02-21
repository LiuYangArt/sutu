import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { useDocumentStore, type Layer } from '@/stores/document';
import type { ToolType } from '@/stores/tool';
import { useSelectionStore, type SelectionSnapshot, type SelectionPoint } from '@/stores/selection';
import { useHistoryStore, createHistoryEntryId } from '@/stores/history';
import { useToastStore } from '@/stores/toast';
import { traceMaskToPaths } from '@/utils/selectionAlgorithms';
import { useI18n } from '@/i18n';
import type {
  TransformBounds,
  TransformMode,
  TransformPoint,
  TransformSessionState,
} from '@/types/transform';
import { LayerRenderer } from '@/utils/layerRenderer';
import {
  buildWarpControlPointsFromQuad,
  clampBoundsToCanvas,
  clonePoint,
  clonePoints,
  computeQuadBounds,
  computeQuadCenter,
  createQuadFromBounds,
  createTransformSnapshot,
  getTopEdgeAngleRadians,
  resolveAspectLocked,
  resolveGestureMode,
  rotatePointsAroundPivot,
  scaleQuadFromBounds,
  translatePoints,
  type TransformHandleKind,
} from './transformMath';
import { hitTestTransformOverlay } from './transformHitTest';

const LOCAL_HISTORY_LIMIT = 200;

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
  onBeforeCanvasMutation?: () => void;
  compositeAndRender: (options?: { forceCpu?: boolean }) => void;
  markLayerDirty: (layerIds?: string | string[]) => void;
  updateThumbnail: (layerId: string) => void;
}

interface DragState {
  pointerId: number;
  handle: TransformHandleKind;
  mode: TransformMode;
  startPoint: TransformPoint;
  startQuad: TransformPoint[];
  startWarpControlPoints: TransformPoint[];
  startPivot: TransformPoint;
  shiftKey: boolean;
  altKey: boolean;
}

interface EditableTarget {
  id: string;
  beforeImage: ImageData;
}

interface OpenSessionOptions {
  skipSetTool?: boolean;
}

function cloneImageData(imageData: ImageData): ImageData {
  return new ImageData(new Uint8ClampedArray(imageData.data), imageData.width, imageData.height);
}

function isEditableDomTarget(target: EventTarget | null): boolean {
  if (!target) return false;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return true;
  return target instanceof HTMLElement && target.isContentEditable;
}

function computeAlphaBounds(imageData: ImageData): TransformBounds | null {
  const { width, height, data } = imageData;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const alpha = data[(y * width + x) * 4 + 3] ?? 0;
      if (alpha <= 0) continue;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  if (maxX < minX || maxY < minY) return null;
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

function unionBounds(a: TransformBounds | null, b: TransformBounds | null): TransformBounds | null {
  if (!a) return b;
  if (!b) return a;
  const left = Math.min(a.x, b.x);
  const top = Math.min(a.y, b.y);
  const right = Math.max(a.x + a.width, b.x + b.width);
  const bottom = Math.max(a.y + a.height, b.y + b.height);
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

function safeGetCanvas2DContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D | null {
  try {
    return canvas.getContext('2d');
  } catch {
    return null;
  }
}

function imageDataToCanvas(imageData: ImageData): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = imageData.width;
  canvas.height = imageData.height;
  const ctx = safeGetCanvas2DContext(canvas);
  if (ctx) {
    ctx.putImageData(imageData, 0, 0);
  }
  return canvas;
}

function applyMaskClear(imageData: ImageData, selectionMask: ImageData | null): void {
  if (!selectionMask) return;
  const width = Math.min(imageData.width, selectionMask.width);
  const height = Math.min(imageData.height, selectionMask.height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const maskAlpha = selectionMask.data[(y * selectionMask.width + x) * 4 + 3] ?? 0;
      if (maskAlpha <= 0) continue;
      const i = (y * imageData.width + x) * 4;
      imageData.data[i] = 0;
      imageData.data[i + 1] = 0;
      imageData.data[i + 2] = 0;
      imageData.data[i + 3] = 0;
    }
  }
}

function resolveRectAndAngle(
  quad: readonly TransformPoint[],
  pivot: TransformPoint
): { rect: TransformBounds; angle: number } {
  const angle = getTopEdgeAngleRadians(quad);
  const unrotated = rotatePointsAroundPivot(quad, pivot, -angle);
  return {
    rect: computeQuadBounds(unrotated),
    angle,
  };
}

function renderAffineTransformedImage(args: {
  sourceImage: ImageData;
  sourceBounds: TransformBounds;
  quad: TransformPoint[];
  pivot: TransformPoint;
  selectionMask: ImageData | null;
}): ImageData {
  const output = cloneImageData(args.sourceImage);
  applyMaskClear(output, args.selectionMask);

  const canvas = imageDataToCanvas(output);
  const ctx = safeGetCanvas2DContext(canvas);
  if (!ctx) return output;

  const sourceCanvas = imageDataToCanvas(args.sourceImage);
  const { rect, angle } = resolveRectAndAngle(args.quad, args.pivot);

  if (!args.selectionMask) {
    ctx.clearRect(
      args.sourceBounds.x,
      args.sourceBounds.y,
      args.sourceBounds.width,
      args.sourceBounds.height
    );
  }

  ctx.save();
  ctx.translate(args.pivot.x, args.pivot.y);
  ctx.rotate(angle);
  ctx.translate(-args.pivot.x, -args.pivot.y);
  ctx.drawImage(
    sourceCanvas,
    args.sourceBounds.x,
    args.sourceBounds.y,
    args.sourceBounds.width,
    args.sourceBounds.height,
    rect.x,
    rect.y,
    rect.width,
    rect.height
  );
  ctx.restore();

  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

function transformSelectionMaskAffine(args: {
  selectionMask: ImageData;
  sourceBounds: TransformBounds;
  quad: TransformPoint[];
  pivot: TransformPoint;
}): ImageData {
  const sourceCanvas = imageDataToCanvas(args.selectionMask);
  const output = new ImageData(args.selectionMask.width, args.selectionMask.height);
  const outCanvas = imageDataToCanvas(output);
  const outCtx = safeGetCanvas2DContext(outCanvas);
  if (!outCtx) return output;

  const { rect, angle } = resolveRectAndAngle(args.quad, args.pivot);
  outCtx.clearRect(0, 0, outCanvas.width, outCanvas.height);
  outCtx.save();
  outCtx.translate(args.pivot.x, args.pivot.y);
  outCtx.rotate(angle);
  outCtx.translate(-args.pivot.x, -args.pivot.y);
  outCtx.drawImage(
    sourceCanvas,
    args.sourceBounds.x,
    args.sourceBounds.y,
    args.sourceBounds.width,
    args.sourceBounds.height,
    rect.x,
    rect.y,
    rect.width,
    rect.height
  );
  outCtx.restore();
  return outCtx.getImageData(0, 0, outCanvas.width, outCanvas.height);
}

function maskBounds(mask: ImageData): TransformBounds | null {
  return computeAlphaBounds(mask);
}

function isCornerHandle(handle: TransformHandleKind): boolean {
  return (
    handle === 'corner-tl' ||
    handle === 'corner-tr' ||
    handle === 'corner-br' ||
    handle === 'corner-bl'
  );
}

function isEdgeHandle(handle: TransformHandleKind): boolean {
  return (
    handle === 'edge-top' ||
    handle === 'edge-right' ||
    handle === 'edge-bottom' ||
    handle === 'edge-left'
  );
}

function isWarpHandle(handle: TransformHandleKind): boolean {
  return handle.startsWith('warp-');
}

function resolveCornerIndex(handle: TransformHandleKind): number | null {
  switch (handle) {
    case 'corner-tl':
      return 0;
    case 'corner-tr':
      return 1;
    case 'corner-br':
      return 2;
    case 'corner-bl':
      return 3;
    default:
      return null;
  }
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
}: UseFreeTransformToolParams) {
  const { t } = useI18n();
  const pushToast = useToastStore((s) => s.pushToast);
  const markDocumentDirty = useDocumentStore((s) => s.markDirty);
  const pushTransform = useHistoryStore((s) => s.pushTransform);

  const [session, setSession] = useState<TransformSessionState | null>(null);
  const [dragState, setDragState] = useState<DragState | null>(null);

  const sessionRef = useRef<TransformSessionState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const sourceMapRef = useRef<Map<string, ImageData>>(new Map());
  const prevToolRef = useRef<ToolType | null>(currentTool);
  const prevObservedToolRef = useRef<ToolType>(currentTool);
  const prevObservedLayerRef = useRef<string | null>(activeLayerId);
  const autoCommitRef = useRef(false);

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  useEffect(() => {
    dragRef.current = dragState;
  }, [dragState]);

  const applyPreview = useCallback(
    (target: TransformSessionState) => {
      const renderer = layerRendererRef.current;
      if (!renderer) return false;

      const selectionMask = target.selectionBefore?.hasSelection
        ? target.selectionBefore.selectionMask
        : null;

      for (const layerId of target.targetLayerIds) {
        const sourceImage = sourceMapRef.current.get(layerId);
        if (!sourceImage) continue;
        const nextImage = renderAffineTransformedImage({
          sourceImage,
          sourceBounds: target.sourceBounds,
          quad: target.quad,
          pivot: target.pivot,
          selectionMask,
        });
        renderer.setLayerImageData(layerId, nextImage);
      }
      markLayerDirty(target.targetLayerIds);
      compositeAndRender();
      return true;
    },
    [compositeAndRender, layerRendererRef, markLayerDirty]
  );

  const restoreSource = useCallback(() => {
    const renderer = layerRendererRef.current;
    const current = sessionRef.current;
    if (!renderer || !current) return;
    for (const layerId of current.targetLayerIds) {
      const beforeImage = sourceMapRef.current.get(layerId);
      if (!beforeImage) continue;
      renderer.setLayerImageData(layerId, beforeImage);
    }
    markLayerDirty(current.targetLayerIds);
    compositeAndRender();
  }, [compositeAndRender, layerRendererRef, markLayerDirty]);

  const clearSession = useCallback(() => {
    sourceMapRef.current.clear();
    setDragState(null);
    dragRef.current = null;
    setSession(null);
    sessionRef.current = null;
  }, []);

  const resolveTargets = useCallback((): EditableTarget[] => {
    const renderer = layerRendererRef.current;
    if (!renderer) return [];
    const layerById = new Map(layers.map((layer) => [layer.id, layer]));
    const candidateIds =
      selectedLayerIds.length > 0 ? selectedLayerIds : activeLayerId ? [activeLayerId] : [];

    const targets: EditableTarget[] = [];
    for (const id of candidateIds) {
      const layer = layerById.get(id);
      if (!layer || !layer.visible || layer.locked || layer.type !== 'raster') continue;
      const beforeImage = renderer.getLayerImageData(id);
      if (!beforeImage) continue;
      targets.push({ id, beforeImage });
    }

    if (targets.length <= 0 && activeLayerId) {
      const layer = layerById.get(activeLayerId);
      if (layer && layer.visible && !layer.locked && layer.type === 'raster') {
        const beforeImage = renderer.getLayerImageData(activeLayerId);
        if (beforeImage) {
          targets.push({ id: activeLayerId, beforeImage });
        }
      }
    }

    return targets;
  }, [activeLayerId, layerRendererRef, layers, selectedLayerIds]);

  const openSession = useCallback(
    (options?: OpenSessionOptions): boolean => {
      if (!gpuDisplayActive) {
        pushToast(t('transform.toast.gpuUnavailable'), { variant: 'error' });
        return false;
      }
      if (sessionRef.current) return true;

      const targets = resolveTargets();
      if (targets.length <= 0) {
        pushToast(t('transform.toast.noEditableTarget'), { variant: 'error' });
        return false;
      }

      const selectionState = useSelectionStore.getState();
      if (selectionState.selectionMaskPending) {
        pushToast(t('transform.toast.emptyContent'), { variant: 'error' });
        return false;
      }

      let sourceBounds: TransformBounds | null = null;
      if (selectionState.hasSelection && selectionState.selectionMask && selectionState.bounds) {
        sourceBounds = clampBoundsToCanvas(
          {
            x: selectionState.bounds.x,
            y: selectionState.bounds.y,
            width: selectionState.bounds.width,
            height: selectionState.bounds.height,
          },
          width,
          height
        );
      } else {
        for (const target of targets) {
          sourceBounds = unionBounds(sourceBounds, computeAlphaBounds(target.beforeImage));
        }
      }

      if (!sourceBounds || sourceBounds.width <= 0 || sourceBounds.height <= 0) {
        pushToast(t('transform.toast.emptyContent'), { variant: 'error' });
        return false;
      }

      onBeforeCanvasMutation?.();
      sourceMapRef.current = new Map(targets.map((target) => [target.id, target.beforeImage]));

      const quad = createQuadFromBounds(sourceBounds);
      const warp = buildWarpControlPointsFromQuad(quad);
      const pivot = computeQuadCenter(quad);
      const snapshot = createTransformSnapshot({
        quad,
        warpControlPoints: warp,
        pivot,
        modeLock: 'auto',
      });
      const entryTool =
        currentTool === 'transform' ? (prevToolRef.current ?? 'brush') : currentTool;
      prevToolRef.current = entryTool;

      const nextSession: TransformSessionState = {
        sessionId: createHistoryEntryId('transform-session'),
        targetLayerIds: targets.map((target) => target.id),
        sourceBounds,
        quad,
        warpControlPoints: warp,
        pivot,
        modeLock: 'auto',
        linkEnabled: true,
        undoStack: [snapshot],
        redoStack: [],
        selectionBefore: selectionState.hasSelection
          ? {
              hasSelection: selectionState.hasSelection,
              selectionMask: selectionState.selectionMask,
              selectionMaskPending: false,
              selectionPath: selectionState.selectionPath,
              bounds: selectionState.bounds,
            }
          : null,
        entryTool: entryTool ?? 'brush',
      };

      sessionRef.current = nextSession;
      setSession(nextSession);
      applyPreview(nextSession);

      if (!options?.skipSetTool && currentTool !== 'transform') {
        setTool('transform');
      }
      return true;
    },
    [
      applyPreview,
      currentTool,
      gpuDisplayActive,
      height,
      onBeforeCanvasMutation,
      pushToast,
      resolveTargets,
      setTool,
      t,
      width,
    ]
  );

  const commitSession = useCallback(
    async (options?: { restorePreviousTool?: boolean }): Promise<boolean> => {
      const current = sessionRef.current;
      const renderer = layerRendererRef.current;
      if (!current || !renderer) return false;

      const historyLayers: Array<{
        layerId: string;
        beforeImage: ImageData;
        afterImage?: ImageData;
      }> = [];
      for (const layerId of current.targetLayerIds) {
        const beforeImage = sourceMapRef.current.get(layerId);
        const afterImage = renderer.getLayerImageData(layerId);
        if (!beforeImage || !afterImage) continue;
        historyLayers.push({ layerId, beforeImage, afterImage: cloneImageData(afterImage) });
      }
      if (historyLayers.length <= 0) {
        return false;
      }

      let selectionAfter: SelectionSnapshot | undefined;
      if (current.selectionBefore?.hasSelection && current.selectionBefore.selectionMask) {
        const transformedMask = transformSelectionMaskAffine({
          selectionMask: current.selectionBefore.selectionMask,
          sourceBounds: current.sourceBounds,
          quad: current.quad,
          pivot: current.pivot,
        });
        const nextPath = traceMaskToPaths(transformedMask);
        const nextBounds = maskBounds(transformedMask);
        const hasSelection = nextPath.length > 0 && !!nextBounds;
        const snapshot: SelectionSnapshot = {
          hasSelection,
          selectionMask: hasSelection ? transformedMask : null,
          selectionMaskPending: false,
          selectionPath: hasSelection ? (nextPath as SelectionPoint[][]) : [],
          bounds: hasSelection ? nextBounds : null,
        };
        useSelectionStore.getState().applySnapshot(snapshot);
        selectionAfter = snapshot;
      }

      pushTransform({
        entryId: createHistoryEntryId('transform'),
        layers: historyLayers,
        selectionBefore: current.selectionBefore ?? undefined,
        selectionAfter,
      });
      markDocumentDirty();

      for (const layerId of current.targetLayerIds) {
        updateThumbnail(layerId);
      }

      const restorePreviousTool = options?.restorePreviousTool ?? true;
      const entryTool = (current.entryTool as ToolType | null) ?? prevToolRef.current;
      clearSession();
      if (restorePreviousTool && currentTool === 'transform' && entryTool) {
        setTool(entryTool);
      }
      return true;
    },
    [
      clearSession,
      currentTool,
      layerRendererRef,
      markDocumentDirty,
      pushTransform,
      setTool,
      updateThumbnail,
    ]
  );

  const cancelSession = useCallback(
    (options?: { restorePreviousTool?: boolean }): boolean => {
      const current = sessionRef.current;
      if (!current) return false;
      restoreSource();
      const entryTool = (current.entryTool as ToolType | null) ?? prevToolRef.current;
      clearSession();
      if ((options?.restorePreviousTool ?? true) && currentTool === 'transform' && entryTool) {
        setTool(entryTool);
      }
      return true;
    },
    [clearSession, currentTool, restoreSource, setTool]
  );

  const applySnapshot = useCallback(
    (
      quad: TransformPoint[],
      pivot: TransformPoint,
      pushUndo: boolean,
      warpControlPoints?: TransformPoint[]
    ) => {
      const current = sessionRef.current;
      if (!current) return;
      const nextWarpControlPoints = warpControlPoints
        ? clonePoints(warpControlPoints)
        : buildWarpControlPointsFromQuad(quad);
      const undoStack = [...current.undoStack];
      if (pushUndo) {
        undoStack.push(
          createTransformSnapshot({
            quad,
            warpControlPoints: nextWarpControlPoints,
            pivot,
            modeLock: current.modeLock,
          })
        );
        while (undoStack.length > LOCAL_HISTORY_LIMIT) undoStack.shift();
      }
      const nextSession: TransformSessionState = {
        ...current,
        quad: clonePoints(quad),
        warpControlPoints: nextWarpControlPoints,
        pivot: clonePoint(pivot),
        undoStack,
        redoStack: pushUndo ? [] : current.redoStack,
      };
      sessionRef.current = nextSession;
      setSession(nextSession);
      applyPreview(nextSession);
    },
    [applyPreview]
  );

  const handleLocalUndo = useCallback((): boolean => {
    const current = sessionRef.current;
    if (!current || current.undoStack.length <= 1) return false;
    const undoStack = [...current.undoStack];
    const prev = undoStack[undoStack.length - 2];
    if (!prev) return false;
    const redoStack = [
      ...current.redoStack,
      createTransformSnapshot({
        quad: current.quad,
        warpControlPoints: current.warpControlPoints,
        pivot: current.pivot,
        modeLock: current.modeLock,
      }),
    ];
    undoStack.pop();
    const nextSession: TransformSessionState = {
      ...current,
      quad: clonePoints(prev.quad),
      warpControlPoints: clonePoints(prev.warpControlPoints),
      pivot: clonePoint(prev.pivot),
      modeLock: prev.modeLock,
      undoStack,
      redoStack,
    };
    sessionRef.current = nextSession;
    setSession(nextSession);
    applyPreview(nextSession);
    return true;
  }, [applyPreview]);

  const handleLocalRedo = useCallback((): boolean => {
    const current = sessionRef.current;
    if (!current || current.redoStack.length <= 0) return false;
    const redoStack = [...current.redoStack];
    const next = redoStack.pop();
    if (!next) return false;
    const undoStack = [...current.undoStack, next];
    const nextSession: TransformSessionState = {
      ...current,
      quad: clonePoints(next.quad),
      warpControlPoints: clonePoints(next.warpControlPoints),
      pivot: clonePoint(next.pivot),
      modeLock: next.modeLock,
      undoStack,
      redoStack,
    };
    sessionRef.current = nextSession;
    setSession(nextSession);
    applyPreview(nextSession);
    return true;
  }, [applyPreview]);

  const setModeLock = useCallback((mode: TransformMode) => {
    const current = sessionRef.current;
    if (!current) return;
    const nextSession: TransformSessionState = { ...current, modeLock: mode };
    sessionRef.current = nextSession;
    setSession(nextSession);
  }, []);

  const setLinkEnabled = useCallback((enabled: boolean) => {
    const current = sessionRef.current;
    if (!current) return;
    const nextSession: TransformSessionState = { ...current, linkEnabled: enabled };
    sessionRef.current = nextSession;
    setSession(nextSession);
  }, []);

  const updateProperties = useCallback(
    (next: { x?: number; y?: number; width?: number; height?: number; angleDeg?: number }) => {
      const current = sessionRef.current;
      if (!current) return;
      const currentBounds = computeQuadBounds(current.quad);
      const nextBounds = {
        x: next.x ?? currentBounds.x,
        y: next.y ?? currentBounds.y,
        width: Math.max(1, next.width ?? currentBounds.width),
        height: Math.max(1, next.height ?? currentBounds.height),
      };

      let nextQuad = scaleQuadFromBounds({
        quad: current.quad,
        nextBounds,
        preserveAspect: resolveAspectLocked(current.linkEnabled, false),
      });
      if (typeof next.angleDeg === 'number' && Number.isFinite(next.angleDeg)) {
        const currentDeg = (getTopEdgeAngleRadians(nextQuad) * 180) / Math.PI;
        const delta = ((next.angleDeg - currentDeg) * Math.PI) / 180;
        nextQuad = rotatePointsAroundPivot(nextQuad, current.pivot, delta);
      }
      applySnapshot(nextQuad, current.pivot, true);
    },
    [applySnapshot]
  );

  const handlePointerDown = useCallback(
    (
      point: TransformPoint,
      event: Pick<PointerEvent, 'pointerId' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>
    ): boolean => {
      const current = sessionRef.current;
      if (!current) return false;
      const hit = hitTestTransformOverlay({
        point,
        quad: current.quad,
        pivot: current.pivot,
        warpControlPoints: current.warpControlPoints,
        enableWarpPoints: current.modeLock === 'warp',
        scale,
      });
      if (hit.kind === 'none') return false;
      const mode = resolveGestureMode({
        modeLock: current.modeLock,
        handle: hit.kind,
        modifiers: {
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
          altKey: event.altKey,
          shiftKey: event.shiftKey,
        },
      });
      const drag: DragState = {
        pointerId: event.pointerId,
        handle: hit.kind,
        mode,
        startPoint: clonePoint(point),
        startQuad: clonePoints(current.quad),
        startWarpControlPoints: clonePoints(current.warpControlPoints),
        startPivot: clonePoint(current.pivot),
        shiftKey: event.shiftKey,
        altKey: event.altKey,
      };
      dragRef.current = drag;
      setDragState(drag);
      return true;
    },
    [scale]
  );

  const handlePointerMove = useCallback(
    (point: TransformPoint): void => {
      const current = sessionRef.current;
      const drag = dragRef.current;
      if (!current || !drag) return;
      const dx = point.x - drag.startPoint.x;
      const dy = point.y - drag.startPoint.y;

      if (drag.handle === 'pivot') {
        applySnapshot(drag.startQuad, point, false);
        return;
      }
      if (drag.handle === 'body') {
        applySnapshot(
          translatePoints(drag.startQuad, dx, dy),
          { x: drag.startPivot.x + dx, y: drag.startPivot.y + dy },
          false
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
        applySnapshot(
          rotatePointsAroundPivot(drag.startQuad, drag.startPivot, delta),
          drag.startPivot,
          false
        );
        return;
      }

      if (drag.mode === 'distort' && isCornerHandle(drag.handle)) {
        const cornerIndex = resolveCornerIndex(drag.handle);
        if (cornerIndex !== null && drag.startQuad[cornerIndex]) {
          const nextQuad = clonePoints(drag.startQuad);
          nextQuad[cornerIndex] = clonePoint(point);
          applySnapshot(nextQuad, drag.startPivot, false);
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
          applySnapshot(nextQuad, drag.startPivot, false);
        }
        return;
      }

      if (drag.mode === 'skew' && isEdgeHandle(drag.handle)) {
        const nextQuad = clonePoints(drag.startQuad);
        switch (drag.handle) {
          case 'edge-top':
            if (nextQuad[0] && nextQuad[1] && drag.startQuad[0] && drag.startQuad[1]) {
              nextQuad[0] = { x: drag.startQuad[0].x + dx, y: drag.startQuad[0].y };
              nextQuad[1] = { x: drag.startQuad[1].x + dx, y: drag.startQuad[1].y };
            }
            break;
          case 'edge-bottom':
            if (nextQuad[2] && nextQuad[3] && drag.startQuad[2] && drag.startQuad[3]) {
              nextQuad[2] = { x: drag.startQuad[2].x + dx, y: drag.startQuad[2].y };
              nextQuad[3] = { x: drag.startQuad[3].x + dx, y: drag.startQuad[3].y };
            }
            break;
          case 'edge-left':
            if (nextQuad[0] && nextQuad[3] && drag.startQuad[0] && drag.startQuad[3]) {
              nextQuad[0] = { x: drag.startQuad[0].x, y: drag.startQuad[0].y + dy };
              nextQuad[3] = { x: drag.startQuad[3].x, y: drag.startQuad[3].y + dy };
            }
            break;
          case 'edge-right':
            if (nextQuad[1] && nextQuad[2] && drag.startQuad[1] && drag.startQuad[2]) {
              nextQuad[1] = { x: drag.startQuad[1].x, y: drag.startQuad[1].y + dy };
              nextQuad[2] = { x: drag.startQuad[2].x, y: drag.startQuad[2].y + dy };
            }
            break;
        }
        applySnapshot(nextQuad, drag.startPivot, false);
        return;
      }

      if (isWarpHandle(drag.handle) && current.modeLock === 'warp') {
        const rawIndex = Number.parseInt(drag.handle.slice(5), 10);
        if (
          Number.isInteger(rawIndex) &&
          rawIndex >= 0 &&
          rawIndex < drag.startWarpControlPoints.length
        ) {
          const nextWarp = clonePoints(drag.startWarpControlPoints);
          nextWarp[rawIndex] = clonePoint(point);
          const nextQuad = clonePoints(drag.startQuad);
          const warpCornerToQuadIndex = new Map<number, number>([
            [0, 0],
            [3, 1],
            [15, 2],
            [12, 3],
          ]);
          const mappedCorner = warpCornerToQuadIndex.get(rawIndex);
          if (mappedCorner !== undefined) {
            nextQuad[mappedCorner] = clonePoint(point);
          }
          applySnapshot(nextQuad, drag.startPivot, false, nextWarp);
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
        if (
          drag.handle === 'corner-tl' ||
          drag.handle === 'corner-bl' ||
          drag.handle === 'edge-left'
        ) {
          nextBounds.x = drag.altKey
            ? centerX - Math.abs(point.x - centerX)
            : Math.min(point.x, right - 1);
          nextBounds.width = drag.altKey ? Math.abs(point.x - centerX) * 2 : right - nextBounds.x;
        }
        if (
          drag.handle === 'corner-tr' ||
          drag.handle === 'corner-br' ||
          drag.handle === 'edge-right'
        ) {
          nextBounds.width = drag.altKey
            ? Math.abs(point.x - centerX) * 2
            : Math.max(1, point.x - baseBounds.x);
          if (drag.altKey) {
            nextBounds.x = centerX - nextBounds.width / 2;
          }
        }
        if (
          drag.handle === 'corner-tl' ||
          drag.handle === 'corner-tr' ||
          drag.handle === 'edge-top'
        ) {
          nextBounds.y = drag.altKey
            ? centerY - Math.abs(point.y - centerY)
            : Math.min(point.y, bottom - 1);
          nextBounds.height = drag.altKey ? Math.abs(point.y - centerY) * 2 : bottom - nextBounds.y;
        }
        if (
          drag.handle === 'corner-bl' ||
          drag.handle === 'corner-br' ||
          drag.handle === 'edge-bottom'
        ) {
          nextBounds.height = drag.altKey
            ? Math.abs(point.y - centerY) * 2
            : Math.max(1, point.y - baseBounds.y);
          if (drag.altKey) {
            nextBounds.y = centerY - nextBounds.height / 2;
          }
        }

        const scaled = scaleQuadFromBounds({
          quad: drag.startQuad,
          nextBounds,
          preserveAspect: resolveAspectLocked(current.linkEnabled, drag.shiftKey),
        });
        applySnapshot(scaled, drag.startPivot, false);
      }
    },
    [applySnapshot]
  );

  const handlePointerUp = useCallback(
    (pointerId: number): void => {
      const current = sessionRef.current;
      const drag = dragRef.current;
      if (!current || !drag || drag.pointerId !== pointerId) return;
      dragRef.current = null;
      setDragState(null);
      applySnapshot(current.quad, current.pivot, true, current.warpControlPoints);
    },
    [applySnapshot]
  );

  const handleDoubleClick = useCallback(() => {
    if (!sessionRef.current) return;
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
      if (event.code === 'Escape') {
        event.preventDefault();
        cancelSession({ restorePreviousTool: true });
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [cancelSession, commitSession, session]);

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
      restoreSource();
      clearSession();
    };
  }, [clearSession, restoreSource]);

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

  return {
    isActive: !!session,
    session,
    dragState,
    displayBounds,
    displayAngleDeg,
    canLocalUndo,
    canLocalRedo,
    openSession,
    commitSession,
    cancelSession,
    setModeLock,
    setLinkEnabled,
    updateProperties,
    handleLocalUndo,
    handleLocalRedo,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handleDoubleClick,
  };
}
