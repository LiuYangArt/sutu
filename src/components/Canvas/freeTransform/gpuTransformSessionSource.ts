import type { TransformBounds } from '@/types/transform';
import { floatingEditSessionStore } from '../floatingEdit/public';
import type { EditableTarget } from './freeTransformTargetUtils';
import type { TransformLayerSource } from './types';
import {
  splitImageBySelectionMask,
  createLocalFloatingSelectionOwner,
} from './freeTransformImageUtils';

export function createTransformSources(
  targets: EditableTarget[],
  sourceBounds: TransformBounds,
  transformSelectionMask: ImageData | null,
  transformHandoff: TransformLayerSource['transformHandoff'],
  revision: number
) {
  let reusableFloatingSession: ReturnType<(typeof floatingEditSessionStore)['bind']> = null;
  const canReuseSingleLayerSession = targets.length === 1 && !!transformSelectionMask;
  if (canReuseSingleLayerSession) {
    const targetLayerId = targets[0]?.id;
    if (targetLayerId && transformSelectionMask) {
      const handle = floatingEditSessionStore.peek();
      reusableFloatingSession = handle
        ? floatingEditSessionStore.bind({
            sessionId: handle.sessionId,
            layerId: targetLayerId,
            revision: revision,
          })
        : null;
    }
  }

  return new Map<string, TransformLayerSource>(
    targets.map((target) => {
      const selectionMaskForTarget = transformSelectionMask;
      const handoffForTarget = transformHandoff?.layerId === target.id ? transformHandoff : null;
      const selectionSplit =
        selectionMaskForTarget && !handoffForTarget && !target.readOnly
          ? splitImageBySelectionMask(target.beforeImage, selectionMaskForTarget, sourceBounds)
          : null;
      const sourceEntry: TransformLayerSource = {
        lease: target.lease,
        readOnly: target.readOnly,
        get beforeImage() {
          return target.beforeImage;
        },
        baseImage: selectionSplit?.baseImage ?? null,
        floatingImage: selectionSplit?.floatingImage ?? null,
        gpuSourceCanvas: null,
        gpuSourceTextureOrigin: [0, 0],
        gpuBaseCanvas: null,
        gpuBaseImage: selectionSplit?.baseImage ?? null,
        cpuWarpPreviewImage: null,
        cpuWarpPreviewDirtyRect: null,
        floatingSessionId: null,
        transformHandoff: handoffForTarget,
      };
      if (target.readOnly) {
        sourceEntry.gpuSourceTextureOrigin = [sourceBounds.x, sourceBounds.y];
      } else if (selectionMaskForTarget) {
        if (handoffForTarget) {
          sourceEntry.gpuSourceCanvas = handoffForTarget.floatingCanvas;
          sourceEntry.gpuSourceTextureOrigin = [
            handoffForTarget.currentBounds.x,
            handoffForTarget.currentBounds.y,
          ];
          sourceEntry.floatingSessionId = handoffForTarget.sessionId;
        } else if (reusableFloatingSession && reusableFloatingSession.layerId === target.id) {
          const sourceX = reusableFloatingSession.sourceBounds.x + reusableFloatingSession.offsetX;
          const sourceY = reusableFloatingSession.sourceBounds.y + reusableFloatingSession.offsetY;
          sourceEntry.gpuSourceCanvas = reusableFloatingSession.floatingCanvas;
          sourceEntry.gpuSourceTextureOrigin = [sourceX, sourceY];
          sourceEntry.floatingSessionId = reusableFloatingSession.sessionId;
        } else {
          const owner = createLocalFloatingSelectionOwner({
            sourceImage: target.beforeImage,
            selectionMask: selectionMaskForTarget,
            sourceBounds,
          });
          sourceEntry.gpuSourceCanvas = owner.floatingCanvas;
          sourceEntry.gpuSourceTextureOrigin = [sourceBounds.x, sourceBounds.y];
        }
      }
      return [target.id, sourceEntry];
    })
  );
}
