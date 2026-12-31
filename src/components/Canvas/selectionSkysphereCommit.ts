import { publishSelection } from '@/document/selectionWrite';
import { useSelectionStore, type SelectionMode, type SelectionPoint } from '@/stores/selection';
import { commitSkysphereSelectionMask } from '@/stores/skysphereSelectionMask';
import type { SkyspherePreviewAngles } from './canvasUi/skysphereProjection';

export interface SkysphereSelectionContext {
  enabled: boolean;
  angles: SkyspherePreviewAngles;
  width: number;
  height: number;
}

export function commitSkysphereCreationPath(params: {
  historyBefore?: import('@/stores/selection').SelectionSnapshot;
  path: SelectionPoint[];
  mode: SelectionMode;
  context: SkysphereSelectionContext | undefined;
}): number {
  const { path, mode, context } = params;
  if (!context?.enabled || path.length < 3) {
    throw new Error('[Selection] Invalid skysphere selection commit');
  }

  const state = useSelectionStore.getState();
  const result = commitSkysphereSelectionMask({
    path,
    width: context.width,
    height: context.height,
    angles: context.angles,
    mode,
    hasSelection: state.hasSelection,
    baseMask: state.selectionMask,
  });
  const buildId = state.selectionMaskBuildId + 1;

  if (
    !publishSelection(
      () =>
        useSelectionStore.setState({
          revision: state.revision + 1,
          completedMaskBuildId: buildId,
          compactSelectionMask: null,
          gpuMaskR8: null,
          selectionMaskRevision: null,
          marchingAntsOutline: null,
          hasSelection: result.hasSelection,
          selectionMask: result.hasSelection ? result.mask : null,
          selectionMaskPending: false,
          selectionMaskBuildId: buildId,
          selectionPath: result.hasSelection ? result.path : [],
          bounds: result.hasSelection ? result.bounds : null,
          isCreating: false,
          creationPoints: [],
          previewPoint: null,
          creationStart: null,
        }),
      !!params.historyBefore,
      undefined,
      undefined,
      params.historyBefore
    )
  )
    return -1;

  return buildId;
}
