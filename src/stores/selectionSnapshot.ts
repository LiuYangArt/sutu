import type { SelectionBounds, SelectionPoint } from './selection';
import type { CompactSelectionMask } from './compactSelectionMask';
import type { SelectionGpuR8Upload } from './selectionGpuMaskPayload';
import type { MarchingAntsOutline } from '@/utils/marchingAntsLod';
/**
 * Immutable snapshot of selection core state for history.
 * Note: Snapshot stores references (no deep clone). Selection updates should be immutable.
 * `marchingAntsOutline` is display-only cached data restored alongside the
 * exact mask; it never participates in change detection or pixel operations.
 */
export interface SelectionSnapshot {
  hasSelection: boolean;
  selectionMask: ImageData | null;
  compactSelectionMask?: CompactSelectionMask | null;
  gpuMaskR8?: SelectionGpuR8Upload | null;
  selectionMaskPending: boolean;
  selectionPath: SelectionPoint[][];
  bounds: SelectionBounds | null;
  marchingAntsOutline: MarchingAntsOutline | null;
}

export function didSelectionChange(before: SelectionSnapshot, after: SelectionSnapshot): boolean {
  return (
    before.hasSelection !== after.hasSelection ||
    before.selectionMask !== after.selectionMask ||
    before.selectionMaskPending !== after.selectionMaskPending ||
    before.selectionPath !== after.selectionPath ||
    before.bounds !== after.bounds
  );
}
