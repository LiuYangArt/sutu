import { create } from 'zustand';
import { guardSelectionMutation } from './canvasMutationGuard';
import { useHistoryStore } from './history';
import {
  runSelectionMaskOperation,
  cancelActiveSelectionMaskOperation,
  translateSelectionMask,
} from './selectionMaskOperations';
import {
  calculateBounds,
  calculateMaskAlphaBounds,
  pathToMask,
  resolveSelectionGeometryFromContours,
  resolveSelectionPathGeometryFromContours,
} from './selectionGeometry';
import { translateMarchingAntsOutline, type MarchingAntsOutline } from '@/utils/marchingAntsLod';
import {
  markLayerAlphaSelectionPerf,
  markLayerAlphaSelectionPerfAt,
} from '@/utils/layerAlphaSelectionPerfDiag';
import { isPointInSelectionPath } from './selectionHitTesting';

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

/**
 * Immutable snapshot of selection core state for history.
 * Note: Snapshot stores references (no deep clone). Selection updates should be immutable.
 * `marchingAntsOutline` is display-only cached data restored alongside the
 * exact mask; it never participates in change detection or pixel operations.
 */
export interface SelectionSnapshot {
  hasSelection: boolean;
  selectionMask: ImageData | null;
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

interface SelectionState {
  // Core selection data
  hasSelection: boolean;
  selectionMask: ImageData | null; // Bitmap mask (0-255 alpha) — the only pixel truth
  selectionMaskPending: boolean; // Mask is building asynchronously
  selectionMaskBuildId: number; // Async build token for stale-result guard
  revision: number; // Stable durable selection identity for cross-tool sessions
  // Vector geometry for user-created selections (rect/lasso/etc). Empty for
  // mask-origin selections: hasSelection && selectionPath.length === 0 is a
  // legal state and pixel operations must use selectionMask/bounds instead.
  selectionPath: SelectionPoint[][];
  bounds: SelectionBounds | null; // Selection bounding box
  // Display-only marching ants LODs (mask-origin selections). Never consumed
  // by mask reconstruction, fill, brush, move, transform or history logic.
  marchingAntsOutline: MarchingAntsOutline | null;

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
  // Live drag offset for mask-origin moves; the overlay shifts the cached
  // display outline by this vector so no contour work runs per pointer move.
  moveOffset: SelectionPoint | null;

  // Rendering state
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
  commitSelection: (
    documentWidth: number,
    documentHeight: number,
    featherRadiusPx: number
  ) => Promise<void>;
  cancelSelection: () => void;

  // Selection operations
  featherCurrentSelection: (radiusPx: number) => Promise<boolean>;
  selectAll: (width: number, height: number) => void;
  deselectAll: () => void;
  invertSelection: (width: number, height: number) => void;

  // Layer alpha selection (replace selection with a layer's raw pixel alpha)
  beginLayerAlphaSelection: () => { requestId: number; before: SelectionSnapshot };
  commitLayerAlphaSelection: (
    requestId: number,
    source: ImageData,
    documentWidth: number,
    documentHeight: number
  ) => Promise<'applied' | 'empty' | 'stale'>;
  failLayerAlphaSelection: (requestId: number, before: SelectionSnapshot) => void;

  // Selection move
  beginMove: (startPoint: SelectionPoint) => void;
  updateMove: (currentPoint: SelectionPoint, docWidth: number, docHeight: number) => void;
  commitMove: (docWidth: number, docHeight: number) => void;
  commitMoveByOffset: (dx: number, dy: number, docWidth: number, docHeight: number) => void;
  cancelMove: () => void;

  // Marching ants animation
  toggleMarchingAntsVisibility: () => void;
  // Rebuild display-only marching ants LODs from the current exact mask
  // (used after operations that produce a fresh mask without cached LODs).
  rebuildMarchingAntsOutline: () => void;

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

export const useSelectionStore = create<SelectionState>()((set, get) => {
  // Bookkeeping for in-flight layer-alpha replacement requests. The stable
  // "before" snapshot must survive rapid re-clicks so history never records a
  // pending intermediate state.
  let layerAlphaBefore: SelectionSnapshot | null = null;
  let layerAlphaRequestId: number | null = null;

  // Display-only outline rebuild from the exact mask. Latest-request-wins:
  // the store build id and mask reference guard against stale completions.
  const scheduleOutlineRebuild = (mask: ImageData): void => {
    const buildId = get().selectionMaskBuildId;
    void (async () => {
      try {
        const result = await runSelectionMaskOperation(
          { kind: 'outline-from-mask', source: mask },
          buildId
        );
        const state = get();
        if (
          state.selectionMaskBuildId !== buildId ||
          !state.hasSelection ||
          state.selectionMask !== mask
        ) {
          return;
        }
        set({ marchingAntsOutline: result.outline ?? null });
      } catch (error) {
        if (get().selectionMaskBuildId === buildId) {
          console.error('[selection] Marching ants outline rebuild failed', {
            buildId,
            size: `${mask.width}x${mask.height}`,
            error,
          });
        }
      }
    })();
  };

  return {
    // Initial state
    hasSelection: false,
    selectionMask: null,
    selectionMaskPending: false,
    selectionMaskBuildId: 0,
    revision: 0,
    selectionPath: [],
    bounds: null,
    marchingAntsOutline: null,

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
    moveOffset: null,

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

    commitSelection: async (documentWidth, documentHeight, featherRadiusPx) => {
      guardSelectionMutation('commit-selection');
      const state = get();
      const path = state.creationPoints.map((point) => ({ ...point }));
      if (path.length < 3) {
        set({
          isCreating: false,
          creationPoints: [],
          previewPoint: null,
          creationStart: null,
        });
        return;
      }

      const clippedGeometry = resolveSelectionPathGeometryFromContours(
        [path],
        documentWidth,
        documentHeight
      );
      if (!clippedGeometry.hasSelection || clippedGeometry.selectionPath.length === 0) {
        set({
          hasSelection: false,
          selectionMask: null,
          selectionMaskPending: false,
          selectionMaskBuildId: state.selectionMaskBuildId + 1,
          revision: state.revision + 1,
          selectionPath: [],
          bounds: null,
          marchingAntsOutline: null,
          moveOffset: null,
          isCreating: false,
          creationPoints: [],
          previewPoint: null,
          creationStart: null,
        });
        return;
      }

      const requestId = state.selectionMaskBuildId + 1;
      const mode =
        state.selectionMode === 'new' || !state.hasSelection || !state.selectionMask
          ? 'new'
          : state.selectionMode;
      set({
        hasSelection: mode === 'new' ? true : state.hasSelection,
        selectionMask: mode === 'new' ? null : state.selectionMask,
        selectionMaskPending: true,
        selectionMaskBuildId: requestId,
        revision: state.revision + 1,
        selectionPath: mode === 'new' ? clippedGeometry.selectionPath : state.selectionPath,
        bounds: mode === 'new' ? clippedGeometry.bounds : state.bounds,
        marchingAntsOutline: mode === 'new' ? null : state.marchingAntsOutline,
        moveOffset: null,
        isCreating: false,
        creationPoints: [],
        previewPoint: null,
        creationStart: null,
        showMarchingAnts: true,
      });

      try {
        const result = await runSelectionMaskOperation(
          {
            kind: 'commit-shape',
            path: clippedGeometry.selectionPath[0]!.map((point) => ({ ...point })),
            mode,
            featherRadiusPx,
            baseMask: mode === 'new' ? null : state.selectionMask,
            baseBounds: mode === 'new' ? null : state.bounds,
            documentWidth,
            documentHeight,
          },
          requestId
        );
        set((current) => {
          if (current.selectionMaskBuildId !== requestId) return current;
          return {
            hasSelection: result.hasSelection,
            selectionMask: result.hasSelection ? result.mask : null,
            selectionMaskPending: false,
            revision: current.revision + 1,
            selectionPath:
              mode === 'new' && featherRadiusPx === 0 ? clippedGeometry.selectionPath : result.path,
            bounds: result.bounds,
            marchingAntsOutline: null,
            showMarchingAnts: true,
          };
        });
      } catch (error) {
        set((current) =>
          current.selectionMaskBuildId === requestId
            ? { selectionMaskPending: false, revision: current.revision + 1 }
            : current
        );
        throw error;
      }
    },
    featherCurrentSelection: async (radiusPx) => {
      guardSelectionMutation('feather-selection');
      const state = get();
      if (
        state.selectionMaskPending ||
        !state.hasSelection ||
        !state.selectionMask ||
        !state.bounds
      ) {
        return false;
      }

      const requestId = state.selectionMaskBuildId + 1;
      set({
        selectionMaskPending: true,
        selectionMaskBuildId: requestId,
        revision: state.revision + 1,
      });
      try {
        const result = await runSelectionMaskOperation(
          {
            kind: 'feather-current',
            sourceMask: state.selectionMask,
            sourceBounds: state.bounds,
            radiusPx,
          },
          requestId
        );
        let applied = false;
        const maskOrigin = state.selectionPath.length === 0;
        set((current) => {
          if (current.selectionMaskBuildId !== requestId) return current;
          applied = true;
          return {
            hasSelection: result.hasSelection,
            selectionMask: result.hasSelection ? result.mask : null,
            selectionMaskPending: false,
            revision: current.revision + 1,
            // Mask-origin selections keep an empty semantic path; the display
            // outline is rebuilt from the feathered mask asynchronously.
            selectionPath: maskOrigin ? [] : result.path,
            bounds: result.bounds,
            marchingAntsOutline: maskOrigin ? null : current.marchingAntsOutline,
          };
        });
        if (applied && maskOrigin && result.hasSelection) {
          scheduleOutlineRebuild(result.mask);
        }
        return applied;
      } catch (error) {
        set((current) =>
          current.selectionMaskBuildId === requestId
            ? { selectionMaskPending: false, revision: current.revision + 1 }
            : current
        );
        throw error;
      }
    },
    cancelSelection: () => {
      guardSelectionMutation('cancel-selection');
      cancelActiveSelectionMaskOperation('cancel-selection');
      set((state) => ({
        isCreating: false,
        creationPoints: [],
        previewPoint: null, // Clear preview point
        creationStart: null,
        selectionMaskPending: false,
        selectionMaskBuildId: state.selectionMaskBuildId + 1,
        revision: state.revision + 1,
        moveOffset: null,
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
        marchingAntsOutline: null,
        moveOffset: null,
        showMarchingAnts: true,
      });
    },

    deselectAll: () => {
      guardSelectionMutation('deselect-all');
      cancelActiveSelectionMaskOperation('deselect-all');
      set((state) => ({
        hasSelection: false,
        selectionMask: null,
        selectionMaskPending: false,
        selectionMaskBuildId: state.selectionMaskBuildId + 1,
        revision: state.revision + 1,
        selectionPath: [],
        bounds: null,
        marchingAntsOutline: null,
        isCreating: false,
        creationPoints: [],
        previewPoint: null, // Clear preview point
        creationStart: null,
        // Also clear move state
        isMoving: false,
        moveStartPoint: null,
        originalPath: [],
        originalBounds: null,
        moveOffset: null,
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

      const maskOrigin = state.selectionPath.length === 0;
      set({
        selectionMask: inverted,
        selectionMaskPending: false,
        selectionMaskBuildId: state.selectionMaskBuildId + 1,
        revision: state.revision + 1,
        bounds: { x: 0, y: 0, width, height },
        // Note: selectionPath would need complex inversion, keeping as-is for now.
        // For mask-origin selections the stale display outline must not stay
        // visible against the inverted mask; rebuild it asynchronously.
        marchingAntsOutline: maskOrigin ? null : state.marchingAntsOutline,
      });
      if (maskOrigin) {
        scheduleOutlineRebuild(inverted);
      }
    },

    beginLayerAlphaSelection: () => {
      guardSelectionMutation('load-layer-alpha-selection');
      cancelActiveSelectionMaskOperation('load-layer-alpha-selection');
      const state = get();
      const previousStillCurrent =
        layerAlphaRequestId !== null && state.selectionMaskBuildId === layerAlphaRequestId;
      if (!previousStillCurrent || !layerAlphaBefore) {
        layerAlphaBefore = state.createSnapshot();
      }
      const before = layerAlphaBefore;
      const requestId = state.selectionMaskBuildId + 1;
      layerAlphaRequestId = requestId;
      // Keep the previous mask/path/bounds visible until the commit lands so the
      // overlay does not flash empty while readback and the Worker run.
      set({
        selectionMaskPending: true,
        selectionMaskBuildId: requestId,
        revision: state.revision + 1,
      });
      return { requestId, before };
    },

    commitLayerAlphaSelection: async (requestId, source, documentWidth, documentHeight) => {
      if (get().selectionMaskBuildId !== requestId) return 'stale';
      const result = await runSelectionMaskOperation(
        {
          kind: 'replace-from-layer-alpha',
          source,
          documentWidth,
          documentHeight,
        },
        requestId
      );
      // Re-check after the await; no further yield before set(), so the pair is
      // atomic on the single-threaded event loop.
      if (get().selectionMaskBuildId !== requestId) return 'stale';
      const before = layerAlphaBefore;
      layerAlphaBefore = null;
      layerAlphaRequestId = null;
      // Phase A lands the exact mask atomically. The semantic path stays empty
      // for mask-origin selections and the previous display outline is hidden
      // immediately so ants never contradict the new mask.
      const committedMask = result.hasSelection ? result.mask : null;
      const applyStartedAt = performance.now();
      set((current) => ({
        hasSelection: result.hasSelection,
        selectionMask: committedMask,
        selectionMaskPending: false,
        revision: current.revision + 1,
        selectionPath: [],
        bounds: result.bounds,
        marchingAntsOutline: null,
        moveOffset: null,
        showMarchingAnts: true,
      }));
      const status = result.hasSelection ? 'applied' : 'empty';
      if (before !== null && (before.hasSelection || result.hasSelection)) {
        useHistoryStore.getState().pushSelection(before);
      }
      markLayerAlphaSelectionPerf(requestId, {
        applyMs: performance.now() - applyStartedAt,
        workerPrepMs: result.metrics?.prepMs ?? null,
        thresholdPixelCount: result.metrics?.thresholdPixelCount ?? null,
      });
      // Phase B: display-only marching ants LODs. A display failure never
      // rolls back the exact mask and never adds another history entry.
      if (result.outlineReady) {
        void result.outlineReady.then(
          (outline) => {
            const state = get();
            if (
              state.selectionMaskBuildId !== requestId ||
              !state.hasSelection ||
              state.selectionMask !== committedMask
            ) {
              return;
            }
            set({ marchingAntsOutline: outline });
            markLayerAlphaSelectionPerfAt(requestId, 'outlineReadyMs');
            markLayerAlphaSelectionPerf(requestId, {
              workerOutlineMs: outline?.generationMs ?? null,
              outlinePointCount: outline
                ? outline.lods.reduce((sum, lod) => sum + lod.pointCount, 0)
                : null,
              outlineDroppedContourCount: outline
                ? outline.lods.reduce((sum, lod) => sum + lod.droppedContourCount, 0)
                : null,
            });
          },
          (error) => {
            if (get().selectionMaskBuildId !== requestId) return;
            console.error('[selection] Marching ants outline phase failed; exact selection kept', {
              requestId,
              size: `${documentWidth}x${documentHeight}`,
              bounds: result.bounds,
              error,
            });
          }
        );
      }
      return status;
    },

    failLayerAlphaSelection: (requestId, before) => {
      if (get().selectionMaskBuildId !== requestId) return;
      layerAlphaBefore = null;
      layerAlphaRequestId = null;
      set((current) => ({
        hasSelection: before.hasSelection,
        selectionMask: before.hasSelection ? before.selectionMask : null,
        selectionMaskPending: false,
        revision: current.revision + 1,
        selectionPath: before.hasSelection ? before.selectionPath : [],
        bounds: before.hasSelection ? before.bounds : null,
        marchingAntsOutline: before.hasSelection ? before.marchingAntsOutline : null,
        moveOffset: null,
      }));
    },

    toggleMarchingAntsVisibility: () =>
      set((state) => ({
        showMarchingAnts: !state.showMarchingAnts,
      })),

    rebuildMarchingAntsOutline: () => {
      const state = get();
      if (!state.hasSelection || !state.selectionMask) return;
      scheduleOutlineRebuild(state.selectionMask);
    },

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

      if (state.originalPath.length > 0) {
        // Vector-origin selection: translate the semantic path for live display.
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
        return;
      }

      // Mask-origin selection: only the exact bounds move; the overlay shifts
      // the cached display outline by moveOffset without touching contours.
      set({
        moveOffset: { x: deltaX, y: deltaY },
        bounds: {
          x: state.originalBounds.x + deltaX,
          y: state.originalBounds.y + deltaY,
          width: state.originalBounds.width,
          height: state.originalBounds.height,
        },
      });
    },

    commitMove: (docWidth, docHeight) => {
      const state = get();
      if (!state.isMoving) return;

      if (state.selectionPath.length > 0) {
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
          marchingAntsOutline: null,
          isMoving: false,
          moveStartPoint: null,
          originalPath: [],
          originalBounds: null,
          moveOffset: null,
        });
        return;
      }

      // Mask-origin move: translate the exact mask (0-255 alpha preserved) and
      // derive exact bounds from the result. The display outline follows by
      // the same integer delta so ants stay aligned with the mask.
      const deltaX = state.moveOffset?.x ?? 0;
      const deltaY = state.moveOffset?.y ?? 0;
      const translatedMask = state.selectionMask
        ? translateSelectionMask(state.selectionMask, deltaX, deltaY, docWidth, docHeight)
        : null;
      const translatedBounds = translatedMask ? calculateMaskAlphaBounds(translatedMask) : null;
      const outlineDeltaX = Math.round(deltaX);
      const outlineDeltaY = Math.round(deltaY);

      set({
        hasSelection: translatedBounds !== null,
        selectionMask: translatedBounds ? translatedMask : null,
        selectionMaskPending: false,
        selectionMaskBuildId: state.selectionMaskBuildId + 1,
        revision: state.revision + 1,
        selectionPath: [],
        bounds: translatedBounds,
        marchingAntsOutline: state.marchingAntsOutline
          ? translateMarchingAntsOutline(state.marchingAntsOutline, outlineDeltaX, outlineDeltaY)
          : null,
        isMoving: false,
        moveStartPoint: null,
        originalPath: [],
        originalBounds: null,
        moveOffset: null,
      });
    },

    commitMoveByOffset: (dx, dy, docWidth, docHeight) => {
      guardSelectionMutation('commit-selection-move');
      const state = get();
      if (!state.hasSelection) return;

      if (state.selectionMask && state.selectionPath.length === 0) {
        // Mask-origin selection: exact mask translation with exact bounds.
        const translatedMask = translateSelectionMask(
          state.selectionMask,
          dx,
          dy,
          docWidth,
          docHeight
        );
        const translatedBounds = calculateMaskAlphaBounds(translatedMask);
        set({
          hasSelection: translatedBounds !== null,
          selectionMask: translatedBounds ? translatedMask : null,
          selectionMaskPending: false,
          selectionMaskBuildId: state.selectionMaskBuildId + 1,
          revision: state.revision + 1,
          selectionPath: [],
          bounds: translatedBounds,
          marchingAntsOutline: state.marchingAntsOutline
            ? translateMarchingAntsOutline(
                state.marchingAntsOutline,
                Math.round(dx),
                Math.round(dy)
              )
            : null,
          isMoving: false,
          moveStartPoint: null,
          originalPath: [],
          originalBounds: null,
          moveOffset: null,
        });
        return;
      }

      const sourcePath = state.isMoving ? state.originalPath : state.selectionPath;
      const translatedPath = sourcePath.map((contour) =>
        contour.map((point) => ({
          ...point,
          x: point.x + dx,
          y: point.y + dy,
        }))
      );
      const selectionMask = state.selectionMask
        ? translateSelectionMask(state.selectionMask, dx, dy, docWidth, docHeight)
        : resolveSelectionGeometryFromContours(translatedPath, docWidth, docHeight).selectionMask;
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
        moveOffset: null,
      });
    },
    cancelMove: () => {
      const state = get();
      if (!state.isMoving) return;

      // Restore original path and bounds; the cached display outline never
      // changed, so clearing the live offset restores the ants position.
      set({
        selectionPath: state.originalPath,
        bounds: state.originalBounds,
        isMoving: false,
        moveStartPoint: null,
        originalPath: [],
        originalBounds: null,
        moveOffset: null,
      });
    },

    getSelectionMaskForLayer: () => {
      const state = get();
      return state.hasSelection ? state.selectionMask : null;
    },

    createSnapshot: () => {
      const {
        hasSelection,
        selectionMask,
        selectionMaskPending,
        selectionPath,
        bounds,
        marchingAntsOutline,
      } = get();
      return {
        hasSelection,
        selectionMask,
        selectionMaskPending,
        selectionPath,
        bounds,
        marchingAntsOutline,
      };
    },

    applySnapshot: (snapshot) => {
      guardSelectionMutation('apply-selection-snapshot');
      cancelActiveSelectionMaskOperation('apply-selection-snapshot');
      const hasSelection = snapshot?.hasSelection ?? false;
      set({
        hasSelection,
        selectionMask: hasSelection ? (snapshot?.selectionMask ?? null) : null,
        selectionMaskPending: false,
        selectionMaskBuildId: get().selectionMaskBuildId + 1,
        revision: get().revision + 1,
        selectionPath: hasSelection ? (snapshot?.selectionPath ?? []) : [],
        bounds: hasSelection ? (snapshot?.bounds ?? null) : null,
        marchingAntsOutline: hasSelection ? (snapshot?.marchingAntsOutline ?? null) : null,

        isCreating: false,
        creationPoints: [],
        previewPoint: null,
        creationStart: null,

        isMoving: false,
        moveStartPoint: null,
        originalPath: [],
        originalBounds: null,
        moveOffset: null,
      });
      // A mask-origin selection restored without its cached display outline
      // (e.g. history entry captured while the outline was pending) rebuilds
      // it asynchronously from the exact mask.
      const state = get();
      if (
        state.hasSelection &&
        state.selectionMask &&
        state.selectionPath.length === 0 &&
        !state.marchingAntsOutline
      ) {
        scheduleOutlineRebuild(state.selectionMask);
      }
    },
  };
});
