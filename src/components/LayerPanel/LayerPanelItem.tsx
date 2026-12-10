import { memo, useEffect, useRef, useState } from 'react';
import { Eye, EyeOff, GripVertical, Lock } from 'lucide-react';
import { useI18n } from '@/i18n';

export interface LayerItemProps {
  layer: {
    id: string;
    name: string;
    visible: boolean;
    locked: boolean;
    thumbnail?: string;
  };
  isActive: boolean;
  isSelected: boolean;
  isEditing: boolean;
  isDragging: boolean;
  isDropTarget: boolean;
  thumbDimensions: { width: number; height: number };
  onActivate: (id: string, e: React.MouseEvent) => void;
  onLoadAlphaSelection: (id: string) => void;
  onToggleVisibility: (id: string, e?: React.MouseEvent) => void;
  onVisibilityPointerDown?: (id: string, e: React.PointerEvent) => void;
  onVisibilityPointerEnter?: (id: string) => void;
  onContextMenu: (e: React.MouseEvent, id: string) => void;
  onDragStart: (e: React.DragEvent, id: string) => void;
  onDragOver: (e: React.DragEvent, id: string) => void;
  onDrop: (e: React.DragEvent, id: string) => void;
  onDragLeave: () => void;
  onDragEnd: () => void;
  onRenameComplete: (id: string, newName: string) => void;
  onRenameCancel: () => void;
  onStartEditing: (id: string) => void;
}

export const LayerItem = memo(function LayerItem({
  layer,
  isActive,
  isSelected,
  isEditing,
  isDragging,
  isDropTarget,
  thumbDimensions,
  onActivate,
  onLoadAlphaSelection,
  onToggleVisibility,
  onVisibilityPointerDown,
  onVisibilityPointerEnter,
  onContextMenu,
  onDragStart,
  onDragOver,
  onDrop,
  onDragLeave,
  onDragEnd,
  onRenameComplete,
  onRenameCancel,
  onStartEditing,
}: LayerItemProps) {
  const { t } = useI18n();
  const dragFromHandleRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const [editValue, setEditValue] = useState(layer.name);

  useEffect(() => {
    if (isEditing && inputRef.current) {
      setEditValue(layer.name);
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [isEditing, layer.name]);

  const handleInputKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      onRenameComplete(layer.id, editValue);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onRenameCancel();
    }
  };

  const handleInputBlur = () => {
    onRenameComplete(layer.id, editValue);
  };

  return (
    <div
      className={`layer-item ${isActive ? 'active' : ''} ${isSelected ? 'selected' : ''} ${
        isDragging ? 'dragging' : ''
      } ${isDropTarget ? 'drop-target' : ''} ${layer.locked ? 'locked' : ''}`}
      data-testid="layer-item"
      draggable
      onMouseDown={(e) => {
        const target = e.target as HTMLElement;
        dragFromHandleRef.current = !!target.closest('.drag-handle');
      }}
      onDragStart={(e) => {
        if (!dragFromHandleRef.current) {
          e.preventDefault();
          return;
        }
        onDragStart(e, layer.id);
      }}
      onDragOver={(e) => onDragOver(e, layer.id)}
      onDragLeave={onDragLeave}
      onDrop={(e) => onDrop(e, layer.id)}
      onDragEnd={onDragEnd}
      onClick={(e) => onActivate(layer.id, e)}
      onDoubleClick={(e) => {
        e.stopPropagation();
        onStartEditing(layer.id);
      }}
      onContextMenu={(e) => onContextMenu(e, layer.id)}
    >
      <div className="drag-handle">
        <GripVertical size={14} />
      </div>

      <button
        type="button"
        className={`visibility-toggle ${layer.visible ? 'visible' : 'hidden'}`}
        data-testid="layer-visibility-toggle"
        draggable={false}
        onPointerDown={(e) => {
          if (e.button !== 0 || e.altKey) return;
          e.stopPropagation();
          onVisibilityPointerDown?.(layer.id, e);
        }}
        onPointerEnter={() => {
          onVisibilityPointerEnter?.(layer.id);
        }}
        onClick={(e) => {
          e.stopPropagation();
          onToggleVisibility(layer.id, e);
        }}
        title={
          layer.visible ? t('layerPanel.layerItem.hideLayer') : t('layerPanel.layerItem.showLayer')
        }
      >
        {layer.visible ? <Eye size={14} /> : <EyeOff size={14} />}
      </button>

      <div
        className="layer-thumbnail"
        data-testid="layer-thumbnail"
        draggable={false}
        style={{
          width: thumbDimensions.width,
          height: thumbDimensions.height,
        }}
        onClick={(e) => {
          // Load-selection-from-alpha gesture: exactly Ctrl/Cmd + primary click.
          // Anything else bubbles up to the row handler (activate / multi
          // select / range select) untouched.
          if (e.button === 0 && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
            e.preventDefault();
            e.stopPropagation();
            onLoadAlphaSelection(layer.id);
          }
        }}
      >
        {layer.thumbnail && <img src={layer.thumbnail} alt={layer.name} draggable={false} />}
      </div>

      {isEditing ? (
        <input
          ref={inputRef}
          className="layer-name-input"
          type="text"
          value={editValue}
          onChange={(e) => setEditValue(e.target.value)}
          onKeyDown={handleInputKeyDown}
          onBlur={handleInputBlur}
          onClick={(e) => e.stopPropagation()}
          draggable={false}
        />
      ) : (
        <span className="layer-name" data-testid="layer-name" draggable={false}>
          {layer.name}
        </span>
      )}

      {layer.locked && <Lock size={12} className="lock-indicator" />}
    </div>
  );
});

const MAX_THUMB_HEIGHT = 32;
const MAX_THUMB_WIDTH = 80;

export function calculateThumbnailDimensions(
  width: number,
  height: number
): { width: number; height: number } {
  const aspectRatio = width / height;
  const thumbHeight = MAX_THUMB_HEIGHT;
  const thumbWidth = Math.max(
    MAX_THUMB_HEIGHT,
    Math.min(MAX_THUMB_HEIGHT * aspectRatio, MAX_THUMB_WIDTH)
  );

  return { width: thumbWidth, height: thumbHeight };
}
