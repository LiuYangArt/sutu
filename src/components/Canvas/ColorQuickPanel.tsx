import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ColorPanel } from '@/components/ColorPanel';
import { useUiInteractionStore } from '@/stores/uiInteraction';
import { calculateBrushQuickPanelPosition } from './brushQuickPanelPosition';
import './BrushQuickPanel.css';
import './ColorQuickPanel.css';

interface ColorQuickPanelProps {
  isOpen: boolean;
  anchorX: number;
  anchorY: number;
  onRequestClose: () => void;
  onHoveringChange?: (hovering: boolean) => void;
}

interface PanelPosition {
  left: number;
  top: number;
}

const PANEL_WIDTH = 316;
const PANEL_HEIGHT = 196;

function getViewportSize(): { width: number; height: number } {
  return {
    width: window.innerWidth || document.documentElement.clientWidth || PANEL_WIDTH,
    height: window.innerHeight || document.documentElement.clientHeight || PANEL_HEIGHT,
  };
}

function resolvePanelPosition(anchorX: number, anchorY: number): PanelPosition {
  const viewport = getViewportSize();
  return calculateBrushQuickPanelPosition({
    anchorX,
    anchorY,
    panelWidth: PANEL_WIDTH,
    panelHeight: PANEL_HEIGHT,
    viewportWidth: viewport.width,
    viewportHeight: viewport.height,
  });
}

export function ColorQuickPanel({
  isOpen,
  anchorX,
  anchorY,
  onRequestClose,
  onHoveringChange,
}: ColorQuickPanelProps): JSX.Element | null {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const activePointerLockIdsRef = useRef<Set<number>>(new Set());
  const [position, setPosition] = useState<PanelPosition>({ left: 12, top: 12 });

  const releaseAllCanvasInputLocks = useCallback(() => {
    if (activePointerLockIdsRef.current.size <= 0) return;
    const store = useUiInteractionStore.getState();
    for (const _pointerId of activePointerLockIdsRef.current) {
      store.releaseCanvasInputLock();
    }
    activePointerLockIdsRef.current.clear();
  }, []);

  const acquireCanvasInputLockForPointer = useCallback((pointerId: number) => {
    if (activePointerLockIdsRef.current.has(pointerId)) return;
    activePointerLockIdsRef.current.add(pointerId);
    useUiInteractionStore.getState().acquireCanvasInputLock();
  }, []);

  const releaseCanvasInputLockForPointer = useCallback((pointerId: number) => {
    if (!activePointerLockIdsRef.current.delete(pointerId)) return;
    useUiInteractionStore.getState().releaseCanvasInputLock();
  }, []);

  useLayoutEffect(() => {
    if (!isOpen) return;
    setPosition(resolvePanelPosition(anchorX, anchorY));
  }, [anchorX, anchorY, isOpen]);

  useEffect(() => {
    if (isOpen) return;
    onHoveringChange?.(false);
    releaseAllCanvasInputLocks();
  }, [isOpen, onHoveringChange, releaseAllCanvasInputLocks]);

  useEffect(() => releaseAllCanvasInputLocks, [releaseAllCanvasInputLocks]);

  useEffect(() => {
    if (!isOpen) return;

    const handleWindowPointerDown = (event: PointerEvent) => {
      const panel = panelRef.current;
      if (!panel) return;
      const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
      if (path.includes(panel)) return;
      onRequestClose();
    };

    const handleWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onRequestClose();
      }
    };

    const handleResize = () => {
      setPosition(resolvePanelPosition(anchorX, anchorY));
    };

    window.addEventListener('pointerdown', handleWindowPointerDown, { capture: true });
    window.addEventListener('keydown', handleWindowKeyDown);
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('pointerdown', handleWindowPointerDown, { capture: true });
      window.removeEventListener('keydown', handleWindowKeyDown);
      window.removeEventListener('resize', handleResize);
    };
  }, [anchorX, anchorY, isOpen, onRequestClose]);

  const handlePanelPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    acquireCanvasInputLockForPointer(event.pointerId);
    event.stopPropagation();
  };

  const finishPointerInteraction = (event: React.PointerEvent<HTMLDivElement>) => {
    releaseCanvasInputLockForPointer(event.pointerId);
  };

  if (!isOpen) return null;

  return (
    <div
      ref={panelRef}
      className="brush-quick-panel color-quick-panel"
      style={{ left: position.left, top: position.top }}
      onPointerDown={handlePanelPointerDown}
      onPointerUp={finishPointerInteraction}
      onPointerCancel={finishPointerInteraction}
      onLostPointerCapture={finishPointerInteraction}
      onPointerEnter={() => onHoveringChange?.(true)}
      onPointerLeave={() => onHoveringChange?.(false)}
      onContextMenu={(event) => event.preventDefault()}
    >
      <ColorPanel />
    </div>
  );
}
