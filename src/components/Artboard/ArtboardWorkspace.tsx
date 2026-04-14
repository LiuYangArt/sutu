import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Grid3x3, Magnet, PencilLine, Plus, Trash2 } from 'lucide-react';
import { AppMenu } from '@/components/Toolbar';
import { useArtboardStore } from '@/stores/artboard';
import { useI18n } from '@/i18n';
import {
  computeViewportForItemBounds,
  getDefaultGridSize,
  getDisplayedHeight,
  getDisplayedWidth,
} from '@/artboard/utils';
import { hasExceededArtboardItemDragThreshold } from '@/components/Artboard/interactionUtils';
import type { ArtboardItemSyncStatus, ArtboardItemV1 } from '@/artboard/types';
import { useSettingsStore } from '@/stores/settings';
import './ArtboardWorkspace.css';

type InteractionState =
  | {
      kind: 'pan';
      pointerId: number;
      originX: number;
      originY: number;
      viewportOffsetX: number;
      viewportOffsetY: number;
    }
  | {
      kind: 'move-item';
      pointerId: number;
      itemId: string;
      originX: number;
      originY: number;
      originClientX: number;
      originClientY: number;
      startX: number;
      startY: number;
      dragActivated: boolean;
    }
  | {
      kind: 'scale-item';
      pointerId: number;
      itemId: string;
      originX: number;
      originY: number;
      startScale: number;
      documentWidth: number;
      documentHeight: number;
    }
  | {
      kind: 'zoom-drag';
      pointerId: number;
      originY: number;
      startScale: number;
      centerX: number;
      centerY: number;
    };

interface GuideLine {
  axis: 'x' | 'y';
  value: number;
}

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

function snapValue(value: number, gridSize: number): number {
  return Math.round(value / gridSize) * gridSize;
}

function collectMoveSnap(args: {
  item: ArtboardItemV1;
  items: ArtboardItemV1[];
  proposedX: number;
  proposedY: number;
  gridEnabled: boolean;
  snapEnabled: boolean;
}): { x: number; y: number; guides: GuideLine[] } {
  if (!args.snapEnabled) {
    return { x: args.proposedX, y: args.proposedY, guides: [] };
  }

  const guides: GuideLine[] = [];
  let nextX = args.proposedX;
  let nextY = args.proposedY;
  const threshold = 12;
  const gridSize = getDefaultGridSize();

  if (args.gridEnabled) {
    const snappedX = snapValue(nextX, gridSize);
    const snappedY = snapValue(nextY, gridSize);
    if (Math.abs(snappedX - nextX) <= threshold) {
      nextX = snappedX;
      guides.push({ axis: 'x', value: snappedX });
    }
    if (Math.abs(snappedY - nextY) <= threshold) {
      nextY = snappedY;
      guides.push({ axis: 'y', value: snappedY });
    }
  }

  const itemWidth = getDisplayedWidth(args.item);
  const itemHeight = getDisplayedHeight(args.item);
  const candidateXs = [nextX, nextX + itemWidth * 0.5, nextX + itemWidth];
  const candidateYs = [nextY, nextY + itemHeight * 0.5, nextY + itemHeight];

  for (const other of args.items) {
    if (other.id === args.item.id) continue;
    const otherWidth = getDisplayedWidth(other);
    const otherHeight = getDisplayedHeight(other);
    const targetXs = [
      other.transform.x,
      other.transform.x + otherWidth * 0.5,
      other.transform.x + otherWidth,
    ];
    const targetYs = [
      other.transform.y,
      other.transform.y + otherHeight * 0.5,
      other.transform.y + otherHeight,
    ];

    for (let index = 0; index < candidateXs.length; index += 1) {
      const candidate = candidateXs[index]!;
      const match = targetXs.find((target) => Math.abs(target - candidate) <= threshold);
      if (match !== undefined) {
        nextX += match - candidate;
        guides.push({ axis: 'x', value: match });
        break;
      }
    }

    for (let index = 0; index < candidateYs.length; index += 1) {
      const candidate = candidateYs[index]!;
      const match = targetYs.find((target) => Math.abs(target - candidate) <= threshold);
      if (match !== undefined) {
        nextY += match - candidate;
        guides.push({ axis: 'y', value: match });
        break;
      }
    }
  }

  return { x: nextX, y: nextY, guides };
}

function collectScaleSnap(args: {
  item: ArtboardItemV1;
  items: ArtboardItemV1[];
  nextScale: number;
  snapEnabled: boolean;
}): number {
  if (!args.snapEnabled) {
    return args.nextScale;
  }
  const threshold = 12;
  let bestScale = args.nextScale;
  const nextWidth = args.item.documentSize.width * args.nextScale;
  const nextHeight = args.item.documentSize.height * args.nextScale;

  for (const other of args.items) {
    if (other.id === args.item.id) continue;
    const otherWidth = getDisplayedWidth(other);
    const otherHeight = getDisplayedHeight(other);
    if (Math.abs(otherWidth - nextWidth) <= threshold) {
      bestScale = otherWidth / args.item.documentSize.width;
    }
    if (Math.abs(otherHeight - nextHeight) <= threshold) {
      bestScale = otherHeight / args.item.documentSize.height;
    }
  }

  return bestScale;
}

function buildItemClassName(args: {
  selected: boolean;
  isSavingItem: boolean;
  syncStatus: ArtboardItemSyncStatus | null;
}): string {
  const classNames = ['artboard-item'];
  if (args.selected) {
    classNames.push('is-selected');
  }
  if (args.isSavingItem) {
    classNames.push('is-saving');
  }
  if (args.syncStatus?.state === 'retrying') {
    classNames.push('is-retrying');
  }
  if (args.syncStatus?.state === 'unsynced') {
    classNames.push('is-unsynced');
  }
  return classNames.join(' ');
}

export function ArtboardWorkspace(): JSX.Element {
  const { t } = useI18n();
  const board = useArtboardStore((s) => s.currentBoard);
  const selectedItemId = useArtboardStore((s) => s.selectedItemId);
  const previewUrls = useArtboardStore((s) => s.previewUrls);
  const itemSyncStatuses = useArtboardStore((s) => s.itemSyncStatuses);
  const setWorkspaceSize = useArtboardStore((s) => s.setWorkspaceSize);
  const setViewport = useArtboardStore((s) => s.setViewport);
  const zoomViewport = useArtboardStore((s) => s.zoomViewport);
  const selectItem = useArtboardStore((s) => s.selectItem);
  const updateItemTransform = useArtboardStore((s) => s.updateItemTransform);
  const createCanvasFromBoard = useArtboardStore((s) => s.createCanvasFromBoard);
  const deleteSelected = useArtboardStore((s) => s.deleteSelected);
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
  const zoomViewportRef = useRef(zoomViewport);
  const previousBoardSnapshotRef = useRef<{ boardId: string | null; itemCount: number }>({
    boardId: null,
    itemCount: 0,
  });
  const wheelFrameRef = useRef<number | null>(null);
  const wheelDeltaRef = useRef(0);
  const wheelCursorRef = useRef({ clientX: 0, clientY: 0 });
  const [guides, setGuides] = useState<GuideLine[]>([]);
  const canvasEntryBlocked = returnCommitState !== 'idle' || canvasEntryState !== 'idle';

  useEffect(() => {
    boardRef.current = board;
  }, [board]);

  useEffect(() => {
    zoomViewportRef.current = zoomViewport;
  }, [zoomViewport]);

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
    const handlePointerMove = (event: PointerEvent) => {
      const interaction = interactionRef.current;
      if (!interaction || !board || !containerRef.current) return;
      if (event.pointerId !== interaction.pointerId) return;
      const rect = containerRef.current.getBoundingClientRect();
      const boardPoint = toBoardPoint(
        event.clientX,
        event.clientY,
        rect,
        board.viewport.scale,
        board.viewport.offsetX,
        board.viewport.offsetY
      );

      if (interaction.kind === 'pan') {
        setViewport({
          scale: board.viewport.scale,
          offsetX: interaction.viewportOffsetX + (event.clientX - interaction.originX),
          offsetY: interaction.viewportOffsetY + (event.clientY - interaction.originY),
        });
        return;
      }

      if (interaction.kind === 'zoom-drag') {
        const delta = (interaction.originY - event.clientY) * 0.01;
        zoomViewport(
          interaction.startScale * (1 + delta),
          interaction.centerX,
          interaction.centerY
        );
        return;
      }

      const item = board.items.find((candidate) => candidate.id === interaction.itemId);
      if (!item) return;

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
        const snapped = collectMoveSnap({
          item,
          items: board.items,
          proposedX: interaction.startX + deltaX,
          proposedY: interaction.startY + deltaY,
          gridEnabled: board.gridEnabled,
          snapEnabled: board.snapEnabled,
        });
        updateItemTransform(item.id, { x: snapped.x, y: snapped.y });
        setGuides(snapped.guides);
        return;
      }

      const deltaX = boardPoint.x - interaction.originX;
      const deltaY = boardPoint.y - interaction.originY;
      const dominantDelta = Math.max(
        deltaX / interaction.documentWidth,
        deltaY / interaction.documentHeight
      );
      const snappedScale = collectScaleSnap({
        item,
        items: board.items,
        nextScale: Math.max(0.1, interaction.startScale + dominantDelta),
        snapEnabled: board.snapEnabled,
      });
      updateItemTransform(item.id, { scale: snappedScale });
      setGuides([]);
    };

    const handlePointerUp = (event: PointerEvent) => {
      const interaction = interactionRef.current;
      if (interaction && event.pointerId !== interaction.pointerId) return;
      interactionRef.current = null;
      setGuides([]);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
    };
  }, [board, setViewport, updateItemTransform, zoomViewport]);

  useEffect(() => {
    const container = containerRef.current;
    if (!board || !container) return;

    const flushWheelZoom = () => {
      wheelFrameRef.current = null;
      const currentBoard = boardRef.current;
      const pendingDeltaY = wheelDeltaRef.current;
      if (!currentBoard || pendingDeltaY === 0) {
        wheelDeltaRef.current = 0;
        return;
      }

      wheelDeltaRef.current = 0;
      const rect = container.getBoundingClientRect();
      const { clientX, clientY } = wheelCursorRef.current;
      const pointerX = clientX - rect.left;
      const pointerY = clientY - rect.top;
      const scaleFactor = Math.exp(-pendingDeltaY * 0.0015);
      zoomViewportRef.current(currentBoard.viewport.scale * scaleFactor, pointerX, pointerY);
    };

    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      wheelDeltaRef.current += event.deltaY;
      wheelCursorRef.current = {
        clientX: event.clientX,
        clientY: event.clientY,
      };
      if (wheelFrameRef.current === null) {
        wheelFrameRef.current = window.requestAnimationFrame(flushWheelZoom);
      }
    };

    container.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      container.removeEventListener('wheel', handleWheel);
      if (wheelFrameRef.current !== null) {
        window.cancelAnimationFrame(wheelFrameRef.current);
        wheelFrameRef.current = null;
      }
      wheelDeltaRef.current = 0;
    };
  }, [Boolean(board)]);

  if (!board) {
    return <div className="artboard-empty">{t('artboard.empty')}</div>;
  }

  const startPan = (event: ReactPointerEvent<HTMLDivElement>, mode: 'pan' | 'zoom-drag') => {
    if (!board) return;
    if (mode === 'pan') {
      interactionRef.current = {
        kind: 'pan',
        pointerId: event.pointerId,
        originX: event.clientX,
        originY: event.clientY,
        viewportOffsetX: board.viewport.offsetX,
        viewportOffsetY: board.viewport.offsetY,
      };
      return;
    }
    interactionRef.current = {
      kind: 'zoom-drag',
      pointerId: event.pointerId,
      originY: event.clientY,
      startScale: board.viewport.scale,
      centerX: event.clientX - event.currentTarget.getBoundingClientRect().left,
      centerY: event.clientY - event.currentTarget.getBoundingClientRect().top,
    };
  };

  const handleCanvasPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (canvasEntryBlocked) return;
    if (event.button === 2 || (event.button === 0 && event.altKey && event.shiftKey)) {
      event.preventDefault();
      selectItem(null);
      startPan(event, 'pan');
      return;
    }
    if (event.button === 0 && event.ctrlKey && event.altKey) {
      event.preventDefault();
      startPan(event, 'zoom-drag');
      return;
    }
    if (event.target === event.currentTarget) {
      selectItem(null);
    }
  };

  const selectionZoomScale = Math.max(board.viewport.scale, 0.1);
  const selectionRingWidth = 4 / selectionZoomScale;

  return (
    <div className="artboard-shell">
      <header className="toolbar">
        <AppMenu />

        <div className="toolbar-divider" />

        <div className="toolbar-section">
          <button
            className="tool-option-btn tool-option-btn--with-icon"
            onClick={() => void createCanvasFromBoard()}
            disabled={canvasEntryBlocked}
            title={t('artboard.toolbar.newCanvas')}
          >
            <Plus size={16} />
            <span>{t('artboard.toolbar.newCanvas')}</span>
          </button>
          <button
            className="tool-option-btn tool-option-btn--with-icon"
            onClick={() => void deleteSelected()}
            disabled={!selectedItemId || canvasEntryBlocked}
            title={t('artboard.toolbar.delete')}
          >
            <Trash2 size={16} />
            <span>{t('artboard.toolbar.delete')}</span>
          </button>
          <button
            className="tool-option-btn tool-option-btn--with-icon"
            onClick={() => void enterSelectedCanvas()}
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
            onClick={toggleSnap}
            disabled={canvasEntryBlocked}
            title={t('artboard.toolbar.snap')}
          >
            <Magnet size={16} />
            <span>{t('artboard.toolbar.snap')}</span>
          </button>
          <button
            className={`tool-option-btn tool-option-btn--with-icon ${board.gridEnabled ? 'active' : ''}`}
            onClick={toggleGrid}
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
            {Math.round(board.viewport.scale * 100)}%
          </div>
        </div>
      </header>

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
              backgroundSize: `${getDefaultGridSize() * board.viewport.scale}px ${getDefaultGridSize() * board.viewport.scale}px`,
              backgroundPosition: `${board.viewport.offsetX}px ${board.viewport.offsetY}px`,
            }}
          />
        ) : null}

        <div
          className="artboard-world"
          style={{
            transform: `translate(${board.viewport.offsetX}px, ${board.viewport.offsetY}px) scale(${board.viewport.scale})`,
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

          {board.items.map((item) => {
            const selected = item.id === selectedItemId;
            const previewUrl = previewUrls[item.id];
            const syncStatus = itemSyncStatuses[item.id] ?? null;
            const isSavingItem = returnCommitState !== 'idle' && returnCommitItemId === item.id;
            const itemStyle = {
              transform: `translate(${item.transform.x}px, ${item.transform.y}px)`,
              width: `${getDisplayedWidth(item)}px`,
              height: `${getDisplayedHeight(item)}px`,
              '--artboard-selection-ring-width': `${selectionRingWidth}px`,
            } as CSSProperties;
            return (
              <div
                key={item.id}
                className={buildItemClassName({
                  selected,
                  isSavingItem,
                  syncStatus,
                })}
                style={itemStyle}
                onDoubleClick={() => {
                  if (canvasEntryBlocked) return;
                  interactionRef.current = null;
                  selectItem(item.id);
                  void enterSelectedCanvas();
                }}
                onPointerDown={(event) => {
                  if (event.button !== 0 || canvasEntryBlocked) return;
                  event.stopPropagation();
                  selectItem(item.id);
                  const rect = containerRef.current?.getBoundingClientRect();
                  if (!rect) return;
                  const point = toBoardPoint(
                    event.clientX,
                    event.clientY,
                    rect,
                    board.viewport.scale,
                    board.viewport.offsetX,
                    board.viewport.offsetY
                  );
                  interactionRef.current = {
                    kind: 'move-item',
                    pointerId: event.pointerId,
                    itemId: item.id,
                    originX: point.x,
                    originY: point.y,
                    originClientX: event.clientX,
                    originClientY: event.clientY,
                    startX: item.transform.x,
                    startY: item.transform.y,
                    dragActivated: false,
                  };
                }}
              >
                {previewUrl ? <img src={previewUrl} alt={item.name} draggable={false} /> : null}
                {isSavingItem ? (
                  <div className="artboard-item__saving-indicator" aria-live="polite">
                    {t('artboard.item.saving')}
                  </div>
                ) : null}
                <div className="artboard-item__label">{item.name}</div>
                {syncStatus && !isSavingItem ? (
                  <div
                    className={`artboard-item__sync-indicator artboard-item__sync-indicator--${syncStatus.state}`}
                    aria-hidden="true"
                  />
                ) : null}
                {selected ? (
                  <button
                    className="artboard-item__scale-handle"
                    onPointerDown={(event) => {
                      if (canvasEntryBlocked) return;
                      event.stopPropagation();
                      const rect = containerRef.current?.getBoundingClientRect();
                      if (!rect) return;
                      const point = toBoardPoint(
                        event.clientX,
                        event.clientY,
                        rect,
                        board.viewport.scale,
                        board.viewport.offsetX,
                        board.viewport.offsetY
                      );
                      interactionRef.current = {
                        kind: 'scale-item',
                        pointerId: event.pointerId,
                        itemId: item.id,
                        originX: point.x,
                        originY: point.y,
                        startScale: item.transform.scale,
                        documentWidth: item.documentSize.width,
                        documentHeight: item.documentSize.height,
                      };
                    }}
                    aria-label={t('artboard.item.scale')}
                  />
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
