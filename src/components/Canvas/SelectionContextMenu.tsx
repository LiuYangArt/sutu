import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Blend, Move, Square, SquareDashed, X, Eye, EyeOff } from 'lucide-react';
import { executeCommandById } from '@/commands/runtime';
import { useI18n } from '@/i18n';
import { useShortcutLabel } from '@/shortcuts/store';
import { useSelectionStore } from '@/stores/selection';
import { subscribeGlobalContextMenuOpened } from '@/utils/contextMenuBus';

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
  const shortcutFreeTransform = useShortcutLabel('transform.free', 'Ctrl+T');
  const shortcutSelectAll = useShortcutLabel('selection.selectAll', 'Ctrl+A');
  const shortcutDeselectAll = useShortcutLabel('selection.deselectAll', 'Ctrl+D');
  const shortcutFeather = useShortcutLabel('selection.feather', '');
  const shortcutToggleMarchingAnts = useShortcutLabel('selection.toggleMarchingAnts', 'Ctrl+H');
  const shortcutCancel = useShortcutLabel('selection.cancel', 'Escape');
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
        left: x,
        top: y,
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
      <button
        type="button"
        className="context-menu-item"
        onClick={() => runCommand('selection.deselectAll')}
        disabled={!canDeselect}
      >
        <Square size={14} />
        <span>{t('commands.selection.deselectAll')}</span>
        <span className="context-menu-shortcut">{shortcutDeselectAll}</span>
      </button>
      <button
        type="button"
        className="context-menu-item"
        onClick={() => runCommand('selection.feather')}
        disabled={!canDeselect}
      >
        <Blend size={14} />
        <span>{t('commands.selection.feather')}</span>
        <span className="context-menu-shortcut">{shortcutFeather}</span>
      </button>
      <button
        type="button"
        className="context-menu-item"
        onClick={() => runCommand('selection.toggleMarchingAnts')}
        disabled={!canDeselect}
      >
        {showMarchingAnts ? <EyeOff size={14} /> : <Eye size={14} />}
        <span>
          {showMarchingAnts
            ? t('commands.selection.hideMarchingAnts')
            : t('commands.selection.showMarchingAnts')}
        </span>
        <span className="context-menu-shortcut">{shortcutToggleMarchingAnts}</span>
      </button>
      <button
        type="button"
        className="context-menu-item"
        onClick={() => runCommand('selection.cancel')}
        disabled={!canCancel}
      >
        <X size={14} />
        <span>{t('commands.selection.cancel')}</span>
        <span className="context-menu-shortcut">{shortcutCancel}</span>
      </button>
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
