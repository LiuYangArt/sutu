import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Grid3x3, Magnet, PencilLine, Plus, Trash2 } from 'lucide-react';
import { registerArtboardWorkspaceActions } from '@/artboard/actionBridge';
import { ArtboardDeleteDialog } from '@/components/Artboard/ArtboardDeleteDialog';
import { AppMenu } from '@/components/Toolbar/AppMenu';
import { ArtboardItemCard } from '@/components/Artboard/ArtboardItemCard';
import { useArtboardStore } from '@/stores/artboard';
import { useI18n } from '@/i18n';
import {
  computeViewportForItemBounds,
  getDefaultGridSize,
  roundBoardValue,
} from '@/artboard/utils';
import type { ArtboardItemV1, ArtboardViewportState } from '@/artboard/types';
import { computeZoomedViewport, type GuideLine } from '@/artboard/interactionRuntime';
import {
  ArtboardDragSessionManager,
  type ArtboardDragSessionHost,
  type ViewportInteractionSource,
} from '@/components/Artboard/artboardDragSession';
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
import { useShortcutLabel, useShortcutStore } from '@/shortcuts/store';
import {
  finishActiveArtboardFlowAfterPaint,
  getActiveArtboardFlowId,
  markArtboardFlow,
  startArtboardPerf,
} from '@/artboard/perf';
import { useSettingsStore } from '@/stores/settings';
import '@/components/Toolbar/ToolbarChrome.css';
import './ArtboardWorkspace.css';

type TransientItemTransformMap = Record<string, ArtboardItemV1['transform']>;

const WHEEL_SETTLE_MS = 120;
const LABEL_INSET_PX = 10;
const LABEL_OUTSIDE_GAP_PX = 8;

function normalizeViewport(viewport: ArtboardViewportState): ArtboardViewportState {
  return {
    scale: viewport.scale,
    offsetX: roundBoardValue(viewport.offsetX),
    offsetY: roundBoardValue(viewport.offsetY),
  };
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (target instanceof HTMLInputElement) {
    return true;
  }
  if (target instanceof HTMLTextAreaElement) {
    return true;
  }
  return target instanceof HTMLElement && target.isContentEditable;
}

interface ArtboardWorkspaceProps {
  onRequestCreateCanvas?: () => void;
}
export function ArtboardWorkspace({ onRequestCreateCanvas }: ArtboardWorkspaceProps): JSX.Element {
  const { t } = useI18n();
  const appMode = useArtboardStore((s) => s.appMode);
  const board = useArtboardStore((s) => s.currentBoard);
  const linkedSession = useArtboardStore((s) => s.linkedSession);
  const selectedItemId = useArtboardStore((s) => s.selectedItemId);
  const previewUrls = useArtboardStore((s) => s.previewUrls);
  const displayPreviewCanvases = useArtboardStore((s) => s.displayPreviewCanvases);
  const setWorkspaceSize = useArtboardStore((s) => s.setWorkspaceSize);
  const setViewport = useArtboardStore((s) => s.setViewport);
  const selectItem = useArtboardStore((s) => s.selectItem);
  const updateItemTransform = useArtboardStore((s) => s.updateItemTransform);
  const createCanvasFromBoard = useArtboardStore((s) => s.createCanvasFromBoard);
  const requestDeleteSelected = useArtboardStore((s) => s.requestDeleteSelected);
  const enterSelectedCanvas = useArtboardStore((s) => s.enterSelectedCanvas);
  const canvasEntryState = useArtboardStore((s) => s.canvasEntryState);
  const toggleSnap = useArtboardStore((s) => s.toggleSnap);
  const toggleGrid = useArtboardStore((s) => s.toggleGrid);
  const canvasBackground = useSettingsStore((s) => s.appearance.canvasBgColor);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const boardRef = useRef(board);
  const transientItemTransformsRef = useRef<TransientItemTransformMap>({});
  const transientViewportRef = useRef<ArtboardViewportState | null>(null);
  const pendingViewportCommitSourceRef = useRef<ViewportInteractionSource | null>(null);
  const flushWheelZoomRef = useRef<(() => void) | null>(null);
  const previousBoardSnapshotRef = useRef<{ boardId: string | null; itemCount: number }>({
    boardId: null,
    itemCount: 0,
  });
  const wheelFrameRef = useRef<number | null>(null);
  const wheelCommitTimerRef = useRef<number | null>(null);
  const wheelDeltaRef = useRef(0);
  const wheelCursorRef = useRef({ clientX: 0, clientY: 0 });
  const returnFlowBlockKeyRef = useRef<string | null>(null);
  const [guides, setGuides] = useState<GuideLine[]>([]);
  const [spacePressed, setSpacePressed] = useState(false);
  const [transientItemTransforms, setTransientItemTransforms] = useState<TransientItemTransformMap>(
    {}
  );
  const [transientViewport, setTransientViewportState] = useState<ArtboardViewportState | null>(
    null
  );
  const canvasEntryBlocked = canvasEntryState === 'persisting-board';
  const inlineEditActive = appMode === 'artboard-inline-edit';
  const artboardInteractionsBlocked = canvasEntryBlocked || inlineEditActive;
  const hasSelectedCanvas = useMemo(
    () =>
      board?.items.some((item) => item.id === selectedItemId && item.kind === 'canvas') ?? false,
    [board, selectedItemId]
  );
  useLayoutEffect(() => {
    if (appMode !== 'artboard-browse') return;
    markArtboardFlow(getActiveArtboardFlowId('return-to-board'), 'artboard-committed');
    void finishActiveArtboardFlowAfterPaint('return-to-board', 'return click -> artboard painted', {
      canvas_entry_state: canvasEntryState,
    });
  }, [appMode, canvasEntryState]);
  useEffect(() => {
    const activeReturnFlowId = getActiveArtboardFlowId('return-to-board');
    if (!activeReturnFlowId) {
      returnFlowBlockKeyRef.current = null;
      return;
    }
    const blockKey = canvasEntryBlocked ? canvasEntryState : 'selectable';
    if (returnFlowBlockKeyRef.current === blockKey) {
      return;
    }
    returnFlowBlockKeyRef.current = blockKey;
    if (canvasEntryBlocked) {
      markArtboardFlow(activeReturnFlowId, 'artboard-selection-blocked', {
        canvas_entry_state: canvasEntryState,
      });
      return;
    }
    markArtboardFlow(activeReturnFlowId, 'artboard-selectable', {
      status: 'success',
      canvas_entry_state: canvasEntryState,
    });
  }, [canvasEntryBlocked, canvasEntryState]);

  const getRenderViewport = useCallback((): ArtboardViewportState | null => {
    return transientViewportRef.current ?? boardRef.current?.viewport ?? null;
  }, []);

  const clearTransientItemTransform = useCallback((itemId: string) => {
    delete transientItemTransformsRef.current[itemId];
    setTransientItemTransforms((current) => {
      if (!(itemId in current)) {
        return current;
      }
      const next = { ...current };
      delete next[itemId];
      return next;
    });
  }, []);

  const setTransientItemTransform = useCallback(
    (itemId: string, transform: ArtboardItemV1['transform']) => {
      transientItemTransformsRef.current = {
        ...transientItemTransformsRef.current,
        [itemId]: transform,
      };
      setTransientItemTransforms((current) => ({
        ...current,
        [itemId]: transform,
      }));
    },
    []
  );

  const clearTransientViewport = useCallback(() => {
    transientViewportRef.current = null;
    pendingViewportCommitSourceRef.current = null;
    setTransientViewportState(null);
  }, []);

  const setTransientViewport = useCallback(
    (viewport: ArtboardViewportState, source: ViewportInteractionSource) => {
      const normalized = normalizeViewport(viewport);
      transientViewportRef.current = normalized;
      pendingViewportCommitSourceRef.current = source;
      setTransientViewportState(normalized);
    },
    []
  );

  const commitViewport = useCallback(
    (sourceHint?: ViewportInteractionSource) => {
      const viewport = transientViewportRef.current;
      if (!viewport) {
        return;
      }
      const source = sourceHint ?? pendingViewportCommitSourceRef.current ?? 'flush';
      clearTransientViewport();
      const finishCommitPerf = startArtboardPerf('browse commit viewport', {
        interaction: source,
      });
      setViewport(viewport);
      finishCommitPerf({ status: 'committed' });
    },
    [clearTransientViewport, setViewport]
  );

  const commitItemTransform = useCallback(
    (itemId: string) => {
      const transform = transientItemTransformsRef.current[itemId];
      clearTransientItemTransform(itemId);
      if (!transform) {
        return;
      }
      const finishCommitPerf = startArtboardPerf('browse commit transform', {
        item_id: itemId,
        interaction: 'move-item',
      });
      updateItemTransform(itemId, transform);
      finishCommitPerf({ status: 'committed' });
    },
    [clearTransientItemTransform, updateItemTransform]
  );

  // One manager owns every browse-mode drag session (pan / zoom-drag /
  // move-item); the host is re-pointed at the latest callbacks every render.
  const dragSessionHostRef = useRef<ArtboardDragSessionHost | null>(null);
  dragSessionHostRef.current = {
    getContainer: () => containerRef.current,
    getBoard: () => boardRef.current,
    getRenderViewport,
    setTransientViewport,
    commitViewport,
    clearTransientViewport,
    setTransientItemTransform,
    commitItemTransform,
    clearTransientItemTransform,
    setGuides,
  };
  const dragSessionRef = useRef<ArtboardDragSessionManager | null>(null);
  if (dragSessionRef.current === null) {
    dragSessionRef.current = new ArtboardDragSessionManager(
      () => dragSessionHostRef.current as ArtboardDragSessionHost
    );
  }

  // The Click / Click Drag seam for rebindable pointer shortcuts (viewport
  // pan / zoom-drag and any user-configured pointer command).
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

  const flushTransientRuntime = useCallback(() => {
    if (wheelFrameRef.current !== null) {
      window.cancelAnimationFrame(wheelFrameRef.current);
      flushWheelZoomRef.current?.();
    }
    if (wheelCommitTimerRef.current !== null) {
      window.clearTimeout(wheelCommitTimerRef.current);
      wheelCommitTimerRef.current = null;
    }
    commitViewport(pendingViewportCommitSourceRef.current ?? 'flush');
  }, [commitViewport]);

  // Mounted-surface capability registration: the pan / zoom-drag adapters
  // translate the gesture lifecycle into the existing viewport sessions and
  // must disappear together with this workspace.
  useEffect(() => {
    const prepareNavigationDrag = (): void => {
      flushTransientRuntime();
      selectItem(null);
      setGuides([]);
      for (const itemId of Object.keys(transientItemTransformsRef.current)) {
        clearTransientItemTransform(itemId);
      }
    };

    let panPointerId: number | null = null;
    const unregisterPan = registerPointerClickDragAdapter('artboard.panViewport', {
      begin(downEvent, activationEvent) {
        const manager = dragSessionRef.current;
        if (!manager) return false;
        prepareNavigationDrag();
        // The session keeps the original pointerdown as its origin; the
        // threshold-crossing move applies as the first update.
        if (!manager.startPan(downEvent.pointerId, downEvent.clientX, downEvent.clientY)) {
          return false;
        }
        panPointerId = downEvent.pointerId;
        manager.handlePointerMove(activationEvent);
        return true;
      },
      move(event) {
        dragSessionRef.current?.handlePointerMove(event);
      },
      end(event) {
        panPointerId = null;
        dragSessionRef.current?.handlePointerUp(event);
      },
      cancel() {
        if (panPointerId !== null) {
          dragSessionRef.current?.cancelPointer(panPointerId);
          panPointerId = null;
        }
      },
    });

    let zoomPointerId: number | null = null;
    const unregisterZoom = registerPointerClickDragAdapter('artboard.zoomViewport', {
      begin(downEvent, activationEvent) {
        const manager = dragSessionRef.current;
        const container = containerRef.current;
        if (!manager || !container) return false;
        prepareNavigationDrag();
        const rect = container.getBoundingClientRect();
        if (
          !manager.startZoomDrag(
            downEvent.pointerId,
            downEvent.clientY,
            downEvent.clientX - rect.left,
            downEvent.clientY - rect.top
          )
        ) {
          return false;
        }
        zoomPointerId = downEvent.pointerId;
        manager.handlePointerMove(activationEvent);
        return true;
      },
      move(event) {
        dragSessionRef.current?.handlePointerMove(event);
      },
      end(event) {
        zoomPointerId = null;
        dragSessionRef.current?.handlePointerUp(event);
      },
      cancel() {
        if (zoomPointerId !== null) {
          dragSessionRef.current?.cancelPointer(zoomPointerId);
          zoomPointerId = null;
        }
      },
    });

    return () => {
      unregisterPan();
      unregisterZoom();
    };
  }, [clearTransientItemTransform, flushTransientRuntime, selectItem]);

  const scheduleWheelViewportCommit = useCallback(() => {
    if (wheelCommitTimerRef.current !== null) {
      window.clearTimeout(wheelCommitTimerRef.current);
    }
    wheelCommitTimerRef.current = window.setTimeout(() => {
      wheelCommitTimerRef.current = null;
      if (wheelFrameRef.current !== null) {
        window.cancelAnimationFrame(wheelFrameRef.current);
        flushWheelZoomRef.current?.();
      }
      commitViewport('wheel');
    }, WHEEL_SETTLE_MS);
  }, [commitViewport]);

  const flushWheelZoom = useCallback(() => {
    wheelFrameRef.current = null;
    const currentBoard = boardRef.current;
    const container = containerRef.current;
    const pendingDeltaY = wheelDeltaRef.current;
    const viewport = getRenderViewport();
    if (!currentBoard || !container || !viewport || pendingDeltaY === 0) {
      wheelDeltaRef.current = 0;
      return;
    }

    wheelDeltaRef.current = 0;
    const rect = container.getBoundingClientRect();
    const { clientX, clientY } = wheelCursorRef.current;
    const pointerX = clientX - rect.left;
    const pointerY = clientY - rect.top;
    const scaleFactor = Math.exp(-pendingDeltaY * 0.0015);
    const finishFramePerf = startArtboardPerf('browse pan frame', {
      interaction: 'wheel',
      item_count: currentBoard.items.length,
    });
    setTransientViewport(
      computeZoomedViewport({
        viewport,
        scale: viewport.scale * scaleFactor,
        centerX: pointerX,
        centerY: pointerY,
      }),
      'wheel'
    );
    finishFramePerf({ status: 'transient' });
  }, [getRenderViewport, setTransientViewport]);

  useEffect(() => {
    boardRef.current = board;
  }, [board]);

  useEffect(() => {
    flushWheelZoomRef.current = flushWheelZoom;
  }, [flushWheelZoom]);

  useEffect(() => {
    dragSessionRef.current?.reset();
    transientItemTransformsRef.current = {};
    transientViewportRef.current = null;
    pendingViewportCommitSourceRef.current = null;
    setTransientItemTransforms({});
    setTransientViewportState(null);
    setGuides([]);
    if (wheelFrameRef.current !== null) {
      window.cancelAnimationFrame(wheelFrameRef.current);
      wheelFrameRef.current = null;
    }
    if (wheelCommitTimerRef.current !== null) {
      window.clearTimeout(wheelCommitTimerRef.current);
      wheelCommitTimerRef.current = null;
    }
    wheelDeltaRef.current = 0;
  }, [board?.boardId]);
  useEffect(() => {
    if (!inlineEditActive) {
      return;
    }
    dragSessionRef.current?.reset();
    flushTransientRuntime();
  }, [flushTransientRuntime, inlineEditActive]);

  useEffect(() => {
    if (appMode !== 'artboard-browse') {
      setSpacePressed(false);
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || event.repeat || isEditableKeyboardTarget(event.target)) {
        return;
      }
      event.preventDefault();
      setSpacePressed(true);
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.code !== 'Space') {
        return;
      }
      setSpacePressed(false);
    };

    const handleBlur = () => {
      setSpacePressed(false);
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('blur', handleBlur);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', handleBlur);
    };
  }, [appMode]);

  const backgroundColor = useMemo(() => {
    switch (canvasBackground) {
      case 'black':
        return '#000000';
      case 'gray':
        return '#7c7c7c';
      case 'white':
        return '#ffffff';
      default:
        return '#2e2e2e';
    }
  }, [canvasBackground]);

  useEffect(() => {
    const handleResize = () => {
      if (!containerRef.current) return;
      const rect = containerRef.current.getBoundingClientRect();
      setWorkspaceSize({ width: rect.width, height: rect.height });
    };
    handleResize();
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [setWorkspaceSize]);

  useEffect(() => {
    if (!board) {
      previousBoardSnapshotRef.current = { boardId: null, itemCount: 0 };
      return;
    }

    const previous = previousBoardSnapshotRef.current;
    const sameBoard = previous.boardId === board.boardId;
    const previousItemCount = sameBoard ? previous.itemCount : board.items.length;

    previousBoardSnapshotRef.current = {
      boardId: board.boardId,
      itemCount: board.items.length,
    };

    if (previousItemCount !== 0 || board.items.length !== 1 || !containerRef.current) {
      return;
    }

    if (
      board.viewport.scale !== 1 ||
      board.viewport.offsetX !== 0 ||
      board.viewport.offsetY !== 0
    ) {
      return;
    }

    const rect = containerRef.current.getBoundingClientRect();
    setViewport(
      computeViewportForItemBounds({
        items: board.items,
        workspaceWidth: rect.width,
        workspaceHeight: rect.height,
      })
    );
  }, [board, setViewport]);

  useEffect(() => {
    const handleBlur = () => {
      pointerGestureSessionRef.current?.cancelActive('blur');
      dragSessionRef.current?.handleWindowBlur();
    };
    window.addEventListener('blur', handleBlur);
    return () => {
      window.removeEventListener('blur', handleBlur);
    };
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (!board || !container) return;

    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      wheelDeltaRef.current += event.deltaY;
      wheelCursorRef.current = {
        clientX: event.clientX,
        clientY: event.clientY,
      };
      if (wheelFrameRef.current === null) {
        wheelFrameRef.current = window.requestAnimationFrame(() => {
          flushWheelZoomRef.current?.();
        });
      }
      scheduleWheelViewportCommit();
    };

    container.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      container.removeEventListener('wheel', handleWheel);
      if (wheelFrameRef.current !== null) {
        window.cancelAnimationFrame(wheelFrameRef.current);
        wheelFrameRef.current = null;
      }
      if (wheelCommitTimerRef.current !== null) {
        window.clearTimeout(wheelCommitTimerRef.current);
        wheelCommitTimerRef.current = null;
      }
      wheelDeltaRef.current = 0;
    };
  }, [board, scheduleWheelViewportCommit]);

  const handleCreateCanvas = useCallback(() => {
    flushTransientRuntime();
    if (!board) {
      return;
    }
    if (!hasSelectedCanvas) {
      onRequestCreateCanvas?.();
      return;
    }
    void createCanvasFromBoard();
  }, [
    board,
    createCanvasFromBoard,
    flushTransientRuntime,
    hasSelectedCanvas,
    onRequestCreateCanvas,
  ]);

  const handleDeleteSelected = useCallback(() => {
    flushTransientRuntime();
    requestDeleteSelected();
  }, [flushTransientRuntime, requestDeleteSelected]);

  const handleEnterSelectedCanvas = useCallback(() => {
    flushTransientRuntime();
    void enterSelectedCanvas();
  }, [enterSelectedCanvas, flushTransientRuntime]);

  useEffect(() => {
    return registerArtboardWorkspaceActions({
      enterSelectedCanvas: () => {
        handleEnterSelectedCanvas();
      },
    });
  }, [handleEnterSelectedCanvas]);

  const handleToggleSnap = useCallback(() => {
    flushTransientRuntime();
    toggleSnap();
  }, [flushTransientRuntime, toggleSnap]);

  const handleToggleGrid = useCallback(() => {
    flushTransientRuntime();
    toggleGrid();
  }, [flushTransientRuntime, toggleGrid]);

  // Capture phase: navigation gestures are resolved here so they take
  // ownership over the item cards' bubble-phase move-item handling, no
  // matter whether the pointer went down on empty space or on a card.
  const handlePointerDownCapture = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (artboardInteractionsBlocked) {
      return;
    }
    const manager = dragSessionRef.current;
    const gestureSession = pointerGestureSessionRef.current;
    if (!manager || !gestureSession) {
      return;
    }
    if (manager.hasActiveSession() || gestureSession.hasActiveSession()) {
      // A drag session already owns this sequence: swallow any further
      // pointerdown so it cannot bubble into item move or selection changes.
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.nativeEvent.isPrimary === false) {
      return;
    }
    // Held-gesture pans (right-button drag, Space + left drag) keep their
    // transient behavior and stay outside the rebindable shortcut system.
    if (event.button === 2 || (event.button === 0 && spacePressed)) {
      event.preventDefault();
      event.stopPropagation();
      flushTransientRuntime();
      selectItem(null);
      manager.startPan(event.pointerId, event.clientX, event.clientY);
      return;
    }
    const resolution = resolvePointerShortcutGestures(event.nativeEvent);
    if (!resolution) {
      return;
    }
    if (
      !gestureSession.begin(
        event.nativeEvent,
        resolution,
        useShortcutStore.getState().clickDragThresholdPx
      )
    ) {
      return;
    }
    // A bound pointer shortcut owns this sequence from pointerdown on; the
    // Click Drag itself only starts once the gesture crosses the threshold.
    event.preventDefault();
    event.stopPropagation();
    const container = event.currentTarget;
    if (typeof container.setPointerCapture === 'function') {
      try {
        container.setPointerCapture(event.pointerId);
      } catch {
        // Pointer capture is best-effort on platform/jsdom edge cases.
      }
    }
  };

  const handleCanvasPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (artboardInteractionsBlocked) {
      return;
    }
    if (event.target === event.currentTarget) {
      selectItem(null);
    }
  };

  const releaseOwnedPointer = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const container = event.currentTarget;
    if (typeof container.releasePointerCapture !== 'function') return;
    try {
      container.releasePointerCapture(event.pointerId);
    } catch {
      // Already released (e.g. the drag session released it on commit).
    }
  };

  const handleContainerPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (pointerGestureSessionRef.current?.move(event.nativeEvent)) {
      return;
    }
    dragSessionRef.current?.handlePointerMove(event.nativeEvent);
  };

  const handleContainerPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (pointerGestureSessionRef.current?.end(event.nativeEvent)) {
      releaseOwnedPointer(event);
      return;
    }
    dragSessionRef.current?.handlePointerUp(event.nativeEvent);
  };

  const handleContainerPointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (pointerGestureSessionRef.current?.cancel(event.nativeEvent.pointerId, 'pointercancel')) {
      releaseOwnedPointer(event);
      return;
    }
    dragSessionRef.current?.handlePointerCancel(event.nativeEvent);
  };

  const handleContainerLostPointerCapture = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (
      pointerGestureSessionRef.current?.cancel(event.nativeEvent.pointerId, 'lostpointercapture')
    ) {
      return;
    }
    dragSessionRef.current?.handleLostPointerCapture(event.nativeEvent);
  };

  const handleItemDoubleClick = useCallback(
    (item: ArtboardItemV1) => {
      dragSessionRef.current?.reset();
      flushTransientRuntime();
      selectItem(item.id);
      void enterSelectedCanvas();
    },
    [enterSelectedCanvas, flushTransientRuntime, selectItem]
  );

  const handleStartMove = useCallback(
    (
      event: ReactPointerEvent<HTMLDivElement>,
      item: ArtboardItemV1,
      transform: ArtboardItemV1['transform']
    ) => {
      // Reached only when the capture-phase dispatcher did not claim this
      // pointerdown for a navigation gesture.
      event.stopPropagation();
      event.preventDefault();
      const manager = dragSessionRef.current;
      if (!manager) {
        return;
      }
      selectItem(item.id);
      manager.startMoveItem(event.pointerId, item, transform, event.clientX, event.clientY);
    },
    [selectItem]
  );

  const shortcutNewCanvas = useShortcutLabel('artboard.newCanvas');
  const shortcutDeleteSelected = useShortcutLabel('artboard.deleteSelected');
  const shortcutEditSelected = useShortcutLabel('artboard.editSelected');
  const shortcutToggleSnap = useShortcutLabel('artboard.toggleSnap');
  const shortcutToggleGrid = useShortcutLabel('artboard.toggleGrid');

  const handleResetZoom = useCallback(() => {
    if (!board) return;
    flushTransientRuntime();
    setViewport({
      scale: 1,
      offsetX: roundBoardValue(board.viewport.offsetX),
      offsetY: roundBoardValue(board.viewport.offsetY),
    });
  }, [board, flushTransientRuntime, setViewport]);

  if (!board) {
    return <div className="artboard-empty">{t('artboard.empty')}</div>;
  }

  const renderViewport = transientViewport ?? board.viewport;
  const selectionZoomScale = Math.max(renderViewport.scale, 0.1);
  const selectionRingWidth = 4 / selectionZoomScale;
  const itemRenderStates = board.items.map((item) => {
    const isInlineEditingItem = inlineEditActive && linkedSession?.itemId === item.id;
    const selected = isInlineEditingItem || (!inlineEditActive && item.id === selectedItemId);
    const transform = transientItemTransforms[item.id] ?? item.transform;
    const labelPlacement: 'inside' | 'outside-top-left' = isInlineEditingItem
      ? 'outside-top-left'
      : 'inside';
    return {
      item,
      transform,
      selected,
      displayPreviewCanvas: displayPreviewCanvases[item.id],
      previewUrl: previewUrls[item.id],
      isInlineEditingItem,
      labelPlacement,
      labelLeft:
        renderViewport.offsetX +
        transform.x * renderViewport.scale +
        (labelPlacement === 'inside' ? LABEL_INSET_PX : 0),
      labelTop:
        renderViewport.offsetY +
        transform.y * renderViewport.scale +
        (labelPlacement === 'inside' ? LABEL_INSET_PX : 0),
    };
  });

  return (
    <div className="artboard-shell">
      {!inlineEditActive ? (
        <header className="toolbar">
          <AppMenu />

          <div className="toolbar-divider" />

          <div className="toolbar-section">
            <button
              className="tool-option-btn tool-option-btn--with-icon"
              onClick={handleCreateCanvas}
              disabled={canvasEntryBlocked}
              title={t('artboard.toolbar.newCanvas')}
              aria-keyshortcuts={shortcutNewCanvas || undefined}
            >
              <Plus size={16} />
              <span>{t('artboard.toolbar.newCanvas')}</span>
              {shortcutNewCanvas && (
                <kbd className="artboard-toolbar__kbd">{shortcutNewCanvas}</kbd>
              )}
            </button>
            <button
              className="tool-option-btn tool-option-btn--with-icon"
              onClick={handleDeleteSelected}
              disabled={!selectedItemId || canvasEntryBlocked}
              title={t('artboard.toolbar.delete')}
              aria-keyshortcuts={shortcutDeleteSelected || undefined}
            >
              <Trash2 size={16} />
              <span>{t('artboard.toolbar.delete')}</span>
              {shortcutDeleteSelected && (
                <kbd className="artboard-toolbar__kbd">{shortcutDeleteSelected}</kbd>
              )}
            </button>
            <button
              className="tool-option-btn tool-option-btn--with-icon"
              onClick={handleEnterSelectedCanvas}
              disabled={!selectedItemId || canvasEntryBlocked}
              title={t('artboard.toolbar.editCanvas')}
              aria-keyshortcuts={shortcutEditSelected || undefined}
            >
              <PencilLine size={16} />
              <span>{t('artboard.toolbar.editCanvas')}</span>
              {shortcutEditSelected && (
                <kbd className="artboard-toolbar__kbd">{shortcutEditSelected}</kbd>
              )}
            </button>
          </div>

          <div className="toolbar-spacer" />

          <div className="toolbar-section">
            <button
              className={`tool-option-btn tool-option-btn--with-icon ${board.snapEnabled ? 'active' : ''}`}
              onClick={handleToggleSnap}
              disabled={canvasEntryBlocked}
              title={t('artboard.toolbar.snap')}
              aria-keyshortcuts={shortcutToggleSnap || undefined}
            >
              <Magnet size={16} />
              <span>{t('artboard.toolbar.snap')}</span>
              {shortcutToggleSnap && (
                <kbd className="artboard-toolbar__kbd">{shortcutToggleSnap}</kbd>
              )}
            </button>
            <button
              className={`tool-option-btn tool-option-btn--with-icon ${board.gridEnabled ? 'active' : ''}`}
              onClick={handleToggleGrid}
              disabled={canvasEntryBlocked}
              title={t('artboard.toolbar.grid')}
              aria-keyshortcuts={shortcutToggleGrid || undefined}
            >
              <Grid3x3 size={16} />
              <span>{t('artboard.toolbar.grid')}</span>
              {shortcutToggleGrid && (
                <kbd className="artboard-toolbar__kbd">{shortcutToggleGrid}</kbd>
              )}
            </button>
          </div>

          <div className="toolbar-divider" />

          <div className="toolbar-section">
            <button
              type="button"
              className="toolbar-zoom-readout artboard-toolbar__zoom"
              onClick={handleResetZoom}
              disabled={canvasEntryBlocked}
              title={t('toolbar.resetZoom')}
              aria-label={t('toolbar.resetZoom')}
            >
              {Math.round(renderViewport.scale * 100)}%
            </button>
          </div>
        </header>
      ) : null}

      <div
        ref={containerRef}
        className="artboard-canvas"
        style={{ backgroundColor }}
        onContextMenu={(event) => event.preventDefault()}
        onPointerDownCapture={handlePointerDownCapture}
        onPointerDown={handleCanvasPointerDown}
        onPointerMove={handleContainerPointerMove}
        onPointerUp={handleContainerPointerUp}
        onPointerCancel={handleContainerPointerCancel}
        onLostPointerCapture={handleContainerLostPointerCapture}
      >
        {board.gridEnabled ? (
          <div
            className="artboard-grid"
            style={{
              backgroundSize: `${getDefaultGridSize() * renderViewport.scale}px ${getDefaultGridSize() * renderViewport.scale}px`,
              backgroundPosition: `${renderViewport.offsetX}px ${renderViewport.offsetY}px`,
            }}
          />
        ) : null}

        <div
          className="artboard-world"
          style={{
            transform: `translate3d(${renderViewport.offsetX}px, ${renderViewport.offsetY}px, 0) scale(${renderViewport.scale})`,
          }}
        >
          {guides.map((guide, index) => (
            <div
              key={`${guide.axis}-${guide.value}-${index}`}
              className={`artboard-guide artboard-guide--${guide.axis}`}
              style={
                guide.axis === 'x' ? { left: `${guide.value}px` } : { top: `${guide.value}px` }
              }
            />
          ))}

          {itemRenderStates.map((itemState) => (
            <ArtboardItemCard
              key={itemState.item.id}
              item={itemState.item}
              transform={itemState.transform}
              selected={itemState.selected}
              displayPreviewCanvas={itemState.displayPreviewCanvas}
              previewUrl={itemState.previewUrl}
              selectionRingWidth={itemState.selected ? selectionRingWidth : 0}
              canvasEntryBlocked={artboardInteractionsBlocked}
              hidePreview={itemState.isInlineEditingItem}
              inlineEditPlaceholder={itemState.isInlineEditingItem}
              inlineEditActive={itemState.isInlineEditingItem}
              onDoubleClickItem={handleItemDoubleClick}
              onStartMove={handleStartMove}
            />
          ))}
        </div>

        {board.items.length === 0 && !inlineEditActive ? (
          <div className="artboard-empty-guide">
            <div className="artboard-empty-guide__card mica-panel">
              <h3>{t('artboard.emptyCanvasTitle')}</h3>
              <p>{t('artboard.emptyCanvasHint')}</p>
              <button
                type="button"
                className="tool-option-btn tool-option-btn--with-icon artboard-empty-guide__cta"
                onClick={handleCreateCanvas}
                disabled={canvasEntryBlocked}
              >
                <Plus size={16} />
                <span>{t('artboard.toolbar.newCanvas')}</span>
                {shortcutNewCanvas && (
                  <kbd className="artboard-toolbar__kbd">{shortcutNewCanvas}</kbd>
                )}
              </button>
            </div>
          </div>
        ) : null}

        <div className="artboard-label-layer" aria-hidden="true">
          {itemRenderStates.map((itemState) => (
            <div
              key={`${itemState.item.id}-label`}
              data-artboard-label-for={itemState.item.id}
              className={[
                'artboard-item__label',
                itemState.labelPlacement === 'outside-top-left'
                  ? 'artboard-item__label--outside-top-left'
                  : null,
              ]
                .filter(Boolean)
                .join(' ')}
              style={
                {
                  left: `${itemState.labelLeft}px`,
                  top: `${itemState.labelTop}px`,
                  '--artboard-label-outside-gap': `${LABEL_OUTSIDE_GAP_PX}px`,
                } as CSSProperties
              }
            >
              {itemState.item.name}
            </div>
          ))}
        </div>
      </div>

      <ArtboardDeleteDialog />
    </div>
  );
}
