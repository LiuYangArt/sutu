import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Blend, Move, Square, SquareDashed, X, Eye, EyeOff } from 'lucide-react';
import { executeCommandById } from '@/commands/runtime';
import { useI18n } from '@/i18n';
import { useShortcutLabel } from '@/shortcuts/store';
import { useSelectionStore } from '@/stores/selection';
import { subscribeGlobalContextMenuOpened } from '@/utils/contextMenuBus';
import { useViewportClampedPosition } from '@/hooks/useViewportClampedPosition';

interface SelectionContextMenuProps {
  open: boolean;
  x: number;
  y: number;
  canDeselect: boolean;
  canCancel: boolean;
  onClose: () => void;
}

function SelectionContextMenuContent({
  x,
  y,
  canDeselect,
  canCancel,
  onClose,
}: Omit<SelectionContextMenuProps, 'open'>): JSX.Element {
  const { t } = useI18n();
  const menuRef = useRef<HTMLDivElement | null>(null);
  const clampedPosition = useViewportClampedPosition(menuRef, x, y, true, {
    width: 240,
    height: 224,
  });
  const shortcutFreeTransform = useShortcutLabel('transform.free');
  const shortcutSelectAll = useShortcutLabel('selection.selectAll');
  const shortcutDeselectAll = useShortcutLabel('selection.deselectAll');
  const shortcutFeather = useShortcutLabel('selection.feather');
  const shortcutToggleMarchingAnts = useShortcutLabel('selection.toggleMarchingAnts');
  const shortcutCancel = useShortcutLabel('selection.cancel');
  const showMarchingAnts = useSelectionStore((state) => state.showMarchingAnts);

  useEffect(() => {
    const handleOutsidePointerDown = (event: PointerEvent): void => {
      const menu = menuRef.current;
      if (menu && event.target instanceof Node && menu.contains(event.target)) return;
      onClose();
    };

    const handleEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      onClose();
    };

    window.addEventListener('pointerdown', handleOutsidePointerDown, true);
    window.addEventListener('keydown', handleEscape);
    return () => {
      window.removeEventListener('pointerdown', handleOutsidePointerDown, true);
      window.removeEventListener('keydown', handleEscape);
    };
  }, [onClose]);

  useEffect(() => {
    return subscribeGlobalContextMenuOpened('canvas-selection', onClose);
  }, [onClose]);

  const runCommand = (commandId: string): void => {
    executeCommandById(commandId);
    onClose();
  };

  return createPortal(
    <div
      ref={menuRef}
      className="layer-context-menu"
      style={{
        position: 'fixed',
        left: clampedPosition.left,
        top: clampedPosition.top,
      }}
      onPointerDown={(event) => {
        event.stopPropagation();
      }}
      onContextMenu={(event) => {
        event.preventDefault();
      }}
    >
      <button
        type="button"
        className="context-menu-item"
        onClick={() => runCommand('transform.free')}
      >
        <Move size={14} />
        <span>{t('layerPanel.contextMenu.freeTransform')}</span>
        <span className="context-menu-shortcut">{shortcutFreeTransform}</span>
      </button>
      <button
        type="button"
        className="context-menu-item"
        onClick={() => runCommand('selection.selectAll')}
      >
        <SquareDashed size={14} />
        <span>{t('commands.selection.selectAll')}</span>
        <span className="context-menu-shortcut">{shortcutSelectAll}</span>
      </button>
      {canDeselect && (
        <>
          <div className="context-menu-divider" />
          <button
            type="button"
            className="context-menu-item"
            onClick={() => runCommand('selection.deselectAll')}
          >
            <Square size={14} />
            <span>{t('commands.selection.deselectAll')}</span>
            <span className="context-menu-shortcut">{shortcutDeselectAll}</span>
          </button>
          <button
            type="button"
            className="context-menu-item"
            onClick={() => runCommand('selection.feather')}
          >
            <Blend size={14} />
            <span>{t('commands.selection.feather')}</span>
            <span className="context-menu-shortcut">{shortcutFeather}</span>
          </button>
          <button
            type="button"
            className="context-menu-item"
            onClick={() => runCommand('selection.toggleMarchingAnts')}
          >
            {showMarchingAnts ? <EyeOff size={14} /> : <Eye size={14} />}
            <span>
              {showMarchingAnts
                ? t('commands.selection.hideMarchingAnts')
                : t('commands.selection.showMarchingAnts')}
            </span>
            <span className="context-menu-shortcut">{shortcutToggleMarchingAnts}</span>
          </button>
        </>
      )}
      {canCancel && (
        <button
          type="button"
          className="context-menu-item"
          onClick={() => runCommand('selection.cancel')}
        >
          <X size={14} />
          <span>{t('commands.selection.cancel')}</span>
          <span className="context-menu-shortcut">{shortcutCancel}</span>
        </button>
      )}
    </div>,
    document.body
  );
}

export function SelectionContextMenu(props: SelectionContextMenuProps): JSX.Element | null {
  if (!props.open) {
    return null;
  }

  return <SelectionContextMenuContent {...props} />;
}
