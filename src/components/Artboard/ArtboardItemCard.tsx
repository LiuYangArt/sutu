import {
  memo,
  useLayoutEffect,
  useRef,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { ArtboardItemV1 } from '@/artboard/types';

function buildItemClassName(args: {
  selected: boolean;
  isTransforming: boolean;
  isInlineEditPlaceholder: boolean;
  isInlineEditActive: boolean;
}): string {
  const classNames = ['artboard-item'];
  if (args.selected) {
    classNames.push('is-selected');
  }
  if (args.isTransforming) {
    classNames.push('is-transforming');
  }
  if (args.isInlineEditPlaceholder) {
    classNames.push('is-inline-edit-placeholder');
  }
  if (args.isInlineEditActive) {
    classNames.push('is-inline-edit-active');
  }
  return classNames.join(' ');
}

function ArtboardLivePreviewCanvas(props: { sourceCanvas: HTMLCanvasElement }): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useLayoutEffect(() => {
    const targetCanvas = canvasRef.current;
    if (!targetCanvas) {
      return;
    }
    const sourceCanvas = props.sourceCanvas;
    if (targetCanvas.width !== sourceCanvas.width) {
      targetCanvas.width = sourceCanvas.width;
    }
    if (targetCanvas.height !== sourceCanvas.height) {
      targetCanvas.height = sourceCanvas.height;
    }
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = targetCanvas.getContext('2d');
    } catch {
      return;
    }
    if (!ctx) {
      return;
    }
    ctx.clearRect(0, 0, targetCanvas.width, targetCanvas.height);
    ctx.drawImage(sourceCanvas, 0, 0);
  }, [props.sourceCanvas]);

  return <canvas ref={canvasRef} data-artboard-live-preview="true" />;
}

interface ArtboardItemCardProps {
  item: ArtboardItemV1;
  transform: ArtboardItemV1['transform'];
  selected: boolean;
  displayPreviewCanvas?: HTMLCanvasElement;
  previewUrl: string | undefined;
  selectionRingWidth: number;
  canvasEntryBlocked: boolean;
  hidePreview?: boolean;
  inlineEditPlaceholder?: boolean;
  inlineEditActive?: boolean;
  onDoubleClickItem: (item: ArtboardItemV1) => void;
  onStartMove: (
    event: ReactPointerEvent<HTMLDivElement>,
    item: ArtboardItemV1,
    transform: ArtboardItemV1['transform']
  ) => void;
}

export const ArtboardItemCard = memo(function ArtboardItemCard(
  props: ArtboardItemCardProps
): JSX.Element {
  const width = props.item.documentSize.width * props.transform.scale;
  const height = props.item.documentSize.height * props.transform.scale;
  const isTransforming = props.transform !== props.item.transform;
  const hidePreview = props.hidePreview === true;
  const hasLivePreviewCanvas = Boolean(props.displayPreviewCanvas);
  const inlineEditPlaceholder = props.inlineEditPlaceholder === true;
  const inlineEditActive = props.inlineEditActive === true;
  const itemStyle = {
    transform: `translate3d(${props.transform.x}px, ${props.transform.y}px, 0)`,
    width: `${width}px`,
    height: `${height}px`,
    '--artboard-selection-ring-width': `${props.selectionRingWidth}px`,
    willChange: isTransforming ? 'transform' : undefined,
  } as CSSProperties;

  return (
    <div
      data-artboard-item-id={props.item.id}
      className={buildItemClassName({
        selected: props.selected,
        isTransforming,
        isInlineEditPlaceholder: inlineEditPlaceholder,
        isInlineEditActive: inlineEditActive,
      })}
      style={itemStyle}
      onDoubleClick={() => {
        if (props.canvasEntryBlocked) {
          return;
        }
        props.onDoubleClickItem(props.item);
      }}
      onPointerDown={(event) => {
        if (event.button !== 0 || props.canvasEntryBlocked) {
          return;
        }
        props.onStartMove(event, props.item, props.transform);
      }}
    >
      {hasLivePreviewCanvas && !hidePreview ? (
        <ArtboardLivePreviewCanvas sourceCanvas={props.displayPreviewCanvas!} />
      ) : props.previewUrl && !hidePreview ? (
        <img src={props.previewUrl} alt={props.item.name} draggable={false} />
      ) : null}
    </div>
  );
});
