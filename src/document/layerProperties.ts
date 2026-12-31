import { getPaintInputActivity } from '@/stores/canvasContentActivity';
import { isAppExitBlockingInput } from '@/stores/appExit';
import { useDocumentStore, type Layer } from '@/stores/document';
import { useHistoryStore, type LayerPropsChange } from '@/stores/history';
import { useSelectionStore } from '@/stores/selection';
import { useTransformToolbarStore } from '@/stores/transformToolbar';
import type { LayerRenderer } from '@/utils/layerRenderer';
import { BLEND_MODE_MENU_ITEMS } from '@/utils/blendModeMenu';
import { beginLayerEdit, layerPreviewActive } from './layerRecovery';
import { documentTarget, prepareWrite, sameDocument, documentWriteActive } from './transactions';

type Patch = { opacity: number } | { blendMode: Layer['blendMode'] };
export interface LayerEffects {
  renderer: LayerRenderer | null;
  before?: () => void;
  refresh: (ids: string[]) => void;
  busy?: () => boolean;
}

export function commitLayerProperties(ids: string[], patch: Patch, effects: LayerEffects) {
  const unique = [...new Set(ids)];
  if (
    isAppExitBlockingInput() ||
    getPaintInputActivity().strokeActive ||
    !unique.length ||
    documentWriteActive() ||
    effects.busy?.() ||
    useTransformToolbarStore.getState().isActive
  )
    return 0;
  if (
    'opacity' in patch
      ? !Number.isFinite(patch.opacity)
      : !BLEND_MODE_MENU_ITEMS.some(
          (item) => item.kind === 'mode' && item.value === patch.blendMode
        )
  )
    return 0;
  const origin = documentTarget();
  const available = () =>
    unique.every((id) => useDocumentStore.getState().layers.some((l) => l.id === id && !l.locked));
  if (!available()) return 0;
  effects.before?.();
  if (!sameDocument(origin) || !available()) return 0;
  const doc = useDocumentStore.getState();
  const selection = useSelectionStore.getState();
  const target = {
    ...documentTarget(),
    layerId: unique[0]!,
    selectionGeneration: selection.selectionMaskBuildId,
    expectedSelectionRevision: selection.selectionMaskRevision,
  };
  const changes: LayerPropsChange[] = [];
  const next = doc.layers.map((layer) => {
    if (!unique.includes(layer.id)) return layer;
    const opacity = 'opacity' in patch ? Math.min(100, Math.max(0, patch.opacity)) : layer.opacity;
    const blendMode = 'blendMode' in patch ? patch.blendMode : layer.blendMode;
    if (opacity === layer.opacity && blendMode === layer.blendMode) return layer;
    changes.push({
      layerId: layer.id,
      beforeOpacity: layer.opacity,
      beforeBlendMode: layer.blendMode,
      afterOpacity: opacity,
      afterBlendMode: blendMode,
    });
    return { ...layer, opacity, blendMode };
  });
  if (!changes.length) return 0;
  return publish(doc, target, changes, next, effects);
}

export function replayLayerProperties(direction: 'undo' | 'redo', effects: LayerEffects) {
  const history = useHistoryStore.getState();
  const stack = direction === 'undo' ? history.undoStack : history.redoStack;
  const entry = stack[stack.length - 1];
  if (entry?.type !== 'layerProps') return undefined;
  if (!effects.renderer || layerPreviewActive() || !entry.changes.length) return false;
  const doc = useDocumentStore.getState(),
    selection = useSelectionStore.getState();
  const target = {
    ...documentTarget(),
    layerId: entry.changes[0]!.layerId,
    selectionGeneration: selection.selectionMaskBuildId,
    expectedSelectionRevision: selection.selectionMaskRevision,
  };
  const changes: LayerPropsChange[] = [];
  const next = doc.layers.map((layer) => {
    const c = entry.changes.find((item) => item.layerId === layer.id);
    if (!c) return layer;
    const opacity = direction === 'undo' ? c.beforeOpacity : c.afterOpacity;
    const blendMode = direction === 'undo' ? c.beforeBlendMode : c.afterBlendMode;
    changes.push({
      layerId: layer.id,
      beforeOpacity: layer.opacity,
      beforeBlendMode: layer.blendMode,
      afterOpacity: opacity,
      afterBlendMode: blendMode,
    });
    return { ...layer, opacity, blendMode };
  });
  if (changes.length !== entry.changes.length) return false;
  return (
    publish(
      doc,
      target,
      changes,
      next,
      { ...effects, busy: () => useHistoryStore.getState() !== history || !!effects.busy?.() },
      () => history[direction]() === entry
    ) > 0
  );
}

function publish(
  doc: ReturnType<typeof useDocumentStore.getState>,
  target: import('./transactions').WriteTarget,
  changes: LayerPropsChange[],
  next: Layer[],
  effects: LayerEffects,
  advance?: () => boolean
) {
  const tx = prepareWrite(target, () => {
    const mask = useSelectionStore.getState();
    return (
      useDocumentStore.getState().layers === doc.layers &&
      !effects.busy?.() &&
      !useTransformToolbarStore.getState().isActive &&
      mask.selectionMaskBuildId === target.selectionGeneration &&
      mask.selectionMaskRevision === target.expectedSelectionRevision
    );
  });
  if (!tx) return 0;
  try {
    const finish = beginLayerEdit();
    const history = useHistoryStore.getState();
    const changedIds = changes.map((c) => c.layerId);
    const committed = tx.commit(() => {
      const attempted: LayerPropsChange[] = [];
      try {
        for (const c of changes) {
          attempted.push(c);
          effects.renderer?.updateLayer(c.layerId, {
            opacity: c.afterOpacity,
            blendMode: c.afterBlendMode,
          });
        }
        if (!tx.valid()) throw Error('Stale layer metadata');
        useDocumentStore.setState({ layers: next, isDirty: true });
        if (advance) {
          if (!advance()) throw Error('Stale history');
        } else history.pushLayerProps(changes);
        if (useHistoryStore.getState().undoStack === history.undoStack)
          throw Error('Layer history missing');
      } catch (error) {
        if (sameDocument(target) && useHistoryStore.getState().undoStack !== history.undoStack) {
          console.error('[Document] Layer subscriber failed after publication', error);
          return true;
        }
        if (sameDocument(target)) {
          if (useDocumentStore.getState().layers === next)
            useDocumentStore.setState({ layers: doc.layers, isDirty: doc.isDirty });
          for (const c of attempted.reverse()) {
            try {
              effects.renderer?.updateLayer(c.layerId, {
                opacity: c.beforeOpacity,
                blendMode: c.beforeBlendMode,
              });
            } catch (rollback) {
              console.error('[Document] Renderer needs refresh', rollback);
            }
          }
        }
        throw error;
      }
      return true;
    });
    if (!committed) return 0;
    try {
      effects.refresh(changedIds);
    } finally {
      finish?.(changedIds);
    }
    return changes.length;
  } finally {
    tx.abort();
  }
}
