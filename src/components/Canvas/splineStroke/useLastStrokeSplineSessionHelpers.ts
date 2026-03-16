import { LOCKED_NOISE_SETTINGS, useToolStore, type ToolType } from '@/stores/tool';
import type { BrushRenderConfig } from '../useBrushRenderer';
import { cloneSplinePath } from './splineTransformUtils';
import type { SplineLabBrushSnapshot } from './splineLabArtifact';
import type { LastStrokeCapture, SplineAnchor, SplinePathModel } from './types';

const ENDPOINT_HANDLE_EPSILON = 1e-3;
const ENDPOINT_HANDLE_LENGTH_RATIO = 0.32;
const ENDPOINT_HANDLE_MIN_LENGTH = 6;
const ENDPOINT_HANDLE_MAX_LENGTH = 96;

export function cloneCapture(capture: LastStrokeCapture): LastStrokeCapture {
  return {
    pointerId: capture.pointerId,
    layerId: capture.layerId,
    tool: capture.tool,
    brushSnapshot: {
      ...capture.brushSnapshot,
    },
    points: capture.points.map((point) => ({ ...point })),
  };
}

export function isEditingStatus(status: 'idle' | 'editing' | 'applying'): boolean {
  return status === 'editing' || status === 'applying';
}

export function shouldSuspendAutoCommitForToolSwitch(
  currentTool: ToolType,
  suspendAutoCommitForTemporaryEyedropper: boolean
): boolean {
  return suspendAutoCommitForTemporaryEyedropper && currentTool === 'eyedropper';
}

export function areAnchorsEqual(left: SplineAnchor, right: SplineAnchor): boolean {
  return (
    left.id === right.id &&
    left.x === right.x &&
    left.y === right.y &&
    left.handleIn.x === right.handleIn.x &&
    left.handleIn.y === right.handleIn.y &&
    left.handleOut.x === right.handleOut.x &&
    left.handleOut.y === right.handleOut.y &&
    left.kind === right.kind &&
    left.role === right.role
  );
}

export function areSplinePathsEqual(
  left: SplinePathModel | null,
  right: SplinePathModel | null
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (left.closed !== right.closed || left.anchors.length !== right.anchors.length) {
    return false;
  }
  return left.anchors.every((anchor, index) => areAnchorsEqual(anchor, right.anchors[index]!));
}

function distanceBetweenPoints(
  left: { x: number; y: number },
  right: { x: number; y: number }
): number {
  return Math.hypot(right.x - left.x, right.y - left.y);
}

function normalizeDirection(
  from: { x: number; y: number },
  to: { x: number; y: number }
): { x: number; y: number } | null {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy);
  if (length <= 1e-6) {
    return null;
  }
  return {
    x: dx / length,
    y: dy / length,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function hasVisibleEndpointHandle(anchor: SplineAnchor): boolean {
  const inDistance = distanceBetweenPoints(anchor, anchor.handleIn);
  const outDistance = distanceBetweenPoints(anchor, anchor.handleOut);
  return inDistance > ENDPOINT_HANDLE_EPSILON || outDistance > ENDPOINT_HANDLE_EPSILON;
}

function synthesizeEndpointHandles(
  anchor: SplineAnchor,
  previousAnchor: SplineAnchor,
  nextAnchor: SplineAnchor
): Pick<SplineAnchor, 'handleIn' | 'handleOut'> {
  const toPrevious = normalizeDirection(anchor, previousAnchor);
  const toNext = normalizeDirection(anchor, nextAnchor);
  const fallback = toNext ?? toPrevious ?? { x: 1, y: 0 };
  const inDirection = toPrevious ?? { x: -fallback.x, y: -fallback.y };
  const outDirection = toNext ?? fallback;
  const inSegmentLength = distanceBetweenPoints(anchor, previousAnchor);
  const outSegmentLength = distanceBetweenPoints(anchor, nextAnchor);
  const inHandleLength = clamp(
    inSegmentLength * ENDPOINT_HANDLE_LENGTH_RATIO,
    ENDPOINT_HANDLE_MIN_LENGTH,
    ENDPOINT_HANDLE_MAX_LENGTH
  );
  const outHandleLength = clamp(
    outSegmentLength * ENDPOINT_HANDLE_LENGTH_RATIO,
    ENDPOINT_HANDLE_MIN_LENGTH,
    ENDPOINT_HANDLE_MAX_LENGTH
  );
  return {
    handleIn: {
      x: anchor.x + inDirection.x * inHandleLength,
      y: anchor.y + inDirection.y * inHandleLength,
    },
    handleOut: {
      x: anchor.x + outDirection.x * outHandleLength,
      y: anchor.y + outDirection.y * outHandleLength,
    },
  };
}

function collapseEndpointHandles(anchor: SplineAnchor): SplineAnchor {
  return {
    ...anchor,
    role: 'endpoint',
    handleIn: { x: anchor.x, y: anchor.y },
    handleOut: { x: anchor.x, y: anchor.y },
  };
}

export function applyClosedStateToEndpoints(
  path: SplinePathModel,
  closed: boolean
): SplinePathModel {
  const nextPath = cloneSplinePath(path);
  nextPath.closed = closed;
  const anchorCount = nextPath.anchors.length;
  if (anchorCount <= 0) {
    return nextPath;
  }

  const firstIndex = 0;
  const lastIndex = anchorCount - 1;

  if (!closed) {
    const first = nextPath.anchors[firstIndex]!;
    const last = nextPath.anchors[lastIndex]!;
    nextPath.anchors[firstIndex] = collapseEndpointHandles(first);
    if (lastIndex !== firstIndex) {
      nextPath.anchors[lastIndex] = collapseEndpointHandles(last);
    }
    return nextPath;
  }

  const updateEndpoint = (
    endpointIndex: number,
    previousIndex: number,
    nextIndex: number
  ): void => {
    const endpoint = nextPath.anchors[endpointIndex]!;
    if (!hasVisibleEndpointHandle(endpoint)) {
      const resolvedHandles = synthesizeEndpointHandles(
        endpoint,
        nextPath.anchors[previousIndex]!,
        nextPath.anchors[nextIndex]!
      );
      nextPath.anchors[endpointIndex] = {
        ...endpoint,
        role: 'turn',
        ...resolvedHandles,
      };
      return;
    }
    nextPath.anchors[endpointIndex] = {
      ...endpoint,
      role: 'turn',
    };
  };

  const firstPreviousIndex = lastIndex;
  const firstNextIndex = anchorCount > 1 ? 1 : 0;
  updateEndpoint(firstIndex, firstPreviousIndex, firstNextIndex);

  if (lastIndex !== firstIndex) {
    const lastPreviousIndex = anchorCount > 1 ? anchorCount - 2 : 0;
    const lastNextIndex = firstIndex;
    updateEndpoint(lastIndex, lastPreviousIndex, lastNextIndex);
  }

  return nextPath;
}

export function arePressureLutsEqual(
  left: Float32Array | undefined,
  right: Float32Array | undefined
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}

export function areBrushSnapshotsEqual(
  left: BrushRenderConfig | null,
  right: BrushRenderConfig | null
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.size === right.size &&
    left.flow === right.flow &&
    left.opacity === right.opacity &&
    left.hardness === right.hardness &&
    left.maskType === right.maskType &&
    left.spacing === right.spacing &&
    left.roundness === right.roundness &&
    left.angle === right.angle &&
    left.color === right.color &&
    left.backgroundColor === right.backgroundColor &&
    left.pressureSizeEnabled === right.pressureSizeEnabled &&
    left.pressureFlowEnabled === right.pressureFlowEnabled &&
    left.pressureOpacityEnabled === right.pressureOpacityEnabled &&
    arePressureLutsEqual(left.globalPressureLut, right.globalPressureLut) &&
    left.maxBrushSpeedPxPerMs === right.maxBrushSpeedPxPerMs &&
    left.brushSpeedSmoothingSamples === right.brushSpeedSmoothingSamples &&
    left.pressureInputGuaranteesDab === right.pressureInputGuaranteesDab &&
    left.toolSmoothingMode === right.toolSmoothingMode &&
    left.pressureCurve === right.pressureCurve &&
    left.texture === right.texture &&
    left.shapeDynamicsEnabled === right.shapeDynamicsEnabled &&
    left.shapeDynamics === right.shapeDynamics &&
    left.scatterEnabled === right.scatterEnabled &&
    left.scatter === right.scatter &&
    left.colorDynamicsEnabled === right.colorDynamicsEnabled &&
    left.colorDynamics === right.colorDynamics &&
    left.wetEdgeEnabled === right.wetEdgeEnabled &&
    left.wetEdge === right.wetEdge &&
    left.buildupEnabled === right.buildupEnabled &&
    left.transferEnabled === right.transferEnabled &&
    left.transfer === right.transfer &&
    left.textureEnabled === right.textureEnabled &&
    left.textureSettings === right.textureSettings &&
    left.noiseEnabled === right.noiseEnabled &&
    left.noiseSize === right.noiseSize &&
    left.noiseSizeJitter === right.noiseSizeJitter &&
    left.noiseDensityJitter === right.noiseDensityJitter &&
    left.dualBrushEnabled === right.dualBrushEnabled &&
    left.dualBrush === right.dualBrush &&
    left.tilingEnabled === right.tilingEnabled &&
    left.selectionHandledByGpu === right.selectionHandledByGpu &&
    left.strokeCompositeMode === right.strokeCompositeMode
  );
}

export function buildReplayBrushSnapshot(
  tool: ToolType,
  recorded: SplineLabBrushSnapshot
): BrushRenderConfig {
  const state = useToolStore.getState();
  return {
    size: recorded.size,
    flow: recorded.flow,
    opacity: recorded.opacity,
    hardness: recorded.hardness,
    maskType: state.brushMaskType,
    spacing: recorded.spacing,
    roundness: state.brushRoundness,
    angle: state.brushAngle,
    color:
      typeof recorded.color === 'string' && recorded.color.length > 0
        ? recorded.color
        : state.brushColor,
    backgroundColor: state.backgroundColor,
    pressureSizeEnabled: recorded.pressureSizeEnabled,
    pressureFlowEnabled: recorded.pressureFlowEnabled,
    pressureOpacityEnabled: recorded.pressureOpacityEnabled,
    toolSmoothingMode: state.toolSmoothingMode,
    pressureCurve: state.pressureCurve,
    texture: state.brushTexture,
    shapeDynamicsEnabled: state.shapeDynamicsEnabled,
    shapeDynamics: state.shapeDynamics,
    scatterEnabled: state.scatterEnabled,
    scatter: state.scatter,
    colorDynamicsEnabled: state.colorDynamicsEnabled,
    colorDynamics: state.colorDynamics,
    wetEdgeEnabled: state.wetEdgeEnabled,
    wetEdge: state.wetEdge,
    buildupEnabled: state.buildupEnabled,
    transferEnabled: state.transferEnabled,
    transfer: state.transfer,
    textureEnabled: state.textureEnabled,
    textureSettings: state.textureSettings,
    noiseEnabled: state.noiseEnabled,
    noiseSize: LOCKED_NOISE_SETTINGS.size,
    noiseSizeJitter: LOCKED_NOISE_SETTINGS.sizeJitter,
    noiseDensityJitter: LOCKED_NOISE_SETTINGS.densityJitter,
    dualBrushEnabled: state.dualBrushEnabled,
    dualBrush: state.dualBrush,
    tilingEnabled: state.tilingEnabled,
    selectionHandledByGpu: false,
    strokeCompositeMode: tool === 'eraser' ? 'erase' : 'paint',
  };
}
