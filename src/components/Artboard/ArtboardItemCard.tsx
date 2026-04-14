import { memo, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import type { ArtboardItemSyncStatus, ArtboardItemV1 } from '@/artboard/types';

function buildItemClassName(args: {
  selected: boolean;
  isSavingItem: boolean;
  syncStatus: ArtboardItemSyncStatus | null;
  isTransforming: boolean;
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
  if (args.isTransforming) {
    classNames.push('is-transforming');
  }
  return classNames.join(' ');
}

interface ArtboardItemCardProps {
  item: ArtboardItemV1;
  transform: ArtboardItemV1['transform'];
  selected: boolean;
  previewUrl: string | undefined;
  syncStatus: ArtboardItemSyncStatus | null;
  isSavingItem: boolean;
  selectionRingWidth: number;
  savingLabel: string;
  canvasEntryBlocked: boolean;
  onDoubleClickItem: (item: ArtboardItemV1) => void;
  onPointerEnterItem: (item: ArtboardItemV1) => void;
  onStartMove: (
    event: ReactPointerEvent<HTMLDivElement>,
    item: ArtboardItemV1,
    transform: ArtboardItemV1['transform']
  ) => void;
  onStartScale: (
    event: ReactPointerEvent<HTMLButtonElement>,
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
        isSavingItem: props.isSavingItem,
        syncStatus: props.syncStatus,
        isTransforming,
      })}
      style={itemStyle}
      onPointerEnter={() => {
        props.onPointerEnterItem(props.item);
      }}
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
      {props.previewUrl ? (
        <img src={props.previewUrl} alt={props.item.name} draggable={false} />
      ) : null}
      {props.isSavingItem ? (
        <div className="artboard-item__saving-indicator" aria-live="polite">
          {props.savingLabel}
        </div>
      ) : null}
      <div className="artboard-item__label">{props.item.name}</div>
      {props.syncStatus && !props.isSavingItem ? (
        <div
          className={`artboard-item__sync-indicator artboard-item__sync-indicator--${props.syncStatus.state}`}
          aria-hidden="true"
        />
      ) : null}
      {props.selected ? (
        <button
          className="artboard-item__scale-handle"
          onPointerDown={(event) => {
            if (props.canvasEntryBlocked) {
              return;
            }
            event.stopPropagation();
            props.onStartScale(event, props.item, props.transform);
          }}
        />
      ) : null}
    </div>
  );
});
