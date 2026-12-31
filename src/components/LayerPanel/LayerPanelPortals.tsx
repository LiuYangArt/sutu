import { useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  Copy,
  FolderPlus,
  Layers,
  Move,
  Pencil,
  Plus,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import { useI18n } from '@/i18n';
import { useViewportClampedPosition } from '@/hooks/useViewportClampedPosition';

const CONTEXT_MENU_ESTIMATED_WIDTH = 240;
const CONTEXT_MENU_ESTIMATED_HEIGHT = 404;
const CONTEXT_MENU_GUTTER = 8;

export interface ContextMenuState {
  visible: boolean;
  x: number;
  y: number;
  layerId: string | null;
}

export interface RenameDialogState {
  visible: boolean;
  mode: 'single' | 'batch';
  targetIds: string[];
  value: string;
}

interface LayerPanelPortalsProps {
  contextMenu: ContextMenuState;
  contextSelectionCount: number;
  contextHasLayer: boolean;
  canMergeContextSelection: boolean;
  canDeleteContextSelection: boolean;
  layersLength: number;
  shortcutCreateLayer: string;
  shortcutRenameLayer: string;
  shortcutOpenCurves: string;
  shortcutFreeTransform: string;
  shortcutCopyLayerImage: string;
  shortcutMergeSelected: string;
  shortcutMergeAll: string;
  shortcutDelete: string;
  onCreateLayer: () => void;
  onOpenRename: () => void;
  onOpenCurves: () => void;
  onOpenFreeTransform: () => void;
  onCopyLayerImage: () => void;
  onDuplicateLayer: () => void;
  onMergeLayerSelection: () => void;
  onMergeAllLayers: () => void;
  onDeleteLayer: () => void;
  renameDialog: RenameDialogState;
  renameInputRef: React.RefObject<HTMLInputElement>;
  onCloseRenameDialog: () => void;
  onRenameDialogChange: (value: string) => void;
  onApplyRenameDialog: () => void;
}

export function LayerPanelPortals({
  contextMenu,
  contextSelectionCount,
  contextHasLayer,
  canMergeContextSelection,
  canDeleteContextSelection,
  layersLength,
  shortcutCreateLayer,
  shortcutRenameLayer,
  shortcutOpenCurves,
  shortcutFreeTransform,
  shortcutCopyLayerImage,
  shortcutMergeSelected,
  shortcutMergeAll,
  shortcutDelete,
  onCreateLayer,
  onOpenRename,
  onOpenCurves,
  onOpenFreeTransform,
  onCopyLayerImage,
  onDuplicateLayer,
  onMergeLayerSelection,
  onMergeAllLayers,
  onDeleteLayer,
  renameDialog,
  renameInputRef,
  onCloseRenameDialog,
  onRenameDialogChange,
  onApplyRenameDialog,
}: LayerPanelPortalsProps): JSX.Element {
  const { t } = useI18n();
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const contextDeleteLabel =
    contextSelectionCount > 1
      ? t('layerPanel.contextMenu.deleteLayers', { count: contextSelectionCount })
      : t('layerPanel.contextMenu.deleteLayer');
  const renameDialogTitle =
    renameDialog.mode === 'batch'
      ? t('layerPanel.renameDialog.batchTitle')
      : t('layerPanel.renameDialog.title');
  const renameDialogInputLabel =
    renameDialog.mode === 'batch'
      ? t('layerPanel.renameDialog.baseName')
      : t('layerPanel.renameDialog.layerName');
  const contextMenuPosition = useViewportClampedPosition(
    contextMenuRef,
    contextMenu.x,
    contextMenu.y,
    contextMenu.visible,
    {
      width: CONTEXT_MENU_ESTIMATED_WIDTH,
      height: CONTEXT_MENU_ESTIMATED_HEIGHT,
      gutter: CONTEXT_MENU_GUTTER,
    }
  );

  return (
    <>
      {contextMenu.visible &&
        createPortal(
          <div
            ref={contextMenuRef}
            className="layer-context-menu"
            style={{
              position: 'fixed',
              left: contextMenuPosition.left,
              top: contextMenuPosition.top,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <button className="context-menu-item" onClick={onCreateLayer}>
              <Plus size={14} />
              <span>{t('layerPanel.contextMenu.newLayer')}</span>
              <span className="context-menu-shortcut">{shortcutCreateLayer}</span>
            </button>
            <button
              className="context-menu-item"
              onClick={onOpenRename}
              disabled={contextSelectionCount === 0}
            >
              <Pencil size={14} />
              <span>
                {contextSelectionCount > 1
                  ? t('layerPanel.contextMenu.batchRename')
                  : t('layerPanel.contextMenu.rename')}
              </span>
              <span className="context-menu-shortcut">{shortcutRenameLayer}</span>
            </button>
            <button
              className="context-menu-item"
              onClick={onOpenCurves}
              disabled={!contextHasLayer}
            >
              <SlidersHorizontal size={14} />
              <span>{t('layerPanel.contextMenu.curvesAdjustment')}</span>
              <span className="context-menu-shortcut">{shortcutOpenCurves}</span>
            </button>
            <button
              className="context-menu-item"
              onClick={onOpenFreeTransform}
              disabled={!contextHasLayer}
            >
              <Move size={14} />
              <span>{t('layerPanel.contextMenu.freeTransform')}</span>
              <span className="context-menu-shortcut">{shortcutFreeTransform}</span>
            </button>
            <button
              className="context-menu-item"
              onClick={onCopyLayerImage}
              disabled={!contextHasLayer}
            >
              <Copy size={14} />
              <span>{t('commands.edit.copyLayerImage')}</span>
              <span className="context-menu-shortcut">{shortcutCopyLayerImage}</span>
            </button>
            <div className="context-menu-divider" />
            <button
              className="context-menu-item"
              data-testid="stack-duplicate"
              onClick={onDuplicateLayer}
              disabled={!contextHasLayer}
            >
              <Copy size={14} />
              <span>{t('layerPanel.contextMenu.duplicateLayer')}</span>
            </button>
            <button
              className="context-menu-item"
              onClick={onMergeLayerSelection}
              disabled={!canMergeContextSelection}
            >
              <FolderPlus size={14} />
              <span>{t('layerPanel.contextMenu.mergeSelectedLayers')}</span>
              <span className="context-menu-shortcut">{shortcutMergeSelected}</span>
            </button>
            <button
              className="context-menu-item"
              data-testid="stack-merge-all"
              onClick={onMergeAllLayers}
              disabled={layersLength < 2}
            >
              <Layers size={14} />
              <span>{t('layerPanel.contextMenu.mergeAllLayers')}</span>
              <span className="context-menu-shortcut">{shortcutMergeAll}</span>
            </button>
            <div className="context-menu-divider" />
            <button
              className="context-menu-item danger"
              onClick={onDeleteLayer}
              disabled={!canDeleteContextSelection}
            >
              <Trash2 size={14} />
              <span>{contextDeleteLabel}</span>
              <span className="context-menu-shortcut">{shortcutDelete}</span>
            </button>
          </div>,
          document.body
        )}

      {renameDialog.visible &&
        createPortal(
          <div className="layer-rename-overlay" onMouseDown={onCloseRenameDialog}>
            <div
              className="layer-rename-panel mica-panel"
              role="dialog"
              aria-modal="true"
              aria-labelledby="layer-rename-title"
              onMouseDown={(e) => e.stopPropagation()}
            >
              <div className="mica-panel-header layer-rename-header">
                <h2 id="layer-rename-title">{renameDialogTitle}</h2>
              </div>
              <div className="layer-rename-body">
                <label className="layer-rename-label" htmlFor="layer-rename-input">
                  {renameDialogInputLabel}
                </label>
                <input
                  id="layer-rename-input"
                  ref={renameInputRef}
                  className="layer-rename-input"
                  type="text"
                  value={renameDialog.value}
                  data-testid="layer-rename-input"
                  onChange={(e) => onRenameDialogChange(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      onApplyRenameDialog();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      onCloseRenameDialog();
                    }
                  }}
                />
                {renameDialog.mode === 'batch' && (
                  <p className="layer-rename-tip">{t('layerPanel.renameDialog.batchTip')}</p>
                )}
                <div className="layer-rename-actions">
                  <button type="button" className="layer-rename-btn" onClick={onCloseRenameDialog}>
                    {t('common.cancel')}
                  </button>
                  <button
                    type="button"
                    className="layer-rename-btn primary"
                    onClick={onApplyRenameDialog}
                    disabled={!renameDialog.value.trim()}
                  >
                    {t('common.apply')}
                  </button>
                </div>
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  );
}
