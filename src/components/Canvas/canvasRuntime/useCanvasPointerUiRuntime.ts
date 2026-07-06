import { useCallback, useEffect, type MutableRefObject, type RefObject } from 'react';
import type React from 'react';
import { useCanvasTouchGestures } from '../useCanvasTouchGestures';
import { useCanvasUiInteractions } from '../canvasUi/useCanvasUiInteractions';
import type { TemporaryLassoPointerHandlers } from '../selectionHandlerTypes';

interface FreeTransformUiModel {
  isActive: boolean;
  rotateByDegrees: (degrees: number) => void;
  flipHorizontal: () => void;
  flipVertical: () => void;
  handleDoubleClick: () => void;
}

interface UseCanvasPointerUiRuntimeParams {
  containerRef: RefObject<HTMLDivElement | null>;
  pan: (deltaX: number, deltaY: number) => void;
  setScale: (scale: number, centerX?: number, centerY?: number) => void;
  rawPointerIngressHandlerRef: MutableRefObject<((events: PointerEvent[]) => void) | null>;
  handleRawPointerIngressEvents: (events: PointerEvent[]) => void;
  cancelGradientSession: () => void;
  freeTransform: FreeTransformUiModel;
  isBrushQuickPanelTool: boolean;
  isSelectionContextMenuTool: boolean;
  canOrbitSkysphere: boolean;
  handlePointerDown: React.PointerEventHandler<HTMLDivElement>;
  handlePointerMove: React.PointerEventHandler<HTMLDivElement>;
  handlePointerUp: React.PointerEventHandler<HTMLDivElement>;
  handlePointerCancel: React.PointerEventHandler<HTMLDivElement>;
}

export function useCanvasPointerUiRuntime({
  containerRef,
  pan,
  setScale,
  rawPointerIngressHandlerRef,
  handleRawPointerIngressEvents,
  cancelGradientSession,
  freeTransform,
  isBrushQuickPanelTool,
  isSelectionContextMenuTool,
  canOrbitSkysphere,
  resolveTemporaryLassoMode,
  eventToCanvasPoint,
  beginTemporaryLasso,
  moveTemporaryLasso,
  endTemporaryLasso,
  cancelTemporaryLasso,
  handlePointerDown,
  handlePointerMove,
  handlePointerUp,
  handlePointerCancel,
}: UseCanvasPointerUiRuntimeParams & TemporaryLassoPointerHandlers) {
  const cancelMainTouchPointerSession = useCallback(
    (touch: { pointerId: number; clientX: number; clientY: number }) => {
      handlePointerCancel({
        nativeEvent: {
          pointerId: touch.pointerId,
          pointerType: 'touch',
          clientX: touch.clientX,
          clientY: touch.clientY,
          screenX: touch.clientX,
          screenY: touch.clientY,
          pressure: 0,
          tiltX: 0,
          tiltY: 0,
          twist: 0,
          button: 0,
          buttons: 0,
          isPrimary: false,
          isTrusted: true,
          type: 'pointercancel',
          getCoalescedEvents: () => [],
        } as unknown as PointerEvent,
      } as React.PointerEvent<HTMLDivElement>);
    },
    [handlePointerCancel]
  );

  const {
    handlePointerDown: handleTouchGesturePointerDown,
    handlePointerMove: handleTouchGesturePointerMove,
    handlePointerUp: handleTouchGesturePointerUp,
    handlePointerCancel: handleTouchGesturePointerCancel,
    handleLostPointerCapture: handleTouchGestureLostPointerCapture,
  } = useCanvasTouchGestures({
    containerRef,
    pan,
    setScale,
    cancelMainPointerSession: cancelMainTouchPointerSession,
  });

  useEffect(() => {
    rawPointerIngressHandlerRef.current = handleRawPointerIngressEvents;
    return () => {
      rawPointerIngressHandlerRef.current = null;
    };
  }, [handleRawPointerIngressEvents, rawPointerIngressHandlerRef]);

  useEffect(() => {
    return () => {
      cancelGradientSession();
    };
  }, [cancelGradientSession]);

  return useCanvasUiInteractions({
    freeTransform,
    isBrushQuickPanelTool,
    isSelectionContextMenuTool,
    canOrbitSkysphere,
    resolveTemporaryLassoMode,
    eventToCanvasPoint,
    beginTemporaryLasso,
    moveTemporaryLasso,
    endTemporaryLasso,
    cancelTemporaryLasso,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
    handleTouchGesturePointerDown,
    handleTouchGesturePointerMove,
    handleTouchGesturePointerUp,
    handleTouchGesturePointerCancel,
    handleTouchGestureLostPointerCapture,
  });
}
