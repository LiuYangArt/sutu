import { guardSelectionMutation } from '@/stores/canvasMutationGuard';
import type { NewFileCreateValues } from '@/components/NewFilePanel';
import type { ResizeCanvasOptions } from '@/stores/document';

export function notifyBeforeAppNewDocument(): void {
  guardSelectionMutation('app-new-document');
}

export function notifyBeforeAppResizeCanvas(): void {
  guardSelectionMutation('app-resize-canvas');
}

export function withAppNewDocumentAnchor(
  createNewDocument: (values: NewFileCreateValues) => void
): (values: NewFileCreateValues) => void {
  return (values) => {
    notifyBeforeAppNewDocument();
    createNewDocument(values);
  };
}

export function withAppResizeCanvasAnchor<T>(
  resizeCanvas: (options: ResizeCanvasOptions) => T
): (options: ResizeCanvasOptions) => T {
  return (options) => {
    notifyBeforeAppResizeCanvas();
    return resizeCanvas(options);
  };
}
