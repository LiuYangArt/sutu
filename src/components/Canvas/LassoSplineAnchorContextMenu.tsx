import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { CornerDownRight, Spline, Trash2 } from 'lucide-react';
import { useI18n } from '@/i18n';
import {
  dispatchGlobalContextMenuOpened,
  subscribeGlobalContextMenuOpened,
} from '@/utils/contextMenuBus';
import { useViewportClampedPosition } from '@/hooks/useViewportClampedPosition';
import type { SplineAnchorKind } from './splineStroke/types';

interface LassoSplineAnchorContextMenuProps {
  open: boolean;
  x: number;
  y: number;
  anchorKind: SplineAnchorKind;
  canDelete: boolean;
  onClose: () => void;
  onConvertToCorner: () => void;
  onConvertToSmooth: () => void;
  onDelete: () => void;
}

function LassoSplineAnchorContextMenuContent({
  x,
  y,
  anchorKind,
  canDelete,
  onClose,
  onConvertToCorner,
  onConvertToSmooth,
  onDelete,
}: Omit<LassoSplineAnchorContextMenuProps, 'open'>): JSX.Element {
  const { t } = useI18n();
  const menuRef = useRef<HTMLDivElement | null>(null);
  const clampedPosition = useViewportClampedPosition(menuRef, x, y, true, {
    width: 196,
    height: 120,
  });

  useEffect(() => {
    const handleOutsidePointerDown = (event: PointerEvent): void => {
      const menu = menuRef.current;
      if (menu && event.target instanceof Node && menu.contains(event.target)) return;
      onClose();
    };
    const handleEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('pointerdown', handleOutsidePointerDown, true);
    window.addEventListener('keydown', handleEscape);
    return () => {
      window.removeEventListener('pointerdown', handleOutsidePointerDown, true);
      window.removeEventListener('keydown', handleEscape);
    };
  }, [onClose]);

  useEffect(() => subscribeGlobalContextMenuOpened('canvas-spline-anchor', onClose), [onClose]);

  useEffect(() => {
    dispatchGlobalContextMenuOpened('canvas-spline-anchor');
  }, []);

  const run = (action: () => void): void => {
    action();
    onClose();
  };

  return createPortal(
    <div
      ref={menuRef}
      className="layer-context-menu"
      style={{ position: 'fixed', left: clampedPosition.left, top: clampedPosition.top }}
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
        onClick={() => run(onConvertToSmooth)}
        disabled={anchorKind === 'smooth'}
      >
        <Spline size={14} />
        <span>{t('splineStroke.anchorMenu.toSmooth')}</span>
      </button>
      <button
        type="button"
        className="context-menu-item"
        onClick={() => run(onConvertToCorner)}
        disabled={anchorKind === 'corner'}
      >
        <CornerDownRight size={14} />
        <span>{t('splineStroke.anchorMenu.toCorner')}</span>
      </button>
      <button
        type="button"
        className="context-menu-item"
        onClick={() => run(onDelete)}
        disabled={!canDelete}
      >
        <Trash2 size={14} />
        <span>{t('splineStroke.anchorMenu.delete')}</span>
      </button>
    </div>,
    document.body
  );
}

export function LassoSplineAnchorContextMenu(
  props: LassoSplineAnchorContextMenuProps
): JSX.Element | null {
  if (!props.open) {
    return null;
  }
  return <LassoSplineAnchorContextMenuContent {...props} />;
}
