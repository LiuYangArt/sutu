import type { Rect } from '@/utils/strokeBuffer';
import type { SparseScratchPlane } from '@/gpu/resources/SparseScratchPool';
import { LassoTextureClipPipeline } from './LassoTextureClipPipeline';
import {
  computeLassoRandomOffset,
  tessellateLassoStroke,
  type LassoStrokePoint,
  type LassoTessellationResult,
} from './lassoTessellation';
import {
  LassoTextureStrokePipeline,
  type LassoTextureRenderSettings,
} from './LassoTextureStrokePipeline';

interface Host {
  active: boolean;
  width: number;
  height: number;
  currentRenderScale?: number;
  primaryScratch?: SparseScratchPlane;
  pingPongBuffer?: {
    source: GPUTexture;
    textureWidth: number;
    textureHeight: number;
  };
  beginStroke: () => void;
  expandDirtyRectForRect: (rect: Rect) => void;
  requestPreviewUpdate: (rect: Rect | null) => void;
}

export function renderLassoTextureToAccumulator(
  hostInput: unknown,
  pipeline: LassoTextureStrokePipeline,
  points: readonly LassoStrokePoint[],
  settings: LassoTextureRenderSettings,
  clipPipeline: LassoTextureClipPipeline | null = null,
  clippedSparsePlane: SparseScratchPlane | null = null
): LassoTessellationResult {
  const host = hostInput as Host;
  if (!host.active) host.beginStroke();
  const mesh = tessellateLassoStroke(points, { size: settings.size, subd: settings.subd });
  if (!mesh.bounds || mesh.vertices.length === 0) return mesh;
  const firstPoint = mesh.points[0]!;
  const randomOffset = computeLassoRandomOffset(
    settings.strokeTime,
    firstPoint.x,
    firstPoint.y,
    mesh.points.length * 2
  );
  const paddedBounds = {
    left: Math.max(0, Math.floor(mesh.bounds.left - 8)),
    top: Math.max(0, Math.floor(mesh.bounds.top - 8)),
    right: Math.min(host.width, Math.ceil(mesh.bounds.right + 8)),
    bottom: Math.min(host.height, Math.ceil(mesh.bounds.bottom + 8)),
  };

  let previewBounds = paddedBounds;
  if (host.primaryScratch) {
    const scale = host.currentRenderScale ?? 1.0;
    pipeline.renderToSparsePlane(
      host.primaryScratch,
      mesh.vertices,
      settings,
      paddedBounds,
      host.width,
      host.height,
      scale,
      randomOffset
    );
    if (clipPipeline && clippedSparsePlane) {
      previewBounds = clipPipeline.renderSparse(
        host.primaryScratch,
        clippedSparsePlane,
        mesh.vertices,
        paddedBounds,
        host.width,
        host.height,
        scale
      );
    }
  } else if (host.pingPongBuffer) {
    pipeline.render(
      host.pingPongBuffer.source,
      mesh.vertices,
      settings,
      host.width,
      host.height,
      randomOffset,
      host.pingPongBuffer.textureWidth,
      host.pingPongBuffer.textureHeight
    );
    if (clipPipeline) {
      previewBounds = clipPipeline.render(
        host.pingPongBuffer.source,
        mesh.vertices,
        paddedBounds,
        host.width,
        host.height,
        host.pingPongBuffer.textureWidth,
        host.pingPongBuffer.textureHeight
      );
    }
  }
  host.expandDirtyRectForRect(previewBounds);
  host.requestPreviewUpdate(previewBounds);
  return mesh;
}
