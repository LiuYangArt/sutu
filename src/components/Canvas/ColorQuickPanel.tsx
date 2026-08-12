import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ColorPanel } from '@/components/ColorPanel';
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
  const [position, setPosition] = useState<PanelPosition>({ left: 12, top: 12 });

  useLayoutEffect(() => {
    if (!isOpen) return;
    setPosition(resolvePanelPosition(anchorX, anchorY));
  }, [anchorX, anchorY, isOpen]);

  useEffect(() => {
    if (isOpen) return;
    onHoveringChange?.(false);
  }, [isOpen, onHoveringChange]);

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

  if (!isOpen) return null;

  return (
    <div
      ref={panelRef}
      className="brush-quick-panel color-quick-panel"
      data-canvas-input-boundary="true"
      style={{ left: position.left, top: position.top }}
      onPointerDown={(event) => event.stopPropagation()}
      onPointerEnter={() => onHoveringChange?.(true)}
      onPointerLeave={() => onHoveringChange?.(false)}
      onContextMenu={(event) => event.preventDefault()}
    >
      <ColorPanel />
    </div>
  );
}
