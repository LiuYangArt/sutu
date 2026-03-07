import { create } from 'zustand';

function resolveRenderedScale(renderedScale: number): number {
  return Number.isFinite(renderedScale) && renderedScale > 0 ? renderedScale : 1;
}

function computeCenteredOffset(
  canvasSize: number,
  viewportSize: number,
  renderedScale: number
): number {
  return (viewportSize - canvasSize * resolveRenderedScale(renderedScale)) / 2;
}

interface ViewportState {
  // Transform state
  scale: number;
  offsetX: number;
  offsetY: number;
  pendingCenteringRequestId: number;
  pendingCenteringCanvasWidth: number | null;
  pendingCenteringCanvasHeight: number | null;

  // Interaction state
  isPanning: boolean;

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
    viewportHeight: number
  ) => void;
  resetZoomToCenter: (
    canvasWidth: number,
    canvasHeight: number,
    viewportWidth: number,
    viewportHeight: number,
    renderedScale?: number
  ) => void;
  requestCenterOnNextLayout: (canvasWidth: number, canvasHeight: number) => void;
  clearPendingCenterOnNextLayout: () => void;
  resetZoom: () => void;
  setOffset: (x: number, y: number) => void;
  pan: (deltaX: number, deltaY: number) => void;
  setIsPanning: (isPanning: boolean) => void;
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
  isPanning: false,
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

  zoomToFit: (canvasWidth, canvasHeight, viewportWidth, viewportHeight) => {
    const padding = 40;
    const availableWidth = viewportWidth - padding * 2;
    const availableHeight = viewportHeight - padding * 2;

    const scaleX = availableWidth / canvasWidth;
    const scaleY = availableHeight / canvasHeight;
    const newScale = Math.min(scaleX, scaleY, 1); // Don't zoom in beyond 100%

    // Center the canvas
    const offsetX = (viewportWidth - canvasWidth * newScale) / 2;
    const offsetY = (viewportHeight - canvasHeight * newScale) / 2;

    set({ scale: newScale, offsetX, offsetY });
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
    set((state) => ({
      pendingCenteringRequestId: state.pendingCenteringRequestId + 1,
      pendingCenteringCanvasWidth: canvasWidth,
      pendingCenteringCanvasHeight: canvasHeight,
    })),

  clearPendingCenterOnNextLayout: () =>
    set({ pendingCenteringCanvasWidth: null, pendingCenteringCanvasHeight: null }),

  resetZoom: () => set({ scale: 1, offsetX: 0, offsetY: 0 }),

  setOffset: (x, y) => set({ offsetX: x, offsetY: y }),

  pan: (deltaX, deltaY) =>
    set((state) => ({
      offsetX: state.offsetX + deltaX,
      offsetY: state.offsetY + deltaY,
    })),

  setIsPanning: (isPanning) => set({ isPanning }),
}));
