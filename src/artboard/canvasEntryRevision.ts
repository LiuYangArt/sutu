import { getCanvasDirtyTileCount } from '@/stores/canvasDirtyTiles';
import { useDocumentStore } from '@/stores/document';
import { getCanvasLayerBitmapRevision } from '@/stores/fileCanvasExport';
import { floatingEditSessionStore } from '@/components/Canvas/floatingEdit/public';

export interface CanvasEntryRevisionToken {
  documentDirty: boolean;
  documentShapeHash: string;
  layerBitmapRevisions: Record<string, number | null>;
  pendingResizeGeneration: number | null;
  floatingEditGeneration: number | null;
  dirtyTileCount: number;
}

export function captureCanvasEntryRevisionToken(args: {
  pendingResizeGeneration: number | null;
}): CanvasEntryRevisionToken {
  const documentState = useDocumentStore.getState();
  const floating = floatingEditSessionStore.peek();
  const shape = {
    width: documentState.width,
    height: documentState.height,
    dpi: documentState.dpi,
    metadata: documentState.metadata,
    layers: documentState.layers.map((layer) => ({
      id: layer.id,
      type: layer.type,
      visible: layer.visible,
      locked: layer.locked,
      opacity: layer.opacity,
      blendMode: layer.blendMode,
      name: layer.name,
    })),
  };
  return {
    documentDirty: documentState.isDirty,
    documentShapeHash: JSON.stringify(shape),
    layerBitmapRevisions: Object.fromEntries(
      documentState.layers.map((layer) => [layer.id, getCanvasLayerBitmapRevision(layer.id)])
    ),
    pendingResizeGeneration: args.pendingResizeGeneration,
    floatingEditGeneration: floating?.revision ?? null,
    dirtyTileCount: getCanvasDirtyTileCount(),
  };
}

export function isCanvasEntryRevisionUnchanged(
  entry: CanvasEntryRevisionToken,
  current: CanvasEntryRevisionToken
): boolean {
  return (
    current.floatingEditGeneration === null &&
    current.documentDirty === entry.documentDirty &&
    current.documentShapeHash === entry.documentShapeHash &&
    current.pendingResizeGeneration === entry.pendingResizeGeneration &&
    current.floatingEditGeneration === entry.floatingEditGeneration &&
    current.dirtyTileCount === entry.dirtyTileCount &&
    JSON.stringify(current.layerBitmapRevisions) === JSON.stringify(entry.layerBitmapRevisions)
  );
}
