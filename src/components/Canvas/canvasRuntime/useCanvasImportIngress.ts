import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { clientToCanvasPoint } from '../canvasGeometry';
import { clampNumber, isEditableTarget } from './shared';

interface AnchorPoint {
  x: number;
  y: number;
}

interface UseCanvasImportIngressParams {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  width: number;
  height: number;
  handleImportImageFiles: (
    files: File[],
    options: { anchorPoint: AnchorPoint | null }
  ) => Promise<void> | void;
  handlePasteImageAsNewLayer: (params: {
    clipboardData: DataTransfer | null;
    anchorPoint: AnchorPoint | null;
    allowSystemClipboardRead: boolean;
  }) => Promise<void> | void;
}

export function useCanvasImportIngress({
  canvasRef,
  width,
  height,
  handleImportImageFiles,
  handlePasteImageAsNewLayer,
}: UseCanvasImportIngressParams): void {
  const lastPointerClientPosRef = useRef<{ x: number; y: number } | null>(null);

  const resolveImportAnchorPoint = useCallback(
    (clientX: number, clientY: number): AnchorPoint | null => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      const rect = canvas.getBoundingClientRect();
      if (
        clientX < rect.left ||
        clientX > rect.right ||
        clientY < rect.top ||
        clientY > rect.bottom
      ) {
        return null;
      }
      const point = clientToCanvasPoint(canvas, clientX, clientY);
      const maxX = Math.max(0, width - 1);
      const maxY = Math.max(0, height - 1);
      return {
        x: clampNumber(Math.round(point.x), 0, maxX),
        y: clampNumber(Math.round(point.y), 0, maxY),
      };
    },
    [canvasRef, height, width]
  );

  useEffect(() => {
    const handlePointerTracking = (event: PointerEvent): void => {
      lastPointerClientPosRef.current = { x: event.clientX, y: event.clientY };
    };
    window.addEventListener('pointermove', handlePointerTracking, { passive: true });
    window.addEventListener('pointerdown', handlePointerTracking, { passive: true });
    return () => {
      window.removeEventListener('pointermove', handlePointerTracking);
      window.removeEventListener('pointerdown', handlePointerTracking);
    };
  }, []);

  useEffect(() => {
    const hasFilePayload = (event: DragEvent): boolean => {
      const types = event.dataTransfer?.types;
      if (!types) return false;
      return Array.from(types).includes('Files');
    };

    const handleWindowDragOver = (event: DragEvent): void => {
      if (!hasFilePayload(event)) return;
      event.preventDefault();
    };

    const handleWindowDrop = (event: DragEvent): void => {
      if (!hasFilePayload(event)) return;
      event.preventDefault();
      const droppedFiles = Array.from(event.dataTransfer?.files ?? []);
      if (droppedFiles.length === 0) return;
      const anchorPoint = resolveImportAnchorPoint(event.clientX, event.clientY);
      void handleImportImageFiles(droppedFiles, { anchorPoint });
    };

    const handleWindowPaste = (event: ClipboardEvent): void => {
      if (isEditableTarget(event.target)) return;
      event.preventDefault();
      const lastPointer = lastPointerClientPosRef.current;
      const anchorPoint = lastPointer
        ? resolveImportAnchorPoint(lastPointer.x, lastPointer.y)
        : null;
      void handlePasteImageAsNewLayer({
        clipboardData: event.clipboardData,
        anchorPoint,
        allowSystemClipboardRead: false,
      });
    };

    window.addEventListener('dragover', handleWindowDragOver);
    window.addEventListener('drop', handleWindowDrop);
    window.addEventListener('paste', handleWindowPaste);
    return () => {
      window.removeEventListener('dragover', handleWindowDragOver);
      window.removeEventListener('drop', handleWindowDrop);
      window.removeEventListener('paste', handleWindowPaste);
    };
  }, [handleImportImageFiles, handlePasteImageAsNewLayer, resolveImportAnchorPoint]);
}
