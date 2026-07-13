import type { NewFileCreateValues } from '@/components/NewFilePanel';
import type { ResizeCanvasOptions } from '@/stores/document';

export function notifyBeforeAppNewDocument(): void {
  window.__canvasBeforeSelectionMutation?.('app-new-document');
}

export function notifyBeforeAppResizeCanvas(): void {
  window.__canvasBeforeSelectionMutation?.('app-resize-canvas');
}

export function withAppNewDocumentAnchor(
  createNewDocument: (values: NewFileCreateValues) => void
): (values: NewFileCreateValues) => void {
  return (values) => {
    notifyBeforeAppNewDocument();
    createNewDocument(values);
  };
}

export function withAppResizeCanvasAnchor(
  resizeCanvas: (options: ResizeCanvasOptions) => void
): (options: ResizeCanvasOptions) => void {
  return (options) => {
    notifyBeforeAppResizeCanvas();
    resizeCanvas(options);
  };
}
