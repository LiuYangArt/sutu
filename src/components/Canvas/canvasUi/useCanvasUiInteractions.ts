import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  dispatchGlobalContextMenuOpened,
  subscribeGlobalContextMenuOpened,
} from '@/utils/contextMenuBus';
import {
  executeResolvedPointerShortcut,
  resolvePointerShortcutGestures,
  type ResolvedPointerShortcut,
} from '@/commands/runtime';
import {
  getPointerClickDragAdapter,
  registerPointerClickDragAdapter,
} from '@/commands/pointerDragAdapters';
import { PointerShortcutGestureSession } from '@/shortcuts/pointerGestureSession';
import { useShortcutStore } from '@/shortcuts/store';
import {
  createBrushParameterAdjustAdapter,
  createSkysphereOrbitAdapter,
} from './pointerGestureSession';
import {
  SELECTION_CONTEXT_MENU_PADDING,
  SELECTION_CONTEXT_MENU_TOTAL_HEIGHT,
  SELECTION_CONTEXT_MENU_WIDTH,
  TRANSFORM_CONTEXT_MENU_PADDING,
  TRANSFORM_CONTEXT_MENU_TOTAL_HEIGHT,
  TRANSFORM_CONTEXT_MENU_WIDTH,
  type TransformContextMenuActionId,
} from './contextMenuConfig';

interface MenuState {
  open: boolean;
  x: number;
  y: number;
}

interface FreeTransformUiModel {
  isActive: boolean;
  rotateByDegrees: (degrees: number) => void;
  flipHorizontal: () => void;
  flipVertical: () => void;
  handleDoubleClick: () => void;
}

interface UseCanvasUiInteractionsParams {
  freeTransform: FreeTransformUiModel;
  isBrushQuickPanelTool: boolean;
  isSelectionContextMenuTool: boolean;
  handlePointerDown: React.PointerEventHandler<HTMLDivElement>;
  handlePointerMove: React.PointerEventHandler<HTMLDivElement>;
  handlePointerUp: React.PointerEventHandler<HTMLDivElement>;
  handlePointerCancel: React.PointerEventHandler<HTMLDivElement>;
  handleTouchGesturePointerDown: (event: React.PointerEvent<HTMLDivElement>) => boolean;
  handleTouchGesturePointerMove: (event: React.PointerEvent<HTMLDivElement>) => boolean;
  handleTouchGesturePointerUp: (event: React.PointerEvent<HTMLDivElement>) => boolean;
  handleTouchGesturePointerCancel: (event: React.PointerEvent<HTMLDivElement>) => boolean;
  handleTouchGestureLostPointerCapture: (event: React.PointerEvent<HTMLDivElement>) => boolean;
}

export function useCanvasUiInteractions({
  freeTransform,
  isBrushQuickPanelTool,
  isSelectionContextMenuTool,
  handlePointerDown,
  handlePointerMove,
  handlePointerUp,
  handlePointerCancel,
  handleTouchGesturePointerDown,
  handleTouchGesturePointerMove,
  handleTouchGesturePointerUp,
  handleTouchGesturePointerCancel,
  handleTouchGestureLostPointerCapture,
}: UseCanvasUiInteractionsParams) {
  const [brushQuickPanelOpen, setBrushQuickPanelOpen] = useState(false);
  const [brushQuickPanelAnchor, setBrushQuickPanelAnchor] = useState({ x: 0, y: 0 });
  const [brushQuickPanelHovering, setBrushQuickPanelHovering] = useState(false);
  const [colorQuickPanelOpen, setColorQuickPanelOpen] = useState(false);
  const [colorQuickPanelAnchor, setColorQuickPanelAnchor] = useState({ x: 0, y: 0 });
  const [colorQuickPanelHovering, setColorQuickPanelHovering] = useState(false);
  const lastPointerClientPosRef = useRef<{ x: number; y: number } | null>(null);
  const [transformContextMenu, setTransformContextMenu] = useState<MenuState>({
    open: false,
    x: 0,
    y: 0,
  });
  const [selectionContextMenu, setSelectionContextMenu] = useState<MenuState>({
    open: false,
    x: 0,
    y: 0,
  });
  const transformContextMenuRef = useRef<HTMLDivElement>(null);
  const suppressContextMenuRef = useRef(false);
  // The single Click / Click Drag seam for pointer shortcuts on the canvas.
  const pointerGestureSessionRef = useRef<PointerShortcutGestureSession<
    PointerEvent,
    ResolvedPointerShortcut
  > | null>(null);
  if (pointerGestureSessionRef.current === null) {
    pointerGestureSessionRef.current = new PointerShortcutGestureSession({
      resolveAdapter: getPointerClickDragAdapter,
      executeCommand: (candidate, event) => {
        executeResolvedPointerShortcut(candidate, event);
      },
    });
  }

  // Mounted-surface capabilities: continuous Click Drag adapters live only as
  // long as the canvas surface itself.
  useEffect(() => {
    const unregisterBrushAdjust = registerPointerClickDragAdapter(
      'brush.adjustParameters',
      createBrushParameterAdjustAdapter()
    );
    const unregisterSkysphereOrbit = registerPointerClickDragAdapter(
      'view.skysphereOrbit',
      createSkysphereOrbitAdapter()
    );
    return () => {
      unregisterBrushAdjust();
      unregisterSkysphereOrbit();
    };
  }, []);

  useEffect(() => {
    const handleWindowBlur = (): void => {
      pointerGestureSessionRef.current?.cancelActive('blur');
    };
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, []);

  const closeBrushQuickPanel = useCallback(() => {
    setBrushQuickPanelOpen(false);
    setBrushQuickPanelHovering(false);
  }, []);

  const closeColorQuickPanel = useCallback(() => {
    setColorQuickPanelOpen(false);
    setColorQuickPanelHovering(false);
  }, []);

  const closeTransformContextMenu = useCallback(() => {
    setTransformContextMenu((prev) => (prev.open ? { ...prev, open: false } : prev));
  }, []);

  const closeSelectionContextMenu = useCallback(() => {
    setSelectionContextMenu((prev) => (prev.open ? { ...prev, open: false } : prev));
  }, []);

  const runTransformContextAction = useCallback(
    (actionId: TransformContextMenuActionId) => {
      switch (actionId) {
        case 'rotate180':
          freeTransform.rotateByDegrees(180);
          break;
        case 'rotate90Clockwise':
          freeTransform.rotateByDegrees(90);
          break;
        case 'rotateNegative90Clockwise':
          freeTransform.rotateByDegrees(-90);
          break;
        case 'flipHorizontal':
          freeTransform.flipHorizontal();
          break;
        case 'flipVertical':
          freeTransform.flipVertical();
          break;
      }
      closeTransformContextMenu();
    },
    [closeTransformContextMenu, freeTransform]
  );

  const openTransformContextMenu = useCallback((x: number, y: number) => {
    const maxX = Math.max(
      TRANSFORM_CONTEXT_MENU_PADDING,
      window.innerWidth - TRANSFORM_CONTEXT_MENU_WIDTH - TRANSFORM_CONTEXT_MENU_PADDING
    );
    const maxY = Math.max(
      TRANSFORM_CONTEXT_MENU_PADDING,
      window.innerHeight - TRANSFORM_CONTEXT_MENU_TOTAL_HEIGHT - TRANSFORM_CONTEXT_MENU_PADDING
    );
    setTransformContextMenu({
      open: true,
      x: Math.min(Math.max(x, TRANSFORM_CONTEXT_MENU_PADDING), maxX),
      y: Math.min(Math.max(y, TRANSFORM_CONTEXT_MENU_PADDING), maxY),
    });
    dispatchGlobalContextMenuOpened('canvas-transform');
  }, []);

  const openSelectionContextMenu = useCallback((x: number, y: number) => {
    const maxX = Math.max(
      SELECTION_CONTEXT_MENU_PADDING,
      window.innerWidth - SELECTION_CONTEXT_MENU_WIDTH - SELECTION_CONTEXT_MENU_PADDING
    );
    const maxY = Math.max(
      SELECTION_CONTEXT_MENU_PADDING,
      window.innerHeight - SELECTION_CONTEXT_MENU_TOTAL_HEIGHT - SELECTION_CONTEXT_MENU_PADDING
    );
    setSelectionContextMenu({
      open: true,
      x: Math.min(Math.max(x, SELECTION_CONTEXT_MENU_PADDING), maxX),
      y: Math.min(Math.max(y, SELECTION_CONTEXT_MENU_PADDING), maxY),
    });
    dispatchGlobalContextMenuOpened('canvas-selection');
  }, []);

  const openBrushQuickPanel = useCallback((x: number, y: number) => {
    setBrushQuickPanelAnchor({ x, y });
    setBrushQuickPanelOpen(true);
  }, []);

  const openColorQuickPanel = useCallback((x: number, y: number) => {
    setColorQuickPanelAnchor({ x, y });
    setColorQuickPanelOpen(true);
  }, []);

  const openColorQuickPanelAtLastPointer = useCallback(() => {
    const pointer = lastPointerClientPosRef.current;
    openColorQuickPanel(pointer?.x ?? window.innerWidth / 2, pointer?.y ?? window.innerHeight / 2);
  }, [openColorQuickPanel]);

  const openCurrentContextMenu = useCallback(
    (x: number, y: number): void => {
      if (freeTransform.isActive) {
        openTransformContextMenu(x, y);
        return;
      }
      if (isSelectionContextMenuTool) {
        openSelectionContextMenu(x, y);
        return;
      }
      if (isBrushQuickPanelTool) {
        openBrushQuickPanel(x, y);
      }
    },
    [
      freeTransform.isActive,
      isBrushQuickPanelTool,
      isSelectionContextMenuTool,
      openBrushQuickPanel,
      openSelectionContextMenu,
      openTransformContextMenu,
    ]
  );
  const consumeSuppressContextMenu = useCallback((): boolean => {
    const suppress = suppressContextMenuRef.current;
    suppressContextMenuRef.current = false;
    return suppress;
  }, []);

  useEffect(() => {
    if (isBrushQuickPanelTool) return;
    setBrushQuickPanelOpen(false);
  }, [isBrushQuickPanelTool]);

  useEffect(() => {
    const win = window as Window & {
      __canvasOpenContextMenu?: (x: number, y: number) => void;
    };
    win.__canvasOpenContextMenu = openCurrentContextMenu;
    return () => {
      delete win.__canvasOpenContextMenu;
    };
  }, [openCurrentContextMenu]);

  useEffect(() => {
    const win = window as Window & {
      __canvasOpenColorQuickPanel?: (x: number, y: number) => void;
      __canvasOpenColorQuickPanelAtLastPointer?: () => void;
    };
    win.__canvasOpenColorQuickPanel = openColorQuickPanel;
    win.__canvasOpenColorQuickPanelAtLastPointer = openColorQuickPanelAtLastPointer;
    return () => {
      delete win.__canvasOpenColorQuickPanel;
      delete win.__canvasOpenColorQuickPanelAtLastPointer;
    };
  }, [openColorQuickPanel, openColorQuickPanelAtLastPointer]);

  useEffect(() => {
    const handlePointerTracking = (event: PointerEvent): void => {
      lastPointerClientPosRef.current = { x: event.clientX, y: event.clientY };
    };
    window.addEventListener('pointermove', handlePointerTracking, { passive: true });
    window.addEventListener('pointerdown', handlePointerTracking, { passive: true });
    return () => {
      window.removeEventListener('pointermove', handlePointerTracking);
      window.removeEventListener('pointerdown', handlePointerTracking);
    };
  }, []);

  useEffect(() => {
    if (freeTransform.isActive) return;
    closeTransformContextMenu();
  }, [closeTransformContextMenu, freeTransform.isActive]);

  useEffect(() => {
    if (isSelectionContextMenuTool && !freeTransform.isActive) return;
    closeSelectionContextMenu();
  }, [closeSelectionContextMenu, freeTransform.isActive, isSelectionContextMenuTool]);

  useEffect(() => {
    if (!transformContextMenu.open) return;

    const handleOutsidePointerDown = (event: PointerEvent) => {
      const menu = transformContextMenuRef.current;
      if (menu && event.target instanceof Node && menu.contains(event.target)) return;
      closeTransformContextMenu();
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      closeTransformContextMenu();
    };

    window.addEventListener('pointerdown', handleOutsidePointerDown, true);
    window.addEventListener('keydown', handleEscape);
    return () => {
      window.removeEventListener('pointerdown', handleOutsidePointerDown, true);
      window.removeEventListener('keydown', handleEscape);
    };
  }, [closeTransformContextMenu, transformContextMenu.open]);

  useEffect(() => {
    return subscribeGlobalContextMenuOpened('canvas-transform', closeTransformContextMenu);
  }, [closeTransformContextMenu]);

  const handleCanvasPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (handleTouchGesturePointerDown(event)) {
        return;
      }

      // Pointer shortcuts own the sequence from pointerdown when a Click or
      // Click Drag binding resolves; everything else falls through to the
      // normal stroke / selection ingress untouched.
      const gestureSession = pointerGestureSessionRef.current;
      const resolution = resolvePointerShortcutGestures(event.nativeEvent);
      if (
        gestureSession &&
        resolution &&
        gestureSession.begin(
          event.nativeEvent,
          resolution,
          useShortcutStore.getState().clickDragThresholdPx
        )
      ) {
        event.preventDefault();
        if (event.nativeEvent.button === 2) {
          suppressContextMenuRef.current = true;
        }
        const target = event.currentTarget;
        if (typeof target.setPointerCapture === 'function') {
          try {
            target.setPointerCapture(event.pointerId);
          } catch {
            // Pointer capture is best-effort on platform/jsdom edge cases.
          }
        }
        return;
      }

      if (transformContextMenu.open && event.button === 0) {
        closeTransformContextMenu();
      }

      if (selectionContextMenu.open && event.button === 0) {
        closeSelectionContextMenu();
      }

      if (brushQuickPanelOpen && event.button === 0) {
        closeBrushQuickPanel();
      }

      if (colorQuickPanelOpen && event.button === 0) {
        closeColorQuickPanel();
      }

      handlePointerDown(event);
    },
    [
      brushQuickPanelOpen,
      colorQuickPanelOpen,
      closeBrushQuickPanel,
      closeColorQuickPanel,
      closeSelectionContextMenu,
      closeTransformContextMenu,
      handlePointerDown,
      handleTouchGesturePointerDown,
      selectionContextMenu.open,
      transformContextMenu.open,
    ]
  );

  const handleCanvasPointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (handleTouchGesturePointerMove(event)) {
        return;
      }
      if (pointerGestureSessionRef.current?.move(event.nativeEvent)) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      handlePointerMove(event);
    },
    [handlePointerMove, handleTouchGesturePointerMove]
  );

  const handleCanvasPointerUp = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (handleTouchGesturePointerUp(event)) {
        return;
      }
      if (pointerGestureSessionRef.current?.end(event.nativeEvent)) {
        event.preventDefault();
        event.stopPropagation();
        if (
          typeof event.currentTarget.hasPointerCapture === 'function' &&
          event.currentTarget.hasPointerCapture(event.pointerId)
        ) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
        return;
      }
      handlePointerUp(event);
    },
    [handlePointerUp, handleTouchGesturePointerUp]
  );

  const handleCanvasPointerCancel = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (handleTouchGesturePointerCancel(event)) {
        return;
      }
      if (pointerGestureSessionRef.current?.cancel(event.pointerId, 'pointercancel')) {
        event.preventDefault();
        event.stopPropagation();
        if (
          typeof event.currentTarget.hasPointerCapture === 'function' &&
          event.currentTarget.hasPointerCapture(event.pointerId)
        ) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
        return;
      }
      handlePointerCancel(event);
    },
    [handlePointerCancel, handleTouchGesturePointerCancel]
  );

  const handleCanvasLostPointerCapture = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (handleTouchGestureLostPointerCapture(event)) {
        return;
      }
      if (pointerGestureSessionRef.current?.cancel(event.pointerId, 'lostpointercapture')) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      handlePointerCancel(event);
    },
    [handlePointerCancel, handleTouchGestureLostPointerCapture]
  );

  const handleCanvasContextMenu = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (consumeSuppressContextMenu()) {
        event.preventDefault();
        return;
      }
      if (!isBrushQuickPanelTool && !isSelectionContextMenuTool && !freeTransform.isActive) {
        return;
      }
      event.preventDefault();
    },
    [
      freeTransform.isActive,
      isBrushQuickPanelTool,
      isSelectionContextMenuTool,
      consumeSuppressContextMenu,
    ]
  );

  const handleCanvasDoubleClick = useCallback(() => {
    if (!freeTransform.isActive) return;
    freeTransform.handleDoubleClick();
  }, [freeTransform]);

  return {
    brushQuickPanelOpen,
    brushQuickPanelAnchor,
    brushQuickPanelHovering,
    setBrushQuickPanelHovering,
    colorQuickPanelOpen,
    colorQuickPanelAnchor,
    colorQuickPanelHovering,
    setColorQuickPanelHovering,
    transformContextMenu,
    selectionContextMenu,
    transformContextMenuRef,
    closeBrushQuickPanel,
    closeColorQuickPanel,
    closeTransformContextMenu,
    closeSelectionContextMenu,
    runTransformContextAction,
    handleCanvasPointerDown,
    handleCanvasPointerMove,
    handleCanvasPointerUp,
    handleCanvasPointerCancel,
    handleCanvasLostPointerCapture,
    handleCanvasContextMenu,
    handleCanvasDoubleClick,
  };
}
