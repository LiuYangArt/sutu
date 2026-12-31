import {
  getCompactSelectionMaskFromImageData,
  buildSelectionGpuR8FromCompactMask,
} from '@/stores/compactSelectionMask';
import type { SelectionSnapshot } from '@/stores/selection';
import type { TransformSessionState } from '@/types/transform';
import { cloneImageData } from './freeTransformImageUtils';
import { shouldUseWarpRender } from './freeTransformSessionUtils';

export function buildGpuTransformSessionDiagPayload(
  target: TransformSessionState
): Record<string, unknown> {
  return {
    sessionId: target.sessionId,
    layerCount: target.targetLayerIds.length,
    activeLayerId: target.targetLayerIds[0] ?? null,
    modeLock: target.modeLock,
    useWarp: shouldUseWarpRender(target),
    selectionProfile: target.selectionProfile,
    hasSelectionBefore: !!target.selectionBefore?.hasSelection,
  };
}

export function cloneSelectionSnapshot(snapshot: SelectionSnapshot): SelectionSnapshot {
  const compact =
    snapshot.compactSelectionMask ?? getCompactSelectionMaskFromImageData(snapshot.selectionMask);
  return {
    compactSelectionMask: compact,
    gpuMaskR8: snapshot.gpuMaskR8 ?? buildSelectionGpuR8FromCompactMask(compact),
    hasSelection: snapshot.hasSelection,
    selectionMask: compact
      ? snapshot.selectionMask
      : snapshot.selectionMask
        ? cloneImageData(snapshot.selectionMask)
        : null,
    selectionMaskPending: snapshot.selectionMaskPending,
    selectionPath: snapshot.selectionPath.map((path) =>
      path.map((point) => ({ x: point.x, y: point.y }))
    ),
    bounds: snapshot.bounds
      ? {
          x: snapshot.bounds.x,
          y: snapshot.bounds.y,
          width: snapshot.bounds.width,
          height: snapshot.bounds.height,
        }
      : null,
    // Display-only cache is immutable; sharing the reference is safe.
    marchingAntsOutline: snapshot.marchingAntsOutline,
  };
}
