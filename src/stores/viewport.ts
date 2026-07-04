import { create } from 'zustand';
import {
  clampSkysphereFovDegrees,
  SKYSPHERE_DEFAULT_FOV_DEGREES,
  zoomSkysphereFovByWheelDelta,
} from '@/utils/skysphereCamera';

function resolveRenderedScale(renderedScale: number): number {
  return Number.isFinite(renderedScale) && renderedScale > 0 ? renderedScale : 1;
}

function resolveCanvasSize(canvasSize: number): number {
  return Number.isFinite(canvasSize) && canvasSize > 0 ? canvasSize : 1;
}

function computeFitScale(
  canvasSize: number,
  viewportSize: number,
  renderedScaleAtActualPixels: number,
  padding: number
): number {
  const availableSize = Math.max(1, viewportSize - padding * 2);
  const baseRenderedScale = resolveRenderedScale(renderedScaleAtActualPixels);
  return availableSize / (resolveCanvasSize(canvasSize) * baseRenderedScale);
}

function computeCenteredOffset(
  canvasSize: number,
  viewportSize: number,
  renderedScale: number
): number {
  return (viewportSize - canvasSize * resolveRenderedScale(renderedScale)) / 2;
}

const FIT_PADDING = 40;

export function shouldZoomToFit(
  canvasWidth: number,
  canvasHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  renderedScaleAtActualPixels: number = 1
): boolean {
  const scaleX = computeFitScale(
    canvasWidth,
    viewportWidth,
    renderedScaleAtActualPixels,
    FIT_PADDING
  );
  const scaleY = computeFitScale(
    canvasHeight,
    viewportHeight,
    renderedScaleAtActualPixels,
    FIT_PADDING
  );
  return Math.min(scaleX, scaleY, 1) < 1;
}

function computeZoomToFitState(
  canvasWidth: number,
  canvasHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  renderedScaleAtActualPixels: number = 1
): { scale: number; offsetX: number; offsetY: number } {
  const scaleX = computeFitScale(
    canvasWidth,
    viewportWidth,
    renderedScaleAtActualPixels,
    FIT_PADDING
  );
  const scaleY = computeFitScale(
    canvasHeight,
    viewportHeight,
    renderedScaleAtActualPixels,
    FIT_PADDING
  );
  const scale = Math.min(scaleX, scaleY, 1);
  const renderedScale = scale * resolveRenderedScale(renderedScaleAtActualPixels);

  return {
    scale,
    offsetX: computeCenteredOffset(canvasWidth, viewportWidth, renderedScale),
    offsetY: computeCenteredOffset(canvasHeight, viewportHeight, renderedScale),
  };
}

type PendingViewportLayoutMode = 'center' | 'fit-if-needed';
export type SkysphereViewMode = 'plane' | 'sphere';
export interface SkysphereCamera {
  yaw: number;
  pitch: number;
  fovDegrees: number;
}

function createPendingViewportLayoutState(
  currentRequestId: number,
  canvasWidth: number,
  canvasHeight: number,
  mode: PendingViewportLayoutMode
): Pick<
  ViewportState,
  | 'pendingCenteringRequestId'
  | 'pendingCenteringCanvasWidth'
  | 'pendingCenteringCanvasHeight'
  | 'pendingCenteringMode'
> {
  return {
    pendingCenteringRequestId: currentRequestId + 1,
    pendingCenteringCanvasWidth: canvasWidth,
    pendingCenteringCanvasHeight: canvasHeight,
    pendingCenteringMode: mode,
  };
}

interface ViewportState {
  // Transform state
  scale: number;
  offsetX: number;
  offsetY: number;
  pendingCenteringRequestId: number;
  pendingCenteringCanvasWidth: number | null;
  pendingCenteringCanvasHeight: number | null;
  pendingCenteringMode: PendingViewportLayoutMode;

  // Interaction state
  isPanning: boolean;
  skysphereViewMode: SkysphereViewMode;
  skysphereCamera: SkysphereCamera;

  // Constraints
  minScale: number;
  maxScale: number;

  // Actions
  setScale: (scale: number, centerX?: number, centerY?: number) => void;
  zoomIn: (centerX?: number, centerY?: number) => void;
  zoomOut: (centerX?: number, centerY?: number) => void;
  zoomToFit: (
    canvasWidth: number,
    canvasHeight: number,
    viewportWidth: number,
    viewportHeight: number,
    renderedScaleAtActualPixels?: number
  ) => void;
  resetZoomToCenter: (
    canvasWidth: number,
    canvasHeight: number,
    viewportWidth: number,
    viewportHeight: number,
    renderedScale?: number
  ) => void;
  requestCenterOnNextLayout: (canvasWidth: number, canvasHeight: number) => void;
  requestFitOnNextLayoutIfNeeded: (canvasWidth: number, canvasHeight: number) => void;
  clearPendingCenterOnNextLayout: () => void;
  resetZoom: () => void;
  setOffset: (x: number, y: number) => void;
  pan: (deltaX: number, deltaY: number) => void;
  setIsPanning: (isPanning: boolean) => void;
  setSkysphereViewMode: (mode: SkysphereViewMode) => void;
  toggleSkysphereViewMode: () => void;
  setSkysphereCamera: (
    next: SkysphereCamera | ((current: SkysphereCamera) => SkysphereCamera)
  ) => void;
  zoomSkysphereFov: (wheelDeltaY: number) => void;
}

const ZOOM_STEP = 1.2;
const MIN_SCALE = 0.1;
const MAX_SCALE = 32;

export const useViewportStore = create<ViewportState>((set, get) => ({
  scale: 1,
  offsetX: 0,
  offsetY: 0,
  pendingCenteringRequestId: 0,
  pendingCenteringCanvasWidth: null,
  pendingCenteringCanvasHeight: null,
  pendingCenteringMode: 'center',
  isPanning: false,
  skysphereViewMode: 'plane',
  skysphereCamera: { yaw: 0, pitch: 0, fovDegrees: SKYSPHERE_DEFAULT_FOV_DEGREES },
  minScale: MIN_SCALE,
  maxScale: MAX_SCALE,

  setScale: (newScale, centerX, centerY) => {
    const { scale, offsetX, offsetY, minScale, maxScale } = get();
    const clampedScale = Math.max(minScale, Math.min(maxScale, newScale));

    if (clampedScale === scale) return;

    // If center point provided, zoom around that point
    if (centerX !== undefined && centerY !== undefined) {
      const scaleRatio = clampedScale / scale;
      const newOffsetX = centerX - (centerX - offsetX) * scaleRatio;
      const newOffsetY = centerY - (centerY - offsetY) * scaleRatio;
      set({ scale: clampedScale, offsetX: newOffsetX, offsetY: newOffsetY });
    } else {
      set({ scale: clampedScale });
    }
  },

  zoomIn: (centerX, centerY) => {
    const { scale, maxScale } = get();
    const newScale = Math.min(maxScale, scale * ZOOM_STEP);
    get().setScale(newScale, centerX, centerY);
  },

  zoomOut: (centerX, centerY) => {
    const { scale, minScale } = get();
    const newScale = Math.max(minScale, scale / ZOOM_STEP);
    get().setScale(newScale, centerX, centerY);
  },

  zoomToFit: (
    canvasWidth,
    canvasHeight,
    viewportWidth,
    viewportHeight,
    renderedScaleAtActualPixels = 1
  ) => {
    const nextState = computeZoomToFitState(
      canvasWidth,
      canvasHeight,
      viewportWidth,
      viewportHeight,
      renderedScaleAtActualPixels
    );
    set(nextState);
  },

  resetZoomToCenter: (
    canvasWidth,
    canvasHeight,
    viewportWidth,
    viewportHeight,
    renderedScale = 1
  ) => {
    const offsetX = computeCenteredOffset(canvasWidth, viewportWidth, renderedScale);
    const offsetY = computeCenteredOffset(canvasHeight, viewportHeight, renderedScale);
    set({ scale: 1, offsetX, offsetY });
  },

  requestCenterOnNextLayout: (canvasWidth, canvasHeight) =>
    set((state) =>
      createPendingViewportLayoutState(
        state.pendingCenteringRequestId,
        canvasWidth,
        canvasHeight,
        'center'
      )
    ),

  requestFitOnNextLayoutIfNeeded: (canvasWidth, canvasHeight) =>
    set((state) =>
      createPendingViewportLayoutState(
        state.pendingCenteringRequestId,
        canvasWidth,
        canvasHeight,
        'fit-if-needed'
      )
    ),

  clearPendingCenterOnNextLayout: () =>
    set({
      pendingCenteringCanvasWidth: null,
      pendingCenteringCanvasHeight: null,
      pendingCenteringMode: 'center',
    }),

  resetZoom: () => set({ scale: 1, offsetX: 0, offsetY: 0 }),

  setOffset: (x, y) => set({ offsetX: x, offsetY: y }),

  pan: (deltaX, deltaY) =>
    set((state) => ({
      offsetX: state.offsetX + deltaX,
      offsetY: state.offsetY + deltaY,
    })),

  setIsPanning: (isPanning) => set({ isPanning }),

  setSkysphereViewMode: (mode) => set({ skysphereViewMode: mode }),

  toggleSkysphereViewMode: () =>
    set((state) => ({
      skysphereViewMode: state.skysphereViewMode === 'sphere' ? 'plane' : 'sphere',
    })),

  setSkysphereCamera: (next) =>
    set((state) => {
      const camera = typeof next === 'function' ? next(state.skysphereCamera) : next;
      return {
        skysphereCamera: {
          ...camera,
          fovDegrees: clampSkysphereFovDegrees(camera.fovDegrees),
        },
      };
    }),

  zoomSkysphereFov: (wheelDeltaY) =>
    set((state) => ({
      skysphereCamera: {
        ...state.skysphereCamera,
        fovDegrees: zoomSkysphereFovByWheelDelta(state.skysphereCamera.fovDegrees, wheelDeltaY),
      },
    })),
}));
