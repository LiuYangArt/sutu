import { useCallback, useRef, type MutableRefObject } from 'react';
import { useDocumentStore } from '@/stores/document';
import { useViewportStore } from '@/stores/viewport';
import type { ToolType } from '@/stores/tool';
import {
  projectClientPointToSkysphereDoc,
  projectClientPointToSkysphereImagePlane,
} from '../canvasUi/skysphereProjection';
import { isStrokeTool, pointerEventToCanvasPoint } from './pointerEventUtils';

type EventToCanvasPoint = (
  canvas: HTMLCanvasElement,
  event: Pick<PointerEvent, 'clientX' | 'clientY'>,
  rect?: DOMRect
) => { x: number; y: number };

type StrokeSurfaceMode = 'plane' | 'skysphere3d';
function isSkysphereSurfaceTool(tool: ToolType): boolean {
  return (
    isStrokeTool(tool) ||
    tool === 'eyedropper' ||
    tool === 'select' ||
    tool === 'lasso' ||
    tool === 'texture-lasso'
  );
}

interface UseSkysphereEventToCanvasPointParams {
  currentTool: ToolType;
  width: number;
  height: number;
  isDrawingRef: MutableRefObject<boolean>;
}

export function useSkysphereEventToCanvasPoint({
  currentTool,
  width,
  height,
  isDrawingRef,
}: UseSkysphereEventToCanvasPointParams): {
  eventToCanvasPoint: EventToCanvasPoint;
  hoverEventToCanvasPoint: EventToCanvasPoint;
  lockStrokeSurfaceMode: () => void;
  resetSkysphereUnwrap: () => void;
} {
  const documentKind = useDocumentStore((s) => s.metadata.documentKind);
  const skysphereViewMode = useViewportStore((s) => s.skysphereViewMode);
  const surfaceModeRef = useRef<StrokeSurfaceMode>('plane');

  const resolveCurrentSurfaceMode = useCallback((): StrokeSurfaceMode => {
    return documentKind === 'skysphere' &&
      skysphereViewMode === 'sphere' &&
      isSkysphereSurfaceTool(currentTool)
      ? 'skysphere3d'
      : 'plane';
  }, [currentTool, documentKind, skysphereViewMode]);

  const lockStrokeSurfaceMode = useCallback(() => {
    surfaceModeRef.current = resolveCurrentSurfaceMode();
  }, [resolveCurrentSurfaceMode]);

  const resetSkysphereUnwrap = useCallback(() => {
    // Kept for the input-session lifecycle; B2 no longer unwraps doc-space x.
  }, []);

  const projectEvent = useCallback(
    (
      canvas: HTMLCanvasElement,
      event: Pick<PointerEvent, 'clientX' | 'clientY'>,
      rect: DOMRect | undefined,
      lockOnProjection: boolean
    ) => {
      const mode = isDrawingRef.current ? surfaceModeRef.current : resolveCurrentSurfaceMode();
      if (mode !== 'skysphere3d') {
        return null;
      }
      if (lockOnProjection) {
        surfaceModeRef.current = 'skysphere3d';
      }
      const resolvedRect = rect ?? canvas.getBoundingClientRect();
      const sharedProjectionParams = {
        rect: resolvedRect,
        clientX: event.clientX,
        clientY: event.clientY,
      };
      const projected =
        currentTool === 'eyedropper'
          ? projectClientPointToSkysphereDoc({
              ...sharedProjectionParams,
              angles: useViewportStore.getState().skysphereCamera,
              documentWidth: width,
              documentHeight: height,
            })
          : projectClientPointToSkysphereImagePlane({
              ...sharedProjectionParams,
              surfaceWidth: width,
              surfaceHeight: height,
            });
      if (!projected) {
        throw new Error('[useSkysphereEventToCanvasPoint] Failed to project pointer onto sphere');
      }
      return projected;
    },
    [currentTool, height, isDrawingRef, resolveCurrentSurfaceMode, width]
  );

  const eventToCanvasPoint = useCallback<EventToCanvasPoint>(
    (canvas, event, rect) => {
      const projected = projectEvent(canvas, event, rect, true);
      if (!projected) {
        return pointerEventToCanvasPoint(canvas, event, rect);
      }
      return {
        x: projected.x,
        y: projected.y,
      };
    },
    [projectEvent]
  );

  const hoverEventToCanvasPoint = useCallback<EventToCanvasPoint>(
    (canvas, event, rect) => {
      const projected = projectEvent(canvas, event, rect, false);
      if (!projected) {
        return pointerEventToCanvasPoint(canvas, event, rect);
      }
      return { x: projected.x, y: projected.y };
    },
    [projectEvent]
  );

  return {
    eventToCanvasPoint,
    hoverEventToCanvasPoint,
    lockStrokeSurfaceMode,
    resetSkysphereUnwrap,
  };
}
