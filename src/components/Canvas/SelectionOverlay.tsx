import { useRef, useEffect, useState, useMemo } from 'react';
import { useSelectionStore, type SelectionPoint } from '@/stores/selection';
import { useSelectionMovePreviewStore } from '@/stores/selectionMovePreview';
import { useSettingsStore } from '@/stores/settings';
import { useToolStore } from '@/stores/tool';
import { normalizeHex } from '@/utils/colorUtils';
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

/**
 * Overlay canvas for rendering marching ants selection border.
 * Separated from main canvas to avoid redrawing the entire canvas on each animation frame.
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
  const {
    hasSelection,
    selectionPath,
    creationPoints,
    previewPoint,
    isCreating,
    marchingAntsOffset,
    showMarchingAnts,
    updateMarchingAnts,
  } = useSelectionStore();

  // Prepare paths for existing selection (Marching Ants)
  const existingPaths = useMemo(() => {
    if (!hasSelection || !showMarchingAnts) return [];
    if (skysphereProjection) {
      return projectSelectionPathToSkysphereImagePlane(selectionPath, skysphereProjection);
    }
    if (hideExistingPaths) return [];
    return selectionPath.map((points) => ({ points, closePath: true }));
  }, [hasSelection, hideExistingPaths, selectionPath, showMarchingAnts, skysphereProjection]);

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

  // Marching ants animation loop
  useEffect(() => {
    if (!shouldRender) return;

    let rafId: number;
    const animate = () => {
      updateMarchingAnts();
      rafId = requestAnimationFrame(animate);
    };
    rafId = requestAnimationFrame(animate);

    return () => cancelAnimationFrame(rafId);
  }, [shouldRender, updateMarchingAnts]);

  // Render
  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;

    // Clear canvas
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    if (!shouldRender) return;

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

    // 3. Render existing selection border above fill previews.
    if (existingPaths.length > 0) {
      ctx.save();
      ctx.translate(movePreviewOffsetX, movePreviewOffsetY);
      ctx.beginPath();
      for (const path of existingPaths) {
        if (path.points.length < 2) continue;
        const first = path.points[0];
        if (first) {
          ctx.moveTo(first.x, first.y);
          for (let i = 1; i < path.points.length; i++) {
            const pt = path.points[i];
            if (pt) ctx.lineTo(pt.x, pt.y);
          }
          if (path.closePath) {
            ctx.closePath();
          }
        }
      }

      ctx.setLineDash([4 / scale, 4 / scale]);
      ctx.lineDashOffset = 0;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
      ctx.lineWidth = 1 / scale;
      ctx.stroke();

      ctx.lineDashOffset = -marchingAntsOffset / scale;
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.9)';
      ctx.stroke();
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
  }, [
    existingPaths,
    creatingPath,
    shouldRender,
    marchingAntsOffset,
    scale,
    offsetX,
    offsetY,
    selectionAutoFillEnabled,
    selectionAutoFillOpacity,
    creationFillStyle,
    latchedPath,
    latchedFillStyle,
    canvasSize,
    movePreviewOffsetX,
    movePreviewOffsetY,
  ]);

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
