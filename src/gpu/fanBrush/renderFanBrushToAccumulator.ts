import { FanBrushPipeline } from './FanBrushPipeline';
import {
  buildFanBrushTriangles,
  computeFanBrushDirtyRect,
  type FanBrushPoint,
  type FanBrushRenderSettings,
} from './fanBrushGeometry';
import type { Rect } from '@/utils/strokeBuffer';
import type { SparseScratchPlane } from '@/gpu/resources/SparseScratchPool';

interface FanAccumulatorHost {
  active: boolean;
  fanBrushActive: boolean;
  width: number;
  height: number;
  currentRenderScale?: number;
  device: GPUDevice;
  primaryScratch?: SparseScratchPlane;
  pingPongBuffer?: {
    source: GPUTexture;
    textureWidth?: number;
    textureHeight?: number;
    getClearTargets: () => readonly GPUTexture[];
  };
  beginStroke: () => void;
  expandDirtyRectForRect: (rect: Rect) => void;
  requestPreviewUpdate: (rect: Rect | null) => void;
}

export function renderFanBrushToAccumulator(
  hostInput: unknown,
  pipeline: FanBrushPipeline,
  points: readonly FanBrushPoint[],
  settings: FanBrushRenderSettings
): void {
  const host = hostInput as FanAccumulatorHost;
  if (!host.active) host.beginStroke();
  host.fanBrushActive = true;
  const vertices = buildFanBrushTriangles(points);
  const rect = computeFanBrushDirtyRect(points, host.width, host.height);
  if (!rect || vertices.length === 0) return;
  if (host.primaryScratch) {
    pipeline.renderToSparsePlane(
      host.primaryScratch,
      vertices,
      settings,
      rect,
      host.width,
      host.height,
      host.currentRenderScale ?? 1.0
    );
  } else if (host.pingPongBuffer) {
    pipeline.render(
      host.pingPongBuffer.source,
      vertices,
      settings,
      host.width,
      host.height,
      host.pingPongBuffer.getClearTargets(),
      host.pingPongBuffer.textureWidth,
      host.pingPongBuffer.textureHeight
    );
  }
  host.expandDirtyRectForRect(rect);
  host.requestPreviewUpdate(rect);
}
