import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Grid3x3, Magnet, PencilLine, Plus, Trash2 } from 'lucide-react';
import { isShortcutEventConsumed } from '@/commands/runtime';
import { ArtboardDeleteDialog } from '@/components/Artboard/ArtboardDeleteDialog';
import { AppMenu } from '@/components/Toolbar';
import { ArtboardItemCard } from '@/components/Artboard/ArtboardItemCard';
import { useArtboardStore } from '@/stores/artboard';
import { useI18n } from '@/i18n';
import {
  computeViewportForItemBounds,
  getDefaultGridSize,
  roundBoardValue,
} from '@/artboard/utils';
import { hasExceededArtboardItemDragThreshold } from '@/components/Artboard/interactionUtils';
import type { ArtboardItemV1, ArtboardViewportState } from '@/artboard/types';
import {
  collectMoveSnap,
  computeZoomedViewport,
  createMoveSnapTargetCache,
  type GuideLine,
  type MoveSnapTargetCache,
} from '@/artboard/interactionRuntime';
import {
  finishArtboardFlow,
  getActiveArtboardFlowId,
  markArtboardFlow,
  startArtboardPerf,
} from '@/artboard/perf';
import { useSettingsStore } from '@/stores/settings';
import './ArtboardWorkspace.css';

type InteractionState =
  | {
      kind: 'pan';
      pointerId: number;
      originClientX: number;
      originClientY: number;
      viewport: ArtboardViewportState;
    }
  | {
      kind: 'move-item';
      pointerId: number;
      itemId: string;
      item: ArtboardItemV1;
      originX: number;
      originY: number;
      originClientX: number;
      originClientY: number;
      startTransform: ArtboardItemV1['transform'];
      dragActivated: boolean;
      snapTargets: MoveSnapTargetCache;
    }
  | {
      kind: 'zoom-drag';
      pointerId: number;
      originClientY: number;
      viewport: ArtboardViewportState;
      centerX: number;
      centerY: number;
    };

type TransientItemTransformMap = Record<string, ArtboardItemV1['transform']>;

type ViewportInteractionSource = 'pan' | 'zoom-drag' | 'wheel' | 'flush';

const WHEEL_SETTLE_MS = 120;
const LABEL_INSET_PX = 10;
const LABEL_OUTSIDE_GAP_PX = 8;

function toBoardPoint(
  clientX: number,
  clientY: number,
  rect: DOMRect,
  scale: number,
  offsetX: number,
  offsetY: number
): { x: number; y: number } {
  return {
    x: (clientX - rect.left - offsetX) / scale,
    y: (clientY - rect.top - offsetY) / scale,
  };
}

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
  const setWorkspaceSize = useArtboardStore((s) => s.setWorkspaceSize);
  const setViewport = useArtboardStore((s) => s.setViewport);
  const selectItem = useArtboardStore((s) => s.selectItem);
  const updateItemTransform = useArtboardStore((s) => s.updateItemTransform);
  const createCanvasFromBoard = useArtboardStore((s) => s.createCanvasFromBoard);
  const requestDeleteSelected = useArtboardStore((s) => s.requestDeleteSelected);
  const enterSelectedCanvas = useArtboardStore((s) => s.enterSelectedCanvas);
  const canvasEntryState = useArtboardStore((s) => s.canvasEntryState);
  const returnCommitState = useArtboardStore((s) => s.returnCommitState);
  const returnCommitItemId = useArtboardStore((s) => s.returnCommitItemId);
  const toggleSnap = useArtboardStore((s) => s.toggleSnap);
  const toggleGrid = useArtboardStore((s) => s.toggleGrid);
  const canvasBackground = useSettingsStore((s) => s.appearance.canvasBgColor);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const interactionRef = useRef<InteractionState | null>(null);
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
  useEffect(() => {
    const activeReturnFlowId = getActiveArtboardFlowId('return-to-board');
    if (!activeReturnFlowId) {
      returnFlowBlockKeyRef.current = null;
      return;
    }
    const blockKey = canvasEntryBlocked ? `${returnCommitState}:${canvasEntryState}` : 'selectable';
    if (returnFlowBlockKeyRef.current === blockKey) {
      return;
    }
    returnFlowBlockKeyRef.current = blockKey;
    if (canvasEntryBlocked) {
      markArtboardFlow(activeReturnFlowId, 'artboard-selection-blocked', {
        return_commit_state: returnCommitState,
        canvas_entry_state: canvasEntryState,
        blocking_item_id: returnCommitItemId,
      });
      return;
    }
    finishArtboardFlow(activeReturnFlowId, 'artboard-selectable', {
      status: 'success',
      return_commit_state: returnCommitState,
      canvas_entry_state: canvasEntryState,
    });
  }, [canvasEntryBlocked, canvasEntryState, returnCommitItemId, returnCommitState]);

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
    interactionRef.current = null;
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
    interactionRef.current = null;
    setGuides([]);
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
    const finishInteraction = (pointerId: number) => {
      const interaction = interactionRef.current;
      if (!interaction || interaction.pointerId !== pointerId) {
        return;
      }
      interactionRef.current = null;
      setGuides([]);
      if (interaction.kind === 'pan' || interaction.kind === 'zoom-drag') {
        commitViewport(interaction.kind);
        return;
      }
      commitItemTransform(interaction.itemId);
    };

    const handlePointerMove = (event: PointerEvent) => {
      const interaction = interactionRef.current;
      const currentBoard = boardRef.current;
      const container = containerRef.current;
      const viewport = getRenderViewport();
      if (!interaction || !currentBoard || !container || !viewport) return;
      if (event.pointerId !== interaction.pointerId) return;
      const rect = container.getBoundingClientRect();
      const boardPoint = toBoardPoint(
        event.clientX,
        event.clientY,
        rect,
        viewport.scale,
        viewport.offsetX,
        viewport.offsetY
      );

      if (interaction.kind === 'pan') {
        const finishFramePerf = startArtboardPerf('browse pan frame', {
          interaction: 'pan',
          item_count: currentBoard.items.length,
        });
        setTransientViewport(
          {
            scale: interaction.viewport.scale,
            offsetX: interaction.viewport.offsetX + (event.clientX - interaction.originClientX),
            offsetY: interaction.viewport.offsetY + (event.clientY - interaction.originClientY),
          },
          'pan'
        );
        finishFramePerf({ status: 'transient' });
        return;
      }

      if (interaction.kind === 'zoom-drag') {
        const delta = (interaction.originClientY - event.clientY) * 0.01;
        const finishFramePerf = startArtboardPerf('browse pan frame', {
          interaction: 'zoom-drag',
          item_count: currentBoard.items.length,
        });
        setTransientViewport(
          computeZoomedViewport({
            viewport: interaction.viewport,
            scale: interaction.viewport.scale * (1 + delta),
            centerX: interaction.centerX,
            centerY: interaction.centerY,
          }),
          'zoom-drag'
        );
        finishFramePerf({ status: 'transient' });
        return;
      }

      if (interaction.kind === 'move-item') {
        if (!interaction.dragActivated) {
          if (
            !hasExceededArtboardItemDragThreshold({
              originClientX: interaction.originClientX,
              originClientY: interaction.originClientY,
              nextClientX: event.clientX,
              nextClientY: event.clientY,
            })
          ) {
            return;
          }
          interaction.dragActivated = true;
        }
        const deltaX = boardPoint.x - interaction.originX;
        const deltaY = boardPoint.y - interaction.originY;
        const finishFramePerf = startArtboardPerf('browse move frame', {
          item_id: interaction.itemId,
          item_count: currentBoard.items.length,
        });
        const snapped = collectMoveSnap({
          item: {
            documentSize: interaction.item.documentSize,
            transform: interaction.startTransform,
          },
          snapTargets: interaction.snapTargets,
          proposedX: interaction.startTransform.x + deltaX,
          proposedY: interaction.startTransform.y + deltaY,
          gridEnabled: currentBoard.gridEnabled,
          snapEnabled: currentBoard.snapEnabled,
        });
        setTransientItemTransform(interaction.itemId, {
          ...interaction.startTransform,
          x: roundBoardValue(snapped.x),
          y: roundBoardValue(snapped.y),
        });
        setGuides(snapped.guides);
        finishFramePerf({ status: 'transient' });
        return;
      }
    };

    const handlePointerUp = (event: PointerEvent) => {
      finishInteraction(event.pointerId);
    };

    const handlePointerCancel = (event: PointerEvent) => {
      finishInteraction(event.pointerId);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
    };
  }, [
    commitItemTransform,
    commitViewport,
    getRenderViewport,
    setTransientItemTransform,
    setTransientViewport,
  ]);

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

  const startPan = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>, mode: 'pan' | 'zoom-drag') => {
      const viewport = getRenderViewport();
      if (!viewport) {
        return;
      }
      if (mode === 'pan') {
        interactionRef.current = {
          kind: 'pan',
          pointerId: event.pointerId,
          originClientX: event.clientX,
          originClientY: event.clientY,
          viewport,
        };
        return;
      }
      interactionRef.current = {
        kind: 'zoom-drag',
        pointerId: event.pointerId,
        originClientY: event.clientY,
        viewport,
        centerX: event.clientX - event.currentTarget.getBoundingClientRect().left,
        centerY: event.clientY - event.currentTarget.getBoundingClientRect().top,
      };
    },
    [getRenderViewport]
  );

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
    if (appMode !== 'artboard-browse') {
      return;
    }

    const handleEnterKeyDown = (event: KeyboardEvent) => {
      if (
        event.code !== 'Enter' ||
        event.repeat ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        isEditableKeyboardTarget(event.target) ||
        isShortcutEventConsumed(event)
      ) {
        return;
      }
      if (!selectedItemId || artboardInteractionsBlocked) {
        return;
      }
      event.preventDefault();
      void handleEnterSelectedCanvas();
    };

    window.addEventListener('keydown', handleEnterKeyDown);
    return () => {
      window.removeEventListener('keydown', handleEnterKeyDown);
    };
  }, [appMode, artboardInteractionsBlocked, handleEnterSelectedCanvas, selectedItemId]);

  const handleToggleSnap = useCallback(() => {
    flushTransientRuntime();
    toggleSnap();
  }, [flushTransientRuntime, toggleSnap]);

  const handleToggleGrid = useCallback(() => {
    flushTransientRuntime();
    toggleGrid();
  }, [flushTransientRuntime, toggleGrid]);

  const handleCanvasPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (artboardInteractionsBlocked) {
      return;
    }
    if (
      event.button === 2 ||
      (event.button === 0 && (spacePressed || (event.altKey && event.shiftKey)))
    ) {
      event.preventDefault();
      flushTransientRuntime();
      selectItem(null);
      startPan(event, 'pan');
      return;
    }
    if (event.button === 0 && event.ctrlKey && event.altKey) {
      event.preventDefault();
      flushTransientRuntime();
      startPan(event, 'zoom-drag');
      return;
    }
    if (event.target === event.currentTarget) {
      selectItem(null);
    }
  };

  const handleItemDoubleClick = useCallback(
    (item: ArtboardItemV1) => {
      interactionRef.current = null;
      setGuides([]);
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
      event.stopPropagation();
      event.preventDefault();
      const viewport = getRenderViewport();
      if (spacePressed && viewport) {
        flushTransientRuntime();
        selectItem(null);
        interactionRef.current = {
          kind: 'pan',
          pointerId: event.pointerId,
          originClientX: event.clientX,
          originClientY: event.clientY,
          viewport,
        };
        return;
      }
      selectItem(item.id);
      const rect = containerRef.current?.getBoundingClientRect();
      const currentBoard = boardRef.current;
      if (!rect || !viewport || !currentBoard) {
        return;
      }
      const point = toBoardPoint(
        event.clientX,
        event.clientY,
        rect,
        viewport.scale,
        viewport.offsetX,
        viewport.offsetY
      );
      interactionRef.current = {
        kind: 'move-item',
        pointerId: event.pointerId,
        itemId: item.id,
        item,
        originX: point.x,
        originY: point.y,
        originClientX: event.clientX,
        originClientY: event.clientY,
        startTransform: { ...transform },
        dragActivated: false,
        snapTargets: createMoveSnapTargetCache(currentBoard.items, item.id),
      };
    },
    [flushTransientRuntime, getRenderViewport, selectItem, spacePressed]
  );

  if (!board) {
    return <div className="artboard-empty">{t('artboard.empty')}</div>;
  }

  const renderViewport = transientViewport ?? board.viewport;
  const selectionZoomScale = Math.max(renderViewport.scale, 0.1);
  const selectionRingWidth = 4 / selectionZoomScale;
  const savingLabel = t('artboard.item.saving');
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
      previewUrl: previewUrls[item.id],
      isSavingItem: returnCommitState !== 'idle' && returnCommitItemId === item.id,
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
            >
              <Plus size={16} />
              <span>{t('artboard.toolbar.newCanvas')}</span>
            </button>
            <button
              className="tool-option-btn tool-option-btn--with-icon"
              onClick={handleDeleteSelected}
              disabled={!selectedItemId || canvasEntryBlocked}
              title={t('artboard.toolbar.delete')}
            >
              <Trash2 size={16} />
              <span>{t('artboard.toolbar.delete')}</span>
            </button>
            <button
              className="tool-option-btn tool-option-btn--with-icon"
              onClick={handleEnterSelectedCanvas}
              disabled={!selectedItemId || canvasEntryBlocked}
              title={t('artboard.toolbar.editCanvas')}
            >
              <PencilLine size={16} />
              <span>{t('artboard.toolbar.editCanvas')}</span>
            </button>
          </div>

          <div className="toolbar-spacer" />

          <div className="toolbar-section">
            <button
              className={`tool-option-btn tool-option-btn--with-icon ${board.snapEnabled ? 'active' : ''}`}
              onClick={handleToggleSnap}
              disabled={canvasEntryBlocked}
              title={t('artboard.toolbar.snap')}
            >
              <Magnet size={16} />
              <span>{t('artboard.toolbar.snap')}</span>
            </button>
            <button
              className={`tool-option-btn tool-option-btn--with-icon ${board.gridEnabled ? 'active' : ''}`}
              onClick={handleToggleGrid}
              disabled={canvasEntryBlocked}
              title={t('artboard.toolbar.grid')}
            >
              <Grid3x3 size={16} />
              <span>{t('artboard.toolbar.grid')}</span>
            </button>
          </div>

          <div className="toolbar-divider" />

          <div className="toolbar-section">
            <div className="toolbar-zoom-readout artboard-toolbar__zoom">
              {Math.round(renderViewport.scale * 100)}%
            </div>
          </div>
        </header>
      ) : null}

      <div
        ref={containerRef}
        className="artboard-canvas"
        style={{ backgroundColor }}
        onContextMenu={(event) => event.preventDefault()}
        onPointerDown={handleCanvasPointerDown}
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
              previewUrl={itemState.previewUrl}
              isSavingItem={itemState.isSavingItem}
              selectionRingWidth={itemState.selected ? selectionRingWidth : 0}
              savingLabel={savingLabel}
              canvasEntryBlocked={artboardInteractionsBlocked}
              hidePreview={itemState.isInlineEditingItem}
              inlineEditPlaceholder={itemState.isInlineEditingItem}
              inlineEditActive={itemState.isInlineEditingItem}
              onDoubleClickItem={handleItemDoubleClick}
              onStartMove={handleStartMove}
            />
          ))}
        </div>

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
