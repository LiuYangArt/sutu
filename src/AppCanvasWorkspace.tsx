import { Suspense, useEffect, useLayoutEffect, useMemo } from 'react';
import type { ArtboardCanvasEntryState, ArtboardLinkedSessionState } from '@/artboard/types';
import { LazyCanvas } from './appLazyComponents';
import { useArtboardStore } from './stores/artboard';
import { useViewportStore } from './stores/viewport';
import { getSafeDevicePixelRatio } from './components/Canvas/canvasGeometry';
import { useI18n } from './i18n';
import {
  finishActiveArtboardFlowAfterPaint,
  getActiveArtboardFlowId,
  markArtboardFlow,
} from '@/artboard/perf';

interface AppCanvasWorkspaceProps {
  isBackground: boolean;
  isOverlay: boolean;
  linkedSession: ArtboardLinkedSessionState | null;
  canvasEntryState: ArtboardCanvasEntryState;
  canvasHydrationError: string | null;
  presentationMode: 'standalone' | 'artboard-inline';
}

function isSameNumber(a: number, b: number): boolean {
  return Math.abs(a - b) < 0.0001;
}

function projectInlineViewport(args: {
  boardViewport: { scale: number; offsetX: number; offsetY: number };
  itemTransform: { x: number; y: number; scale: number };
  devicePixelRatio: number;
}): { scale: number; offsetX: number; offsetY: number } {
  const boardScale = args.boardViewport.scale;
  return {
    scale: boardScale * args.itemTransform.scale * args.devicePixelRatio,
    offsetX: args.boardViewport.offsetX + boardScale * args.itemTransform.x,
    offsetY: args.boardViewport.offsetY + boardScale * args.itemTransform.y,
  };
}

export function AppCanvasWorkspace(props: AppCanvasWorkspaceProps): JSX.Element {
  const { t } = useI18n();
  const board = useArtboardStore((s) => s.currentBoard);
  const setBoardViewport = useArtboardStore((s) => s.setViewport);
  const activeInlineItem = useMemo(() => {
    if (props.presentationMode !== 'artboard-inline' || !board || !props.linkedSession) {
      return null;
    }
    return board.items.find((item) => item.id === props.linkedSession?.itemId) ?? null;
  }, [board, props.linkedSession, props.presentationMode]);

  useLayoutEffect(() => {
    if (props.presentationMode !== 'artboard-inline') return;
    const flowId = getActiveArtboardFlowId('enter-canvas');
    markArtboardFlow(flowId, 'canvas-shell-committed');
    void finishActiveArtboardFlowAfterPaint(
      'enter-canvas',
      'enter click -> canvas shell painted',
      { item_id: props.linkedSession?.itemId ?? null },
      { finish: false }
    );
  }, [props.linkedSession?.itemId, props.presentationMode]);

  useLayoutEffect(() => {
    if (props.presentationMode !== 'artboard-inline' || !board || !activeInlineItem) {
      return;
    }
    const projectedViewport = projectInlineViewport({
      boardViewport: board.viewport,
      itemTransform: activeInlineItem.transform,
      devicePixelRatio: getSafeDevicePixelRatio(window),
    });
    const viewportState = useViewportStore.getState();
    if (
      isSameNumber(viewportState.scale, projectedViewport.scale) &&
      isSameNumber(viewportState.offsetX, projectedViewport.offsetX) &&
      isSameNumber(viewportState.offsetY, projectedViewport.offsetY) &&
      viewportState.pendingCenteringCanvasWidth === null &&
      viewportState.pendingCenteringCanvasHeight === null
    ) {
      return;
    }
    useViewportStore.setState({
      scale: projectedViewport.scale,
      offsetX: projectedViewport.offsetX,
      offsetY: projectedViewport.offsetY,
      pendingCenteringCanvasWidth: null,
      pendingCenteringCanvasHeight: null,
      pendingCenteringMode: 'center',
    });
  }, [activeInlineItem, board, props.presentationMode]);

  useEffect(() => {
    if (props.presentationMode !== 'artboard-inline' || !board || !activeInlineItem) {
      return;
    }

    const unsubscribe = useViewportStore.subscribe((viewportState, previousState) => {
      if (
        isSameNumber(viewportState.scale, previousState.scale) &&
        isSameNumber(viewportState.offsetX, previousState.offsetX) &&
        isSameNumber(viewportState.offsetY, previousState.offsetY)
      ) {
        return;
      }

      const devicePixelRatio = getSafeDevicePixelRatio(window);
      const itemScale = Math.max(activeInlineItem.transform.scale, 0.0001);
      const nextBoardScale = viewportState.scale / (itemScale * devicePixelRatio);
      const nextBoardViewport = {
        scale: nextBoardScale,
        offsetX: viewportState.offsetX - nextBoardScale * activeInlineItem.transform.x,
        offsetY: viewportState.offsetY - nextBoardScale * activeInlineItem.transform.y,
      };

      const latestBoard = useArtboardStore.getState().currentBoard;
      if (!latestBoard || latestBoard.boardId !== board.boardId) {
        return;
      }
      if (
        isSameNumber(latestBoard.viewport.scale, nextBoardViewport.scale) &&
        isSameNumber(latestBoard.viewport.offsetX, nextBoardViewport.offsetX) &&
        isSameNumber(latestBoard.viewport.offsetY, nextBoardViewport.offsetY)
      ) {
        return;
      }
      setBoardViewport(nextBoardViewport);
    });

    return () => {
      unsubscribe();
    };
  }, [activeInlineItem, board, props.presentationMode, setBoardViewport]);

  const showCanvasEntryOverlay =
    !props.isBackground &&
    props.linkedSession &&
    (props.canvasEntryState === 'shell-ready' ||
      props.canvasEntryState === 'hydrating-layers' ||
      props.canvasEntryState === 'failed');
  const canvasLoadingFallback = (
    <div className="canvas-entry-overlay">
      <div className="canvas-entry-overlay__card">
        <div className="canvas-entry-overlay__title">{t('artboard.canvasLoading.title')}</div>
        <div className="canvas-entry-overlay__message">{t('artboard.canvasLoading.preparing')}</div>
      </div>
    </div>
  );

  const workspaceClassName = [
    'workspace',
    props.isBackground ? 'workspace--background-canvas' : null,
    props.isOverlay ? 'workspace--overlay-canvas' : null,
    props.presentationMode === 'artboard-inline' ? 'workspace--inline-edit-canvas' : null,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <main className={workspaceClassName} aria-hidden={props.isBackground ? true : undefined}>
      <Suspense fallback={props.isBackground ? null : canvasLoadingFallback}>
        <LazyCanvas />
      </Suspense>
      {showCanvasEntryOverlay ? (
        <div
          className={`canvas-entry-overlay ${props.canvasEntryState === 'failed' ? 'is-error' : ''}`}
        >
          <div className="canvas-entry-overlay__card">
            <div className="canvas-entry-overlay__title">
              {props.canvasEntryState === 'failed'
                ? t('artboard.canvasLoading.failedTitle')
                : t('artboard.canvasLoading.title')}
            </div>
            <div className="canvas-entry-overlay__message">
              {props.canvasEntryState === 'failed'
                ? props.canvasHydrationError || t('artboard.canvasLoading.failedMessage')
                : props.canvasEntryState === 'hydrating-layers'
                  ? t('artboard.canvasLoading.hydrating')
                  : t('artboard.canvasLoading.loadingProject')}
            </div>
          </div>
        </div>
      ) : null}
    </main>
  );
}
