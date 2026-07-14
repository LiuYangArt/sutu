import { create } from 'zustand';
import { guardSelectionMutation } from './canvasMutationGuard';
import { combineMasks, traceMaskToPaths } from '@/utils/selectionAlgorithms';
import {
  calculateBounds,
  pathToMask,
  createMaskFromContours,
  resolveSelectionGeometryFromContours,
  resolveSelectionGeometryFromMask,
} from './selectionGeometry';

/**
 * Selection mode for boolean operations
 * - new: Replace existing selection
 * - add: Add to existing selection (Shift)
 * - subtract: Subtract from existing selection (Alt)
 * - intersect: Intersect with existing selection (Shift+Alt)
 */
export type SelectionMode = 'new' | 'add' | 'subtract' | 'intersect';

/**
 * Lasso tool sub-mode
 * - freehand: Free drawing mode (default)
 * - polygonal: Click to add vertices, double-click to complete
 */
export type LassoMode = 'freehand' | 'polygonal';
export type SelectionShape = 'rect' | 'circle';

/** Selection path point */
export interface SelectionPoint {
  x: number;
  y: number;
  type?: 'freehand' | 'polygonal';
}

/** Selection bounding box */
export interface SelectionBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface SelectionMaskWorkerBuildRequest {
  type: 'build_mask';
  requestId: number;
  path: SelectionPoint[];
  width: number;
  height: number;
}

interface SelectionMaskWorkerBooleanRequest {
  type: 'commit_boolean_selection';
  requestId: number;
  mode: Exclude<SelectionMode, 'new'>;
  path: SelectionPoint[];
  width: number;
  height: number;
  baseBuffer: ArrayBuffer;
}

type SelectionMaskWorkerRequest =
  | SelectionMaskWorkerBuildRequest
  | SelectionMaskWorkerBooleanRequest;

interface SelectionMaskWorkerBuildResponse {
  type: 'build_mask_done';
  requestId: number;
  width: number;
  height: number;
  buffer: ArrayBuffer;
}

interface SelectionMaskWorkerBooleanResponse {
  type: 'commit_boolean_selection_done';
  requestId: number;
  width: number;
  height: number;
  buffer: ArrayBuffer;
  path: SelectionPoint[][];
}

interface SelectionMaskWorkerErrorResponse {
  type: 'build_mask_error' | 'commit_boolean_selection_error';
  requestId: number;
  reason: string;
}

type SelectionMaskWorkerResponse =
  | SelectionMaskWorkerBuildResponse
  | SelectionMaskWorkerBooleanResponse
  | SelectionMaskWorkerErrorResponse;

type BooleanSelectionWorkerResult = {
  mask: ImageData;
  path: SelectionPoint[][];
};

type SelectionMaskWorkerPendingHandler =
  | {
      kind: 'build';
      resolve: (mask: ImageData | null) => void;
      reject: (error: unknown) => void;
    }
  | {
      kind: 'boolean';
      resolve: (result: BooleanSelectionWorkerResult | null) => void;
      reject: (error: unknown) => void;
    };

let selectionMaskWorker: Worker | null | undefined;
let selectionMaskWorkerRequestSeq = 1;
const selectionMaskWorkerPending = new Map<number, SelectionMaskWorkerPendingHandler>();

function ensureSelectionMaskWorker(): Worker | null {
  if (selectionMaskWorker !== undefined) return selectionMaskWorker;
  if (typeof Worker === 'undefined') {
    selectionMaskWorker = null;
    return null;
  }

  try {
    const worker = new Worker(new URL('../workers/selectionMask.worker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onmessage = (event: MessageEvent<SelectionMaskWorkerResponse>) => {
      const payload = event.data;
      const pending = selectionMaskWorkerPending.get(payload.requestId);
      if (!pending) return;
      selectionMaskWorkerPending.delete(payload.requestId);

      if (pending.kind === 'build' && payload.type === 'build_mask_done') {
        const data = new Uint8ClampedArray(payload.buffer);
        pending.resolve(new ImageData(data, payload.width, payload.height));
        return;
      }

      if (pending.kind === 'boolean' && payload.type === 'commit_boolean_selection_done') {
        const data = new Uint8ClampedArray(payload.buffer);
        pending.resolve({
          mask: new ImageData(data, payload.width, payload.height),
          path: payload.path,
        });
        return;
      }

      if (
        payload.type === 'build_mask_error' ||
        payload.type === 'commit_boolean_selection_error'
      ) {
        pending.reject(new Error(payload.reason ?? 'selection mask worker error'));
        return;
      }

      pending.reject(new Error('selection mask worker invalid response'));
    };
    worker.onerror = () => {
      selectionMaskWorker = null;
      const pendings = Array.from(selectionMaskWorkerPending.values());
      selectionMaskWorkerPending.clear();
      for (const pending of pendings) {
        pending.resolve(null);
      }
    };
    selectionMaskWorker = worker;
  } catch {
    selectionMaskWorker = null;
  }
  return selectionMaskWorker;
}

function rasterizeSelectionMaskInWorker(
  path: SelectionPoint[],
  width: number,
  height: number
): Promise<ImageData | null> {
  const worker = ensureSelectionMaskWorker();
  if (!worker) {
    return Promise.resolve(null);
  }

  return new Promise<ImageData | null>((resolve, reject) => {
    const requestId = selectionMaskWorkerRequestSeq++;
    selectionMaskWorkerPending.set(requestId, { kind: 'build', resolve, reject });
    const payload: SelectionMaskWorkerRequest = {
      type: 'build_mask',
      requestId,
      path,
      width,
      height,
    };
    worker.postMessage(payload);
  }).catch(() => null);
}

function buildBooleanSelectionInWorker(
  baseMask: ImageData,
  path: SelectionPoint[],
  mode: Exclude<SelectionMode, 'new'>,
  width: number,
  height: number
): Promise<BooleanSelectionWorkerResult | null> {
  const worker = ensureSelectionMaskWorker();
  if (!worker) {
    return Promise.resolve(null);
  }

  return new Promise<BooleanSelectionWorkerResult | null>((resolve, reject) => {
    const requestId = selectionMaskWorkerRequestSeq++;
    selectionMaskWorkerPending.set(requestId, { kind: 'boolean', resolve, reject });
    const baseBuffer = new Uint8ClampedArray(baseMask.data).buffer;
    const payload: SelectionMaskWorkerRequest = {
      type: 'commit_boolean_selection',
      requestId,
      mode,
      path,
      width,
      height,
      baseBuffer,
    };
    worker.postMessage(payload, [baseBuffer]);
  }).catch(() => null);
}

function waitForRenderTick(): Promise<void> {
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    return new Promise((resolve) => {
      window.requestAnimationFrame(() => resolve());
    });
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function waitForNextMacrotask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function isPointInPolygon(path: SelectionPoint[], x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = path.length - 1; i < path.length; j = i, i += 1) {
    const pi = path[i];
    const pj = path[j];
    if (!pi || !pj) continue;
    const yiAbove = pi.y > y;
    const yjAbove = pj.y > y;
    if (yiAbove === yjAbove) continue;
    const intersectX = ((pj.x - pi.x) * (y - pi.y)) / (pj.y - pi.y || 1e-6) + pi.x;
    if (x < intersectX) {
      inside = !inside;
    }
  }
  return inside;
}

function isPointInSelectionPath(paths: SelectionPoint[][], x: number, y: number): boolean {
  let inside = false;
  for (const contour of paths) {
    if (contour.length < 3) continue;
    if (isPointInPolygon(contour, x, y)) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * Immutable snapshot of selection core state for history.
 * Note: Snapshot stores references (no deep clone). Selection updates should be immutable.
 */
export interface SelectionSnapshot {
  hasSelection: boolean;
  selectionMask: ImageData | null;
  selectionMaskPending: boolean;
  selectionPath: SelectionPoint[][];
  bounds: SelectionBounds | null;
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

interface SelectionState {
  // Core selection data
  hasSelection: boolean;
  selectionMask: ImageData | null; // Bitmap mask (0-255 alpha)
  selectionMaskPending: boolean; // Mask is building asynchronously
  selectionMaskBuildId: number; // Async build token for stale-result guard
  revision: number; // Stable durable selection identity for cross-tool sessions
  selectionPath: SelectionPoint[][]; // Vector paths (contours) for marching ants
  bounds: SelectionBounds | null; // Selection bounding box

  // Interaction state
  isCreating: boolean; // Currently creating selection
  creationPoints: SelectionPoint[]; // Temporary points during creation
  previewPoint: SelectionPoint | null; // Preview point for polygonal mode (cursor position)
  creationStart: SelectionPoint | null; // Start point for rect selection
  selectionMode: SelectionMode; // Boolean operation mode
  lassoMode: LassoMode; // Lasso sub-mode
  selectionShape: SelectionShape; // Marquee shape sub-mode

  // Move state
  isMoving: boolean; // Currently moving selection
  moveStartPoint: SelectionPoint | null; // Starting point of drag
  originalPath: SelectionPoint[][]; // Path before move started
  originalBounds: SelectionBounds | null; // Bounds before move started

  // Rendering state
  featherRadius: number; // Feather radius in pixels
  marchingAntsOffset: number; // Animation offset for marching ants
  showMarchingAnts: boolean;

  // Actions
  setSelectionMode: (mode: SelectionMode) => void;
  setLassoMode: (mode: LassoMode) => void;
  setSelectionShape: (shape: SelectionShape) => void;

  // Selection creation
  beginSelection: (startPoint?: SelectionPoint) => void;
  addCreationPoint: (point: SelectionPoint) => void;
  updatePreviewPoint: (point: SelectionPoint | null) => void; // For polygonal mode preview line
  updateCreationRect: (start: SelectionPoint, end: SelectionPoint) => void;
  commitSelection: (documentWidth: number, documentHeight: number) => void;
  cancelSelection: () => void;

  // Selection operations
  selectAll: (width: number, height: number) => void;
  deselectAll: () => void;
  invertSelection: (width: number, height: number) => void;

  // Selection move
  beginMove: (startPoint: SelectionPoint) => void;
  updateMove: (currentPoint: SelectionPoint, docWidth: number, docHeight: number) => void;
  commitMove: (docWidth: number, docHeight: number) => void;
  commitMoveByOffset: (dx: number, dy: number, docWidth: number, docHeight: number) => void;
  cancelMove: () => void;

  // Marching ants animation
  updateMarchingAnts: () => void;
  toggleMarchingAntsVisibility: () => void;

  // Utility methods
  isPointInSelection: (x: number, y: number) => boolean;
  isPointInBounds: (x: number, y: number) => boolean;
  getSelectionMaskForLayer: () => ImageData | null;

  // History helpers (core state only)
  createSnapshot: () => SelectionSnapshot;
  applySnapshot: (snapshot: SelectionSnapshot | null) => void;
}

/**
 * Create rectangle path from two corner points
 */
function createRectPath(start: SelectionPoint, end: SelectionPoint): SelectionPoint[] {
  const x1 = Math.min(start.x, end.x);
  const y1 = Math.min(start.y, end.y);
  const x2 = Math.max(start.x, end.x);
  const y2 = Math.max(start.y, end.y);

  const points = [
    { x: x1, y: y1 },
    { x: x2, y: y1 },
    { x: x2, y: y2 },
    { x: x1, y: y2 },
    { x: x1, y: y1 },
  ];

  return points.map((p) => ({ ...p, type: 'polygonal' }));
}

/**
 * Create ellipse path from two corner points (bounding rectangle)
 */
function createEllipsePath(start: SelectionPoint, end: SelectionPoint): SelectionPoint[] {
  const x1 = Math.min(start.x, end.x);
  const y1 = Math.min(start.y, end.y);
  const x2 = Math.max(start.x, end.x);
  const y2 = Math.max(start.y, end.y);
  const centerX = (x1 + x2) / 2;
  const centerY = (y1 + y2) / 2;
  const radiusX = (x2 - x1) / 2;
  const radiusY = (y2 - y1) / 2;

  // Use adaptive segment count to avoid polygonal edges on large ellipses.
  // Keep an upper bound to control per-frame generation cost while dragging.
  const maxRadius = Math.max(radiusX, radiusY);
  const perimeterApprox =
    Math.PI *
    (3 * (radiusX + radiusY) - Math.sqrt((3 * radiusX + radiusY) * (radiusX + 3 * radiusY)));
  const chordTargetPx = 10; // target edge length in pixels
  const byPerimeter = Math.ceil(perimeterApprox / chordTargetPx);

  const maxSagittaPx = 0.35; // max arc-to-chord deviation in pixels
  const ratio = maxRadius > 0 ? 1 - maxSagittaPx / maxRadius : 1;
  const angle = Math.acos(Math.max(-1, Math.min(1, ratio)));
  const bySagitta = angle > 0 ? Math.ceil(Math.PI / angle) : 0;

  const segments = Math.max(48, Math.min(360, Math.max(byPerimeter, bySagitta)));
  const points: SelectionPoint[] = [];
  for (let i = 0; i <= segments; i += 1) {
    const theta = (i / segments) * Math.PI * 2;
    points.push({
      x: centerX + Math.cos(theta) * radiusX,
      y: centerY + Math.sin(theta) * radiusY,
      type: 'polygonal',
    });
  }
  return points;
}

export const useSelectionStore = create<SelectionState>()((set, get) => ({
  // Initial state
  hasSelection: false,
  selectionMask: null,
  selectionMaskPending: false,
  selectionMaskBuildId: 0,
  revision: 0,
  selectionPath: [],
  bounds: null,

  isCreating: false,
  creationPoints: [],
  previewPoint: null,
  creationStart: null,
  selectionMode: 'new',
  lassoMode: 'freehand',
  selectionShape: 'rect',

  // Move state
  isMoving: false,
  moveStartPoint: null,
  originalPath: [],
  originalBounds: null,

  featherRadius: 0,
  marchingAntsOffset: 0,
  showMarchingAnts: true,

  // Actions
  setSelectionMode: (mode) => set({ selectionMode: mode }),
  setLassoMode: (mode) => set({ lassoMode: mode }),
  setSelectionShape: (shape) => set({ selectionShape: shape }),

  beginSelection: (startPoint) => {
    guardSelectionMutation('begin-selection');
    set({
      isCreating: true,
      creationPoints: startPoint ? [startPoint] : [],
      creationStart: startPoint ?? null,
    });
  },

  addCreationPoint: (point) =>
    set((state) => ({
      creationPoints: [...state.creationPoints, point],
      previewPoint: null, // Clear preview when adding actual point
    })),

  updatePreviewPoint: (point) =>
    set({
      previewPoint: point,
    }),

  updateCreationRect: (start, end) =>
    set((state) => ({
      creationStart: start,
      creationPoints:
        state.selectionShape === 'circle'
          ? createEllipsePath(start, end)
          : createRectPath(start, end),
    })),

  commitSelection: (documentWidth, documentHeight) => {
    guardSelectionMutation('commit-selection');
    const state = get();
    const path = state.creationPoints.map((point) => ({ ...point }));

    // Need at least 3 points to form a valid selection
    if (path.length < 3) {
      set({
        isCreating: false,
        creationPoints: [],
        previewPoint: null, // Clear preview point
        creationStart: null,
      });
      return;
    }

    // Determine if we should start a new selection or combine with existing
    const isNewSelection =
      state.selectionMode === 'new' || !state.hasSelection || !state.selectionMask;

    if (isNewSelection) {
      const resolvedGeometry = resolveSelectionGeometryFromContours(
        [path],
        documentWidth,
        documentHeight
      );
      const buildId = state.selectionMaskBuildId + 1;

      set({
        hasSelection: resolvedGeometry.hasSelection,
        selectionMask: null,
        selectionMaskPending: resolvedGeometry.hasSelection,
        selectionMaskBuildId: buildId,
        revision: state.revision + 1,
        selectionPath: resolvedGeometry.selectionPath,
        bounds: resolvedGeometry.bounds,
        isCreating: false,
        creationPoints: [],
        previewPoint: null,
        creationStart: null,
        showMarchingAnts: true,
      });

      if (!resolvedGeometry.hasSelection) {
        return;
      }

      const pathForMask = resolvedGeometry.selectionPath[0]!.map((p) => ({ ...p }));
      void (async () => {
        let mask = await rasterizeSelectionMaskInWorker(pathForMask, documentWidth, documentHeight);
        if (!mask) {
          await waitForNextMacrotask();
          const latest = get();
          if (latest.selectionMaskBuildId !== buildId || !latest.hasSelection) {
            return;
          }
          mask = pathToMask(pathForMask, documentWidth, documentHeight);
        }

        set((current) => {
          if (current.selectionMaskBuildId !== buildId || !current.hasSelection) {
            return current;
          }
          return {
            selectionMask: mask,
            selectionMaskPending: false,
            revision: current.revision + 1,
          };
        });
      })();

      return;
    }

    const buildId = state.selectionMaskBuildId + 1;
    const mode = state.selectionMode;
    const baseMask = state.selectionMask;
    if (mode === 'new' || !baseMask) {
      return;
    }
    const pathForMask = path.map((p) => ({ ...p }));
    set({
      selectionMaskPending: true,
      selectionMaskBuildId: buildId,
      revision: state.revision + 1,
      isCreating: false,
      creationPoints: [],
      previewPoint: null, // Clear preview point
      creationStart: null,
    });

    void (async () => {
      await waitForRenderTick();
      let result = await buildBooleanSelectionInWorker(
        baseMask,
        pathForMask,
        mode,
        documentWidth,
        documentHeight
      );
      if (!result) {
        await waitForNextMacrotask();
        const latest = get();
        if (latest.selectionMaskBuildId !== buildId || !latest.selectionMask) {
          return;
        }
        const newMask = pathToMask(pathForMask, documentWidth, documentHeight);
        const finalMask = combineMasks(latest.selectionMask, newMask, mode);
        result = {
          mask: finalMask,
          path: traceMaskToPaths(finalMask),
        };
      }

      set((current) => {
        if (current.selectionMaskBuildId !== buildId) {
          return current;
        }
        const resolvedGeometry = resolveSelectionGeometryFromMask(result.mask, result.path);
        return {
          hasSelection: resolvedGeometry.hasSelection,
          selectionMask: resolvedGeometry.selectionMask,
          selectionMaskPending: false,
          revision: current.revision + 1,
          selectionPath: resolvedGeometry.selectionPath,
          bounds: resolvedGeometry.bounds,
          showMarchingAnts: true,
        };
      });
    })();
  },

  cancelSelection: () => {
    guardSelectionMutation('cancel-selection');
    set((state) => ({
      isCreating: false,
      creationPoints: [],
      previewPoint: null, // Clear preview point
      creationStart: null,
      selectionMaskPending: false,
      selectionMaskBuildId: state.selectionMaskBuildId + 1,
      revision: state.revision + 1,
    }));
  },

  selectAll: (width, height) => {
    guardSelectionMutation('select-all');
    const path = createRectPath({ x: 0, y: 0 }, { x: width, y: height });
    const mask = pathToMask(path, width, height);

    set({
      hasSelection: true,
      selectionMask: mask,
      selectionMaskPending: false,
      selectionMaskBuildId: get().selectionMaskBuildId + 1,
      revision: get().revision + 1,
      selectionPath: [path],
      bounds: { x: 0, y: 0, width, height },
      showMarchingAnts: true,
    });
  },

  deselectAll: () => {
    guardSelectionMutation('deselect-all');
    set((state) => ({
      hasSelection: false,
      selectionMask: null,
      selectionMaskPending: false,
      selectionMaskBuildId: state.selectionMaskBuildId + 1,
      revision: state.revision + 1,
      selectionPath: [],
      bounds: null,
      isCreating: false,
      creationPoints: [],
      previewPoint: null, // Clear preview point
      creationStart: null,
      // Also clear move state
      isMoving: false,
      moveStartPoint: null,
      originalPath: [],
      originalBounds: null,
    }));
  },

  invertSelection: (width, height) => {
    guardSelectionMutation('invert-selection');
    const state = get();
    if (!state.selectionMask) return;

    // Invert the alpha channel of the mask
    const mask = state.selectionMask;
    const inverted = new ImageData(mask.width, mask.height);

    for (let i = 0; i < mask.data.length; i += 4) {
      // Copy RGB (not used, but keep for consistency)
      inverted.data[i] = mask.data[i] ?? 0;
      inverted.data[i + 1] = mask.data[i + 1] ?? 0;
      inverted.data[i + 2] = mask.data[i + 2] ?? 0;
      // Invert alpha
      const alpha = mask.data[i + 3] ?? 0;
      inverted.data[i + 3] = 255 - alpha;
    }

    set({
      selectionMask: inverted,
      selectionMaskPending: false,
      selectionMaskBuildId: state.selectionMaskBuildId + 1,
      revision: state.revision + 1,
      bounds: { x: 0, y: 0, width, height },
      // Note: selectionPath would need complex inversion, keeping as-is for now
    });
  },

  updateMarchingAnts: () =>
    set((state) => ({
      marchingAntsOffset: (state.marchingAntsOffset + 0.15) % 8,
    })),

  toggleMarchingAntsVisibility: () =>
    set((state) => ({
      showMarchingAnts: !state.showMarchingAnts,
    })),

  isPointInSelection: (x, y) => {
    const state = get();
    if (!state.hasSelection) return true; // No selection = all allowed
    if (!state.selectionMask) {
      return isPointInSelectionPath(state.selectionPath, x, y);
    }

    const mask = state.selectionMask;
    const ix = Math.floor(x);
    const iy = Math.floor(y);

    if (ix < 0 || ix >= mask.width || iy < 0 || iy >= mask.height) {
      return false;
    }

    const idx = (iy * mask.width + ix) * 4 + 3; // Alpha channel
    return (mask.data[idx] ?? 0) > 0;
  },

  isPointInBounds: (x, y) => {
    const state = get();
    if (!state.hasSelection || !state.bounds) return false;
    const b = state.bounds;
    return x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height;
  },

  // Selection move actions
  beginMove: (startPoint) => {
    const state = get();
    if (!state.hasSelection) return;

    set({
      isMoving: true,
      moveStartPoint: startPoint,
      originalPath: JSON.parse(JSON.stringify(state.selectionPath)), // Deep copy for array of arrays
      originalBounds: state.bounds ? { ...state.bounds } : null,
    });
  },

  updateMove: (currentPoint, _docWidth, _docHeight) => {
    const state = get();
    if (!state.isMoving || !state.moveStartPoint || !state.originalBounds) return;

    // Calculate offset
    const deltaX = currentPoint.x - state.moveStartPoint.x;
    const deltaY = currentPoint.y - state.moveStartPoint.y;

    // Translate path points (handle multiple contours)
    const newPath = state.originalPath.map((contour) =>
      contour.map((pt) => ({
        ...pt,
        x: pt.x + deltaX,
        y: pt.y + deltaY,
      }))
    );

    set({
      selectionPath: newPath,
      bounds: calculateBounds(newPath),
    });
  },

  commitMove: (docWidth, docHeight) => {
    const state = get();
    if (!state.isMoving) return;
    const resolvedGeometry = resolveSelectionGeometryFromContours(
      state.selectionPath,
      docWidth,
      docHeight
    );

    set({
      hasSelection: resolvedGeometry.hasSelection,
      selectionMask: resolvedGeometry.selectionMask,
      selectionMaskPending: false,
      selectionMaskBuildId: state.selectionMaskBuildId + 1,
      revision: state.revision + 1,
      selectionPath: resolvedGeometry.selectionPath,
      bounds: resolvedGeometry.bounds,
      isMoving: false,
      moveStartPoint: null,
      originalPath: [],
      originalBounds: null,
    });
  },

  commitMoveByOffset: (dx, dy, docWidth, docHeight) => {
    guardSelectionMutation('commit-selection-move');
    const state = get();
    if (!state.hasSelection) return;

    const sourcePath = state.isMoving ? state.originalPath : state.selectionPath;
    const translatedPath = sourcePath.map((contour) =>
      contour.map((point) => ({
        ...point,
        x: point.x + dx,
        y: point.y + dy,
      }))
    );
    const selectionMask = createMaskFromContours(translatedPath, docWidth, docHeight);
    const bounds = calculateBounds(translatedPath);

    set({
      hasSelection: translatedPath.length > 0 && !!bounds,
      selectionMask,
      selectionMaskPending: false,
      selectionMaskBuildId: state.selectionMaskBuildId + 1,
      revision: state.revision + 1,
      selectionPath: translatedPath,
      bounds,
      isMoving: false,
      moveStartPoint: null,
      originalPath: [],
      originalBounds: null,
    });
  },

  cancelMove: () => {
    const state = get();
    if (!state.isMoving) return;

    // Restore original path and bounds
    set({
      selectionPath: state.originalPath,
      bounds: state.originalBounds,
      isMoving: false,
      moveStartPoint: null,
      originalPath: [],
      originalBounds: null,
    });
  },

  getSelectionMaskForLayer: () => {
    const state = get();
    return state.hasSelection ? state.selectionMask : null;
  },

  createSnapshot: () => {
    const { hasSelection, selectionMask, selectionMaskPending, selectionPath, bounds } = get();
    return { hasSelection, selectionMask, selectionMaskPending, selectionPath, bounds };
  },

  applySnapshot: (snapshot) => {
    guardSelectionMutation('apply-selection-snapshot');
    const hasSelection = snapshot?.hasSelection ?? false;
    set({
      hasSelection,
      selectionMask: hasSelection ? (snapshot?.selectionMask ?? null) : null,
      selectionMaskPending: false,
      selectionMaskBuildId: get().selectionMaskBuildId + 1,
      revision: get().revision + 1,
      selectionPath: hasSelection ? (snapshot?.selectionPath ?? []) : [],
      bounds: hasSelection ? (snapshot?.bounds ?? null) : null,

      isCreating: false,
      creationPoints: [],
      previewPoint: null,
      creationStart: null,

      isMoving: false,
      moveStartPoint: null,
      originalPath: [],
      originalBounds: null,
    });
  },
}));
