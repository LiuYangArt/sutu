import { getHistoryOwner } from './desktopWorkspaceState';
import { create } from 'zustand';
import { Layer } from './document';
import type { SelectionSnapshot } from './selection';

/**
 * History entry types for unified timeline
 */
export type StackState = LayerSelectionStateSnapshot & { order: string[] };
export type StackEntry = {
  type: 'layerStack';
  operation: import('@/document/stackActions').StackAction['type'] | 'layer.import';
  before: StackState;
  after: StackState;
  changed: { meta: Layer; pixels?: ImageData; x?: number; y?: number }[];
  timestamp: number;
  epoch: number;
};
export type HistoryEntry =
  | StackEntry
  | StrokeEntry
  | AddLayerEntry
  | RemoveLayerEntry
  | RemoveLayersEntry
  | MergeLayersEntry
  | BandMergeEntry
  | LayerPropsEntry
  | ResizeCanvasEntry
  | TransformEntry
  | SelectionEntry;

export type StrokeSnapshotMode = 'cpu' | 'gpu';

export interface StrokeEntry {
  type: 'stroke';
  layerId: string;
  entryId: string;
  snapshotMode: StrokeSnapshotMode;
  beforeImage?: ImageData;
  afterImage?: ImageData; // Filled during undo, used for redo
  snapshotRegion?: { x: number; y: number; width: number; height: number };
  selectionBefore?: SelectionSnapshot;
  selectionAfter?: SelectionSnapshot;
  timestamp: number;
}

export interface PushStrokeParams {
  snapshotRegion?: StrokeEntry['snapshotRegion'];
  /** The caller relinquishes its private ImageData when pushing this entry. */
  transferBeforeImage?: boolean;
  layerId: string;
  entryId: string;
  snapshotMode: StrokeSnapshotMode;
  beforeImage?: ImageData;
  selectionBefore?: SelectionSnapshot;
  selectionAfter?: SelectionSnapshot;
}

export type TransformLayerSnapshot =
  | {
      layerId: string;
      beforeImage: ImageData;
      afterImage?: ImageData;
      gpuOnly?: false;
    }
  | { layerId: string; gpuOnly: true; historyId?: string; beforeImage?: never; afterImage?: never };

export interface TransformEntry {
  type: 'transform';
  epoch?: number;
  entryId: string;
  snapshotMode?: StrokeSnapshotMode;
  layers: TransformLayerSnapshot[];
  selectionBefore?: SelectionSnapshot;
  selectionAfter?: SelectionSnapshot;
  timestamp: number;
}

interface LayerPlacement {
  x: number;
  y: number;
  pixels: ImageData;
  previous: {
    activeLayerId: string;
    selectedLayerIds: string[];
    layerSelectionAnchorId: string | null;
  };
}
interface AddLayerEntry {
  placement?: LayerPlacement;
  type: 'addLayer';
  layerId: string;
  layerMeta: Layer;
  layerIndex: number;
  imageData?: ImageData;
  timestamp: number;
}

interface RemoveLayerEntry {
  type: 'removeLayer';
  layerId: string;
  layerMeta: Layer;
  layerIndex: number;
  imageData: ImageData;
  timestamp: number;
}

interface LayerSelectionStateSnapshot {
  activeLayerId: string | null;
  selectedLayerIds: string[];
  layerSelectionAnchorId: string | null;
}

interface RemovedLayerSnapshot {
  layerId: string;
  layerMeta: Layer;
  layerIndex: number;
  imageData: ImageData;
}

interface RemoveLayersEntry {
  type: 'removeLayers';
  layers: RemovedLayerSnapshot[];
  beforeSelection: LayerSelectionStateSnapshot;
  afterSelection: LayerSelectionStateSnapshot;
  timestamp: number;
}

type BandImage = import('@/components/Canvas/layerOperations/mergeBands').BandImage;
type BandMergeEntry = Omit<
  MergeLayersEntry,
  'type' | 'targetBeforeImage' | 'targetAfterImage' | 'removedLayers'
> & {
  type: 'mergeBands';
  targetBeforeImage: BandImage;
  targetAfterImage: BandImage;
  removedLayers: (Omit<RemovedLayerSnapshot, 'imageData'> & { imageData: BandImage })[];
};
interface MergeLayersEntry {
  epoch?: number;
  type: 'mergeLayers';
  targetLayerId: string;
  targetBeforeMeta: Layer;
  targetAfterMeta: Layer;
  targetBeforeImage: ImageData;
  targetAfterImage: ImageData;
  removedLayers: RemovedLayerSnapshot[];
  beforeOrder: string[];
  afterOrder: string[];
  beforeSelection: LayerSelectionStateSnapshot;
  afterSelection: LayerSelectionStateSnapshot;
  timestamp: number;
}

export interface LayerPropsChange {
  layerId: string;
  beforeOpacity: number;
  beforeBlendMode: Layer['blendMode'];
  afterOpacity: number;
  afterBlendMode: Layer['blendMode'];
}

interface LayerPropsEntry {
  atomic?: boolean;
  type: 'layerProps';
  changes: LayerPropsChange[];
  timestamp: number;
}

interface ResizeCanvasLayerSnapshot {
  layerId: string;
  imageData: ImageData | BandImage;
}

interface ResizeCanvasEntry {
  owner: number;
  type: 'resizeCanvas';
  beforeWidth: number;
  beforeHeight: number;
  beforeLayers: ResizeCanvasLayerSnapshot[];
  after?: { width: number; height: number; layers: ResizeCanvasLayerSnapshot[] };
  timestamp: number;
}

interface SelectionEntry {
  owner?: number;
  type: 'selection';
  before: SelectionSnapshot;
  after?: SelectionSnapshot; // Filled during undo, used for redo
  timestamp: number;
}

interface HistoryState {
  undoStack: HistoryEntry[];
  redoStack: HistoryEntry[];
  maxHistorySize: number;

  // Push stroke operation (CPU/GPU dual-track snapshots)
  pushStroke: (params: PushStrokeParams) => void;

  // Push layer add operation
  pushStack: (entry: StackEntry) => void;
  pushAddLayer: (
    layerId: string,
    layerMeta: Layer,
    layerIndex: number,
    placement?: LayerPlacement
  ) => void;
  patchAddLayerImage: (layerId: string, imageData: ImageData) => void;

  // Push layer remove operation
  pushRemoveLayer: (
    layerId: string,
    layerMeta: Layer,
    layerIndex: number,
    imageData: ImageData
  ) => void;
  pushRemoveLayers: (
    layers: RemovedLayerSnapshot[],
    beforeSelection: LayerSelectionStateSnapshot,
    afterSelection: LayerSelectionStateSnapshot
  ) => void;

  // Only for detached snapshots created by the merge transaction.
  pushPreparedMerge: (entry: MergeLayersEntry | BandMergeEntry) => void;
  pushMergeLayers: (params: {
    epoch?: number;
    targetLayerId: string;
    targetBeforeMeta: Layer;
    targetAfterMeta: Layer;
    targetBeforeImage: ImageData;
    targetAfterImage: ImageData;
    removedLayers: RemovedLayerSnapshot[];
    beforeOrder: string[];
    afterOrder: string[];
    beforeSelection: LayerSelectionStateSnapshot;
    afterSelection: LayerSelectionStateSnapshot;
  }) => void;
  pushLayerProps: (changes: LayerPropsChange[], atomic?: boolean) => void;

  // Push canvas resize operation (with full layer snapshots)
  pushResizeCanvas: (
    beforeWidth: number,
    beforeHeight: number,
    beforeLayers: ResizeCanvasLayerSnapshot[],
    transfer?: boolean
  ) => void;

  // Push selection change operation (stores immutable snapshot references)
  pushSelection: (before: SelectionSnapshot) => void;

  // Push free transform operation (single document history entry)
  pushTransform: (params: {
    entryId: string;
    snapshotMode?: StrokeSnapshotMode;
    layers: TransformLayerSnapshot[];
    selectionBefore?: SelectionSnapshot;
    selectionAfter?: SelectionSnapshot;
  }) => void;

  // Undo/Redo
  undo: () => HistoryEntry | null;
  redo: () => HistoryEntry | null;
  canUndo: () => boolean;
  canRedo: () => boolean;
  removeEntriesById: (entryIds: readonly string[]) => void;
  clear: () => void;
}

// Clone ImageData to avoid reference issues
function cloneImageData(imageData: ImageData): ImageData {
  return new ImageData(new Uint8ClampedArray(imageData.data), imageData.width, imageData.height);
}

function cloneLayerSnapshots(layers: ResizeCanvasLayerSnapshot[]): ResizeCanvasLayerSnapshot[] {
  return layers.map((l) => ({
    layerId: l.layerId,
    imageData: 'strips' in l.imageData ? structuredClone(l.imageData) : cloneImageData(l.imageData),
  }));
}

function cloneRemovedLayerSnapshot(layer: RemovedLayerSnapshot): RemovedLayerSnapshot {
  return {
    layerId: layer.layerId,
    layerMeta: { ...layer.layerMeta },
    layerIndex: layer.layerIndex,
    imageData: cloneImageData(layer.imageData),
  };
}

function cloneLayerSelectionState(
  selection: LayerSelectionStateSnapshot
): LayerSelectionStateSnapshot {
  return {
    activeLayerId: selection.activeLayerId,
    selectedLayerIds: [...selection.selectedLayerIds],
    layerSelectionAnchorId: selection.layerSelectionAnchorId,
  };
}

function cloneLayerPropsChange(change: LayerPropsChange): LayerPropsChange {
  return {
    layerId: change.layerId,
    beforeOpacity: change.beforeOpacity,
    beforeBlendMode: change.beforeBlendMode,
    afterOpacity: change.afterOpacity,
    afterBlendMode: change.afterBlendMode,
  };
}

function cloneTransformLayerSnapshot(layer: TransformLayerSnapshot): TransformLayerSnapshot {
  if (layer.gpuOnly) return { ...layer };
  return {
    layerId: layer.layerId,
    beforeImage: cloneImageData(layer.beforeImage),
    afterImage: layer.afterImage ? cloneImageData(layer.afterImage) : undefined,
  };
}

function hasSameLayerPropsTargets(a: LayerPropsChange[], b: LayerPropsChange[]): boolean {
  if (a.length !== b.length) return false;
  const targetMap = new Set<string>();
  for (const change of a) {
    targetMap.add(change.layerId);
  }
  for (const change of b) {
    if (!targetMap.has(change.layerId)) return false;
  }
  return true;
}

function isOpacityOnlyLayerProps(changes: LayerPropsChange[]): boolean {
  return changes.every((change) => change.beforeBlendMode === change.afterBlendMode);
}

function mergeOpacityOnlyLayerPropsChanges(
  previous: LayerPropsChange[],
  next: LayerPropsChange[]
): LayerPropsChange[] {
  const nextByLayerId = new Map(next.map((change) => [change.layerId, change]));
  return previous.map((prevChange) => {
    const nextChange = nextByLayerId.get(prevChange.layerId);
    if (!nextChange) return cloneLayerPropsChange(prevChange);
    return {
      layerId: prevChange.layerId,
      beforeOpacity: prevChange.beforeOpacity,
      beforeBlendMode: prevChange.beforeBlendMode,
      afterOpacity: nextChange.afterOpacity,
      afterBlendMode: nextChange.afterBlendMode,
    };
  });
}

function canMergeLayerPropsEntry(
  previousEntry: LayerPropsEntry,
  nextChanges: LayerPropsChange[]
): boolean {
  return (
    isOpacityOnlyLayerProps(previousEntry.changes) &&
    isOpacityOnlyLayerProps(nextChanges) &&
    hasSameLayerPropsTargets(previousEntry.changes, nextChanges)
  );
}

function createLayerPropsEntry(changes: LayerPropsChange[], timestamp: number): LayerPropsEntry {
  return {
    type: 'layerProps',
    changes,
    timestamp,
  };
}

export function createHistoryEntryId(prefix: string = 'stroke'): string {
  const random = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now()}-${random}`;
}

export const useHistoryStore = create<HistoryState>((set, get) => {
  // Helper to push entry and manage stack size
  function pushEntry(entry: HistoryEntry) {
    const { undoStack, maxHistorySize } = get();
    const newStack = [...undoStack, entry];
    if (newStack.length > maxHistorySize) newStack.shift();
    set({ undoStack: newStack, redoStack: [] });
  }

  return {
    undoStack: [],
    redoStack: [],
    maxHistorySize: 50,

    pushStroke: ({
      layerId,
      entryId,
      snapshotMode,
      beforeImage,
      snapshotRegion,
      transferBeforeImage,
      selectionBefore,
      selectionAfter,
    }) => {
      if (snapshotMode === 'cpu' && !beforeImage) {
        console.warn('[HistoryStore] Missing beforeImage for CPU stroke entry', {
          layerId,
          entryId,
        });
        return;
      }
      pushEntry({
        type: 'stroke',
        layerId,
        entryId,
        snapshotMode,
        beforeImage:
          beforeImage && !transferBeforeImage ? cloneImageData(beforeImage) : beforeImage,
        snapshotRegion,
        selectionBefore,
        selectionAfter,
        timestamp: Date.now(),
      });
    },

    pushStack: pushEntry,
    pushAddLayer: (layerId, layerMeta, layerIndex, placement) => {
      pushEntry({
        ...(placement ? { placement } : {}),
        type: 'addLayer',
        layerId,
        layerMeta: { ...layerMeta },
        layerIndex,
        timestamp: Date.now(),
      });
    },

    patchAddLayerImage: (layerId, imageData) => {
      const cloned = cloneImageData(imageData);
      const patchEntry = (entry: HistoryEntry): HistoryEntry => {
        if (entry.type !== 'addLayer' || entry.layerId !== layerId) {
          return entry;
        }
        return {
          ...entry,
          imageData: cloneImageData(cloned),
        };
      };

      set((state) => ({
        undoStack: state.undoStack.map(patchEntry),
        redoStack: state.redoStack.map(patchEntry),
      }));
    },

    pushRemoveLayer: (layerId, layerMeta, layerIndex, imageData) => {
      pushEntry({
        type: 'removeLayer',
        layerId,
        layerMeta: { ...layerMeta },
        layerIndex,
        imageData: cloneImageData(imageData),
        timestamp: Date.now(),
      });
    },

    pushRemoveLayers: (layers, beforeSelection, afterSelection) => {
      if (layers.length === 0) return;
      pushEntry({
        type: 'removeLayers',
        layers: layers.map(cloneRemovedLayerSnapshot),
        beforeSelection: cloneLayerSelectionState(beforeSelection),
        afterSelection: cloneLayerSelectionState(afterSelection),
        timestamp: Date.now(),
      });
    },

    pushPreparedMerge: pushEntry,
    pushMergeLayers: ({
      epoch,
      targetLayerId,
      targetBeforeMeta,
      targetAfterMeta,
      targetBeforeImage,
      targetAfterImage,
      removedLayers,
      beforeOrder,
      afterOrder,
      beforeSelection,
      afterSelection,
    }) => {
      pushEntry({
        type: 'mergeLayers',
        epoch,
        targetLayerId,
        targetBeforeMeta: { ...targetBeforeMeta },
        targetAfterMeta: { ...targetAfterMeta },
        targetBeforeImage: cloneImageData(targetBeforeImage),
        targetAfterImage: cloneImageData(targetAfterImage),
        removedLayers: removedLayers.map(cloneRemovedLayerSnapshot),
        beforeOrder: [...beforeOrder],
        afterOrder: [...afterOrder],
        beforeSelection: cloneLayerSelectionState(beforeSelection),
        afterSelection: cloneLayerSelectionState(afterSelection),
        timestamp: Date.now(),
      });
    },

    pushLayerProps: (changes, atomic = false) => {
      if (changes.length === 0) return;
      const nextChanges = changes.map(cloneLayerPropsChange);
      const now = Date.now();
      set((state) => {
        const lastEntry = state.undoStack[state.undoStack.length - 1];
        if (
          !atomic &&
          lastEntry?.type === 'layerProps' &&
          !lastEntry.atomic &&
          canMergeLayerPropsEntry(lastEntry, nextChanges)
        ) {
          const mergedEntry = createLayerPropsEntry(
            mergeOpacityOnlyLayerPropsChanges(lastEntry.changes, nextChanges),
            now
          );
          const newUndoStack = [...state.undoStack];
          newUndoStack[newUndoStack.length - 1] = mergedEntry;
          return {
            undoStack: newUndoStack,
            redoStack: [],
          };
        }

        const newUndoStack = [
          ...state.undoStack,
          { ...createLayerPropsEntry(nextChanges, now), ...(atomic ? { atomic } : {}) },
        ];
        if (newUndoStack.length > state.maxHistorySize) {
          newUndoStack.shift();
        }
        return {
          undoStack: newUndoStack,
          redoStack: [],
        };
      });
    },

    pushResizeCanvas: (beforeWidth, beforeHeight, beforeLayers, transfer) => {
      pushEntry({
        type: 'resizeCanvas',
        beforeWidth,
        beforeHeight,
        owner: getHistoryOwner(),
        beforeLayers: transfer ? beforeLayers : cloneLayerSnapshots(beforeLayers),
        timestamp: Date.now(),
      });
    },

    pushSelection: (before) => {
      pushEntry({
        type: 'selection',
        owner: getHistoryOwner(),
        before,
        timestamp: Date.now(),
      });
    },

    pushTransform: ({ entryId, snapshotMode, layers, selectionBefore, selectionAfter }) => {
      if (layers.length <= 0) return;
      if (
        layers.some((layer) => layer.gpuOnly) &&
        (snapshotMode !== 'gpu' ||
          !layers.every((layer) => layer.gpuOnly && (layers.length === 1 || layer.historyId)))
      )
        throw new Error('Invalid GPU transform history');
      pushEntry({
        type: 'transform',
        epoch: getHistoryOwner(),
        entryId,
        snapshotMode,
        layers: layers.map(cloneTransformLayerSnapshot),
        selectionBefore,
        selectionAfter,
        timestamp: Date.now(),
      });
    },

    undo: () => {
      const { undoStack, redoStack } = get();
      if (undoStack.length === 0) return null;

      const entry = undoStack[undoStack.length - 1];
      if (!entry) return null;

      set({
        undoStack: undoStack.slice(0, -1),
        redoStack: [...redoStack, entry],
      });
      return entry;
    },

    redo: () => {
      const { undoStack, redoStack } = get();
      if (redoStack.length === 0) return null;

      const entry = redoStack[redoStack.length - 1];
      if (!entry) return null;

      set({
        undoStack: [...undoStack, entry],
        redoStack: redoStack.slice(0, -1),
      });
      return entry;
    },

    canUndo: () => get().undoStack.length > 0,
    canRedo: () => get().redoStack.length > 0,

    removeEntriesById: (entryIds) => {
      if (entryIds.length === 0) return;
      const ids = new Set(entryIds);
      const keepEntry = (entry: HistoryEntry): boolean =>
        (entry.type !== 'stroke' && entry.type !== 'transform') ||
        (!ids.has(entry.entryId) &&
          !(
            entry.type === 'transform' &&
            entry.layers.some(
              (layer) => layer.gpuOnly && layer.historyId && ids.has(layer.historyId)
            )
          ));
      set((state) => ({
        undoStack: state.undoStack.filter(keepEntry),
        redoStack: state.redoStack.filter(keepEntry),
      }));
    },

    clear: () => {
      set({ undoStack: [], redoStack: [] });
    },
  };
});
