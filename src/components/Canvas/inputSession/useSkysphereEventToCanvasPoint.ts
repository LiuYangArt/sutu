import { useCallback, useRef, type MutableRefObject } from 'react';
import { useDocumentStore } from '@/stores/document';
import { useViewportStore } from '@/stores/viewport';
import type { ToolType } from '@/stores/tool';
import {
  createSkysphereUnwrapState,
  projectClientPointToSkysphereDoc,
  unwrapSkysphereProjectedX,
  type SkysphereUnwrapState,
} from '../canvasUi/skysphereProjection';
import { isStrokeTool, pointerEventToCanvasPoint } from './pointerEventUtils';

type EventToCanvasPoint = (
  canvas: HTMLCanvasElement,
  event: Pick<PointerEvent, 'clientX' | 'clientY'>,
  rect?: DOMRect
) => { x: number; y: number };

type StrokeSurfaceMode = 'plane' | 'skysphere3d';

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
  const skysphereCamera = useViewportStore((s) => s.skysphereCamera);
  const unwrapStateRef = useRef<SkysphereUnwrapState>(createSkysphereUnwrapState());
  const surfaceModeRef = useRef<StrokeSurfaceMode>('plane');

  const resolveCurrentSurfaceMode = useCallback((): StrokeSurfaceMode => {
    return documentKind === 'skysphere' &&
      skysphereViewMode === 'sphere' &&
      isStrokeTool(currentTool)
      ? 'skysphere3d'
      : 'plane';
  }, [currentTool, documentKind, skysphereViewMode]);

  const lockStrokeSurfaceMode = useCallback(() => {
    surfaceModeRef.current = resolveCurrentSurfaceMode();
  }, [resolveCurrentSurfaceMode]);

  const resetSkysphereUnwrap = useCallback(() => {
    unwrapStateRef.current = createSkysphereUnwrapState();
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
      const projected = projectClientPointToSkysphereDoc({
        rect: rect ?? canvas.getBoundingClientRect(),
        clientX: event.clientX,
        clientY: event.clientY,
        angles: skysphereCamera,
        documentWidth: width,
        documentHeight: height,
      });
      if (!projected) {
        throw new Error('[useSkysphereEventToCanvasPoint] Failed to project pointer onto sphere');
      }
      return projected;
    },
    [height, isDrawingRef, resolveCurrentSurfaceMode, skysphereCamera, width]
  );

  const eventToCanvasPoint = useCallback<EventToCanvasPoint>(
    (canvas, event, rect) => {
      const projected = projectEvent(canvas, event, rect, true);
      if (!projected) {
        return pointerEventToCanvasPoint(canvas, event, rect);
      }
      return {
        x: unwrapSkysphereProjectedX({ u: projected.u, width, state: unwrapStateRef.current }),
        y: projected.y,
      };
    },
    [projectEvent, width]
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
