import { memo, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import type { ArtboardItemV1 } from '@/artboard/types';

type ArtboardItemLabelPlacement = 'inside' | 'outside-top-left';

function buildItemClassName(args: {
  selected: boolean;
  isSavingItem: boolean;
  isTransforming: boolean;
  isInlineEditPlaceholder: boolean;
}): string {
  const classNames = ['artboard-item'];
  if (args.selected) {
    classNames.push('is-selected');
  }
  if (args.isSavingItem) {
    classNames.push('is-saving');
  }
  if (args.isTransforming) {
    classNames.push('is-transforming');
  }
  if (args.isInlineEditPlaceholder) {
    classNames.push('is-inline-edit-placeholder');
  }
  return classNames.join(' ');
}

interface ArtboardItemCardProps {
  item: ArtboardItemV1;
  transform: ArtboardItemV1['transform'];
  selected: boolean;
  previewUrl: string | undefined;
  isSavingItem: boolean;
  selectionRingWidth: number;
  savingLabel: string;
  canvasEntryBlocked: boolean;
  hidePreview?: boolean;
  hideLabel?: boolean;
  labelPlacement?: ArtboardItemLabelPlacement;
  inlineEditPlaceholder?: boolean;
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
  const hideLabel = props.hideLabel === true;
  const labelPlacement = props.labelPlacement ?? 'inside';
  const inlineEditPlaceholder = props.inlineEditPlaceholder === true;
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
        isTransforming,
        isInlineEditPlaceholder: inlineEditPlaceholder,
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
      {props.previewUrl && !hidePreview ? (
        <img src={props.previewUrl} alt={props.item.name} draggable={false} />
      ) : null}
      {props.isSavingItem ? (
        <div className="artboard-item__saving-indicator" aria-live="polite">
          {props.savingLabel}
        </div>
      ) : null}
      {!hideLabel ? (
        <div
          className={[
            'artboard-item__label',
            labelPlacement === 'outside-top-left' ? 'artboard-item__label--outside-top-left' : null,
          ]
            .filter(Boolean)
            .join(' ')}
        >
          {props.item.name}
        </div>
      ) : null}
    </div>
  );
});
