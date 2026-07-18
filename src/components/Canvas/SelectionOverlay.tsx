import { useRef, useEffect, useState, useMemo, useCallback } from 'react';
import { useSelectionStore, type SelectionPoint } from '@/stores/selection';
import { useSelectionMovePreviewStore } from '@/stores/selectionMovePreview';
import { useSettingsStore } from '@/stores/settings';
import { useToolStore } from '@/stores/tool';
import { normalizeHex } from '@/utils/colorUtils';
import {
  getMarchingAntsLod,
  selectMarchingAntsLodId,
  type MarchingAntsLodId,
  type MarchingAntsOutline,
} from '@/utils/marchingAntsLod';
import {
  projectSkysphereDocToImagePlane,
  type SkyspherePreviewAngles,
} from './canvasUi/skysphereProjection';

interface SelectionOverlayProps {
  scale: number;
  offsetX: number;
  offsetY: number;
  latchedFillPreview?: SelectionOverlayLatchedFillPreview | null;
  hideExistingPaths?: boolean;
  skysphereProjection?: SelectionOverlaySkysphereProjection | null;
}

export interface SelectionOverlayLatchedFillPreview {
  path: SelectionPoint[];
  color: string;
  startedAt: number;
}

interface SelectionOverlaySkysphereProjection {
  angles: SkyspherePreviewAngles;
  documentWidth: number;
  documentHeight: number;
  surfaceWidth?: number;
  surfaceHeight?: number;
}

interface RenderableSelectionPath {
  points: SelectionPoint[];
  closePath: boolean;
}

/** Marching ants advance 9 document px/s (legacy 0.15 per 60Hz frame). */
const MARCHING_ANTS_DOC_PX_PER_SECOND = 9;
const MARCHING_ANTS_DASH_PERIOD = 8;
/** Animation gate: canvas interaction wins over dash phase continuity. */
const MARCHING_ANTS_FRAME_MS = 1000 / 15;

/**
 * Machine-readable overlay diagnostics for benchmarks and tests. Updated on
 * every draw; no logging noise in production.
 */
export const selectionOverlayDiag = {
  drawMs: 0,
  draws: 0,
  lodId: null as MarchingAntsLodId | null,
  contourCount: 0,
  pointCount: 0,
  pathBuilds: 0,
};

export function resetSelectionOverlayDiag(): void {
  selectionOverlayDiag.drawMs = 0;
  selectionOverlayDiag.draws = 0;
  selectionOverlayDiag.lodId = null;
  selectionOverlayDiag.contourCount = 0;
  selectionOverlayDiag.pointCount = 0;
  selectionOverlayDiag.pathBuilds = 0;
}

function toRgbaWithAlpha(hexColor: string, alpha: number): string {
  const normalized = normalizeHex(hexColor);
  if (!/^[0-9a-fA-F]{6}$/.test(normalized)) {
    return `rgba(0, 0, 0, ${alpha})`;
  }
  const r = Number.parseInt(normalized.slice(0, 2), 16);
  const g = Number.parseInt(normalized.slice(2, 4), 16);
  const b = Number.parseInt(normalized.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function clampFillOpacity(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(0, Math.min(1, value));
}

function projectSelectionPathToSkysphereImagePlane(
  selectionPath: SelectionPoint[][],
  projection: SelectionOverlaySkysphereProjection
): RenderableSelectionPath[] {
  const surfaceWidth = projection.surfaceWidth ?? projection.documentWidth;
  const surfaceHeight = projection.surfaceHeight ?? projection.documentHeight;
  const maxSegmentLength = Math.max(surfaceWidth, surfaceHeight) * 0.5;
  const projectedPaths: RenderableSelectionPath[] = [];

  const pushSegment = (points: SelectionPoint[], closePath: boolean): void => {
    if (points.length >= 2) {
      projectedPaths.push({ points, closePath });
    }
  };

  for (const path of selectionPath) {
    let segment: SelectionPoint[] = [];
    let canCloseSegment = path.length > 0;

    const flushOpenSegment = (): void => {
      pushSegment(segment, false);
      segment = [];
      canCloseSegment = false;
    };

    for (const point of path) {
      const projected = projectSkysphereDocToImagePlane({
        x: point.x,
        y: point.y,
        angles: projection.angles,
        documentWidth: projection.documentWidth,
        documentHeight: projection.documentHeight,
        surfaceWidth,
        surfaceHeight,
      });

      if (!projected.visible || !Number.isFinite(projected.x) || !Number.isFinite(projected.y)) {
        flushOpenSegment();
        continue;
      }

      const projectedPoint: SelectionPoint = {
        x: projected.x,
        y: projected.y,
        type: point.type,
      };
      const previousPoint = segment[segment.length - 1];
      if (
        previousPoint &&
        Math.hypot(projectedPoint.x - previousPoint.x, projectedPoint.y - previousPoint.y) >
          maxSegmentLength
      ) {
        flushOpenSegment();
      }
      segment.push(projectedPoint);
    }

    const firstPoint = segment[0];
    const lastPoint = segment[segment.length - 1];
    const closePath =
      canCloseSegment &&
      !!firstPoint &&
      !!lastPoint &&
      Math.hypot(firstPoint.x - lastPoint.x, firstPoint.y - lastPoint.y) <= maxSegmentLength;
    pushSegment(segment, closePath);
  }

  return projectedPaths;
}

interface AntsPathCache {
  source: RenderableSelectionPath[] | null;
  path2d: Path2D | null;
}

function buildAntsPath2D(paths: RenderableSelectionPath[]): Path2D | null {
  if (typeof Path2D === 'undefined') return null;
  const path2d = new Path2D();
  for (const path of paths) {
    if (path.points.length < 2) continue;
    const first = path.points[0];
    if (!first) continue;
    path2d.moveTo(first.x, first.y);
    for (let i = 1; i < path.points.length; i += 1) {
      const point = path.points[i];
      if (point) path2d.lineTo(point.x, point.y);
    }
    if (path.closePath) path2d.closePath();
  }
  return path2d;
}

function replayAntsPath(ctx: CanvasRenderingContext2D, paths: RenderableSelectionPath[]): void {
  ctx.beginPath();
  for (const path of paths) {
    if (path.points.length < 2) continue;
    const first = path.points[0];
    if (!first) continue;
    ctx.moveTo(first.x, first.y);
    for (let i = 1; i < path.points.length; i += 1) {
      const point = path.points[i];
      if (point) ctx.lineTo(point.x, point.y);
    }
    if (path.closePath) ctx.closePath();
  }
}

/**
 * Overlay canvas for rendering marching ants selection border.
 * Separated from main canvas to avoid redrawing the entire canvas on each animation frame.
 *
 * Rendering model: the combined ants outline is cached as a Path2D per
 * (contours, LOD) pair; animation frames only advance lineDashOffset at a
 * gated 15 FPS and never touch the Zustand store or rebuild contours. Pan,
 * zoom and move previews are pure context transforms.
 */
export function SelectionOverlay({
  scale,
  offsetX,
  offsetY,
  latchedFillPreview = null,
  hideExistingPaths = false,
  skysphereProjection = null,
}: SelectionOverlayProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [canvasSize, setCanvasSize] = useState({ width: 1920, height: 1080 });
  const selectionAutoFillEnabled = useSettingsStore((s) => s.general.selectionAutoFillEnabled);
  const selectionAutoFillOpacity = useSettingsStore((s) => s.general.selectionAutoFillOpacity);
  const brushColor = useToolStore((s) => s.brushColor);
  const movePreviewOffsetX = useSelectionMovePreviewStore((s) => s.offsetX);
  const movePreviewOffsetY = useSelectionMovePreviewStore((s) => s.offsetY);
  const hasSelection = useSelectionStore((s) => s.hasSelection);
  const selectionPath = useSelectionStore((s) => s.selectionPath);
  const marchingAntsOutline = useSelectionStore((s) => s.marchingAntsOutline);
  const moveOffset = useSelectionStore((s) => s.moveOffset);
  const creationPoints = useSelectionStore((s) => s.creationPoints);
  const previewPoint = useSelectionStore((s) => s.previewPoint);
  const isCreating = useSelectionStore((s) => s.isCreating);
  const showMarchingAnts = useSelectionStore((s) => s.showMarchingAnts);

  // LOD pick with hysteresis. Reset whenever a new outline arrives so the
  // pick restarts from neutral for the new geometry epoch.
  const lodPickRef = useRef<{ outline: MarchingAntsOutline | null; id: MarchingAntsLodId | null }>({
    outline: null,
    id: null,
  });
  if (lodPickRef.current.outline !== marchingAntsOutline) {
    lodPickRef.current = { outline: marchingAntsOutline, id: null };
  }
  const activeLodId = marchingAntsOutline
    ? selectMarchingAntsLodId(scale, lodPickRef.current.id)
    : null;
  lodPickRef.current.id = activeLodId;

  // Display contours: the semantic vector path for user-created selections,
  // otherwise the active display LOD. Display data only — never re-rasterized.
  const lodContours = useMemo(() => {
    if (!marchingAntsOutline || !activeLodId) return null;
    return getMarchingAntsLod(marchingAntsOutline, activeLodId)?.contours ?? null;
  }, [marchingAntsOutline, activeLodId]);
  const displayContours = selectionPath.length > 0 ? selectionPath : lodContours;

  // Prepare paths for existing selection (Marching Ants)
  const existingPaths = useMemo<RenderableSelectionPath[]>(() => {
    if (!hasSelection || !showMarchingAnts || !displayContours || displayContours.length === 0) {
      return [];
    }
    if (skysphereProjection) {
      // LOD is picked before projection so projection cost follows the
      // display budget, not the raw contour complexity.
      return projectSelectionPathToSkysphereImagePlane(displayContours, skysphereProjection);
    }
    if (hideExistingPaths) return [];
    return displayContours.map((points) => ({ points, closePath: true }));
  }, [hasSelection, hideExistingPaths, displayContours, showMarchingAnts, skysphereProjection]);

  // Prepare path for current creation (Solid Line)
  const creatingPath = useMemo(() => {
    if (!isCreating) return null;
    return previewPoint ? [...creationPoints, previewPoint] : [...creationPoints];
  }, [isCreating, creationPoints, previewPoint]);
  const latchedPath = useMemo(() => {
    if (!latchedFillPreview) return null;
    if (latchedFillPreview.path.length < 3) return null;
    return latchedFillPreview.path;
  }, [latchedFillPreview]);
  const previewAlpha = clampFillOpacity(selectionAutoFillOpacity);
  const creationFillStyle = useMemo(
    () => toRgbaWithAlpha(brushColor, previewAlpha),
    [brushColor, previewAlpha]
  );
  const latchedFillStyle = useMemo(
    () => toRgbaWithAlpha(latchedFillPreview?.color ?? brushColor, previewAlpha),
    [brushColor, latchedFillPreview?.color, previewAlpha]
  );

  const shouldRender =
    existingPaths.length > 0 ||
    (creatingPath && creatingPath.length >= 2) ||
    (latchedPath && latchedPath.length >= 3);

  const pathCacheRef = useRef<AntsPathCache>({ source: null, path2d: null });
  const lastAntsFrameAtRef = useRef(0);

  const draw = useCallback(() => {
    const startedAt = performance.now();
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;

    // Clear canvas
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    if (!shouldRender) {
      selectionOverlayDiag.drawMs = performance.now() - startedAt;
      selectionOverlayDiag.draws += 1;
      selectionOverlayDiag.contourCount = 0;
      selectionOverlayDiag.pointCount = 0;
      return;
    }

    // Save context state
    ctx.save();

    // Apply viewport transform
    const dpr = window.devicePixelRatio || 1;
    ctx.scale(dpr, dpr);
    ctx.translate(offsetX, offsetY);
    ctx.scale(scale, scale);

    // 1. Render latched fill preview so marching ants remain above the fill.
    if (latchedPath && selectionAutoFillEnabled) {
      const first = latchedPath[0];
      if (first) {
        ctx.beginPath();
        ctx.moveTo(first.x, first.y);
        for (let i = 1; i < latchedPath.length; i++) {
          const point = latchedPath[i];
          if (point) ctx.lineTo(point.x, point.y);
        }
        ctx.closePath();
        ctx.fillStyle = latchedFillStyle;
        ctx.fill();
      }
    }

    // 2. Render creation fill preview.
    if (creatingPath && creatingPath.length >= 2) {
      const first = creatingPath[0];
      if (first) {
        if (selectionAutoFillEnabled && creatingPath.length >= 3) {
          ctx.beginPath();
          ctx.moveTo(first.x, first.y);
          for (let i = 1; i < creatingPath.length; i++) {
            const pt = creatingPath[i];
            if (pt) ctx.lineTo(pt.x, pt.y);
          }
          ctx.closePath();
          ctx.fillStyle = creationFillStyle;
          ctx.fill();
        }
      }
    }

    // 3. Render existing selection border above fill previews. The combined
    // outline is cached as a Path2D; animation only shifts lineDashOffset.
    if (existingPaths.length > 0) {
      ctx.save();
      ctx.translate(
        movePreviewOffsetX + (moveOffset?.x ?? 0),
        movePreviewOffsetY + (moveOffset?.y ?? 0)
      );

      if (pathCacheRef.current.source !== existingPaths) {
        pathCacheRef.current = { source: existingPaths, path2d: buildAntsPath2D(existingPaths) };
        selectionOverlayDiag.pathBuilds += 1;
      }
      const cachedPath = pathCacheRef.current.path2d;
      const phase =
        ((performance.now() * MARCHING_ANTS_DOC_PX_PER_SECOND) / 1000) % MARCHING_ANTS_DASH_PERIOD;

      ctx.setLineDash([4 / scale, 4 / scale]);
      ctx.lineWidth = 1 / scale;
      if (cachedPath) {
        ctx.lineDashOffset = 0;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
        ctx.stroke(cachedPath);
        ctx.lineDashOffset = -phase / scale;
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.9)';
        ctx.stroke(cachedPath);
      } else {
        // jsdom / environments without Path2D: replay contours directly.
        replayAntsPath(ctx, existingPaths);
        ctx.lineDashOffset = 0;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
        ctx.stroke();
        ctx.lineDashOffset = -phase / scale;
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.9)';
        ctx.stroke();
      }
      ctx.restore();
    }

    // 4. Render creation path outline on top.
    if (creatingPath && creatingPath.length >= 2) {
      const first = creatingPath[0];
      if (first) {
        ctx.beginPath();
        ctx.moveTo(first.x, first.y);
        for (let i = 1; i < creatingPath.length; i++) {
          const pt = creatingPath[i];
          if (pt) ctx.lineTo(pt.x, pt.y);
        }
      }

      ctx.setLineDash([]);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.8)';
      ctx.lineWidth = 2 / scale;
      ctx.stroke();

      ctx.strokeStyle = 'rgba(0, 0, 0, 0.8)';
      ctx.lineWidth = 1 / scale;
      ctx.stroke();
    }

    // Restore context state
    ctx.restore();

    selectionOverlayDiag.drawMs = performance.now() - startedAt;
    selectionOverlayDiag.draws += 1;
    selectionOverlayDiag.lodId = activeLodId;
    selectionOverlayDiag.contourCount = existingPaths.length;
    selectionOverlayDiag.pointCount = existingPaths.reduce(
      (sum, path) => sum + path.points.length,
      0
    );
  }, [
    shouldRender,
    existingPaths,
    creatingPath,
    latchedPath,
    latchedFillStyle,
    creationFillStyle,
    selectionAutoFillEnabled,
    scale,
    offsetX,
    offsetY,
    movePreviewOffsetX,
    movePreviewOffsetY,
    moveOffset,
    activeLodId,
  ]);

  // Track container size with ResizeObserver to match canvas buffer to display size
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const updateSize = () => {
      // Use the canvas element's actual display size (set by CSS 100%)
      const rect = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const width = Math.round(rect.width * dpr);
      const height = Math.round(rect.height * dpr);
      if (width > 0 && height > 0) {
        setCanvasSize({ width, height });
      }
    };

    // Initial size
    updateSize();

    // Observe size changes
    const resizeObserver = new ResizeObserver(updateSize);
    resizeObserver.observe(canvas);

    return () => resizeObserver.disconnect();
  }, []);

  // Redraw whenever any draw input changes (state, transform, preview) and
  // after canvas buffer resizes (the buffer is cleared by the resize itself).
  useEffect(() => {
    draw();
  }, [draw, canvasSize]);

  // Marching ants animation loop: rAF is only the scheduler; drawing happens
  // at most once per 66.7ms time bucket and the dash phase follows real
  // elapsed time, so 60/120Hz displays animate identically at ~15 FPS.
  // Pauses while the page is hidden.
  const antsAnimating = existingPaths.length > 0;
  useEffect(() => {
    if (!antsAnimating) return;

    let rafId = 0;
    const tick = () => {
      rafId = requestAnimationFrame(tick);
      if (document.hidden) return;
      const now = performance.now();
      const bucket = Math.floor(now / MARCHING_ANTS_FRAME_MS);
      if (bucket === lastAntsFrameAtRef.current) return;
      lastAntsFrameAtRef.current = bucket;
      draw();
    };
    rafId = requestAnimationFrame(tick);

    const onVisibilityChange = () => {
      if (!document.hidden) {
        // Resume immediately; the phase is time-based so it never jumps.
        lastAntsFrameAtRef.current = -1;
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      cancelAnimationFrame(rafId);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [antsAnimating, draw, canvasSize]);

  return (
    <canvas
      ref={canvasRef}
      width={canvasSize.width}
      height={canvasSize.height}
      className="selection-overlay"
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        width: '100%',
        height: '100%',
        pointerEvents: 'none',
        zIndex: 10,
      }}
    />
  );
}
