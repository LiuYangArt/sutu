import { surfaceActions } from '@/document/surfaceActions';
import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import { guardCanvasMutation } from './canvasMutationGuard';
import { resetCanvasDirtyTiles } from './canvasDirtyTiles';
import {
  bumpDocumentSessionEpoch,
  clearDesktopWorkspaceBaselineFingerprints,
} from './desktopWorkspaceState';

// Types
export interface Layer {
  id: string;
  name: string;
  type: 'raster' | 'group' | 'adjustment';
  visible: boolean;
  locked: boolean;
  opacity: number;
  blendMode: BlendMode;
  parent?: string;
  children?: string[];
  thumbnail?: string; // Data URL
  isBackground?: boolean; // Background layer cannot be erased to transparency
}

export type BlendMode =
  | 'normal'
  | 'dissolve'
  | 'darken'
  | 'multiply'
  | 'color-burn'
  | 'linear-burn'
  | 'darker-color'
  | 'lighten'
  | 'screen'
  | 'color-dodge'
  | 'linear-dodge'
  | 'lighter-color'
  | 'overlay'
  | 'soft-light'
  | 'hard-light'
  | 'vivid-light'
  | 'linear-light'
  | 'pin-light'
  | 'hard-mix'
  | 'difference'
  | 'exclusion'
  | 'subtract'
  | 'divide'
  | 'hue'
  | 'saturation'
  | 'color'
  | 'luminosity';

export type FileFormat = 'ora' | 'tiff' | 'psd';

export type CanvasAnchor =
  | 'top-left'
  | 'top'
  | 'top-right'
  | 'left'
  | 'center'
  | 'right'
  | 'bottom-left'
  | 'bottom'
  | 'bottom-right';

export type ResampleMode = 'nearest' | 'bilinear' | 'bicubic';

export interface ResizeCanvasOptions {
  width: number;
  height: number;
  anchor: CanvasAnchor;
  scaleContent: boolean;
  extensionColor: string;
  resampleMode: ResampleMode;
}

export type NewDocumentBackgroundPreset = 'transparent' | 'white' | 'black' | 'current-bg';
export type DocumentKind = 'canvas' | 'skysphere';

export interface DocumentMetadata {
  documentKind: DocumentKind;
  sourceIccHex?: string;
}

export interface NewDocumentBackgroundConfig {
  preset: NewDocumentBackgroundPreset;
  fillColor?: string;
}

interface DocumentState {
  // Document properties
  width: number;
  height: number;
  dpi: number;
  backgroundFillColor: string;
  metadata: DocumentMetadata;

  // Internal: only user-triggered layer adds should be recorded in history
  pendingHistoryLayerAdds: string[];

  // File management
  filePath: string | null;
  fileFormat: FileFormat | null;
  isDirty: boolean;

  // Layers
  layers: Layer[];
  activeLayerId: string | null;
  selectedLayerIds: string[];
  layerSelectionAnchorId: string | null;
  layerSwitchLockedLayerId: string | null;

  // Actions
  initDocument: (config: {
    width: number;
    height: number;
    dpi: number;
    background?: NewDocumentBackgroundConfig;
    metadata?: Partial<DocumentMetadata>;
  }) => void;
  reset: () => void;
  resizeCanvas: (options: ResizeCanvasOptions) => Promise<boolean>;
  setDocumentKind: (documentKind: DocumentKind) => void;

  // Layer actions
  addLayer: (config: {
    name: string;
    type: Layer['type'];
    placement?: 'above-active' | 'top';
  }) => void;
  removeLayer: (id: string) => void;
  duplicateLayer: (id: string) => string | null; // Returns new layer ID
  setActiveLayer: (id: string) => void;
  setLayerSelection: (ids: string[], activeId?: string | null, anchorId?: string | null) => void;
  clearLayerSelection: () => void;
  setLayerSwitchLockedLayerId: (id: string | null) => void;
  toggleLayerVisibility: (id: string) => void;
  toggleLayerLock: (id: string) => void;
  setLayerOpacity: (id: string, opacity: number) => void;
  setLayerBlendMode: (id: string, blendMode: BlendMode) => void;
  renameLayer: (id: string, name: string) => void;
  updateLayerThumbnail: (id: string, thumbnail: string) => void;
  moveLayer: (id: string, toIndex: number) => void;
  moveLayers: (ids: string[], toIndex: number) => void;

  // File management actions
  setFilePath: (path: string | null, format: FileFormat | null) => void;
  setDirty: (dirty: boolean) => void;
  markDirty: () => void;

  // Internal helpers
  consumePendingHistoryLayerAdd: (id: string) => boolean;
}

// Helper to generate unique IDs
export const generateLayerId = () =>
  `layer_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
type LayerSelectionState = Pick<
  DocumentState,
  'activeLayerId' | 'selectedLayerIds' | 'layerSelectionAnchorId'
>;

function selectSingleLayer(state: LayerSelectionState, layerId: string): void {
  state.activeLayerId = layerId;
  state.selectedLayerIds = [layerId];
  state.layerSelectionAnchorId = layerId;
}

function isLayerSwitchLocked(
  lockedLayerId: string | null,
  nextActiveLayerId: string | null
): boolean {
  return lockedLayerId !== null && nextActiveLayerId !== lockedLayerId;
}

const resolveLayerInsertIndex = (
  layers: Layer[],
  activeLayerId: string | null,
  placement: 'above-active' | 'top'
) => {
  if (placement === 'top') {
    return layers.length;
  }

  if (!activeLayerId) {
    return layers.length;
  }

  const activeIndex = layers.findIndex((layer) => layer.id === activeLayerId);
  if (activeIndex === -1) {
    return layers.length;
  }

  return activeIndex + 1;
};

// Initial state
const initialState = {
  width: 4000,
  height: 3000,
  dpi: 72,
  backgroundFillColor: '#ffffff',
  metadata: { documentKind: 'canvas' } as DocumentMetadata,
  pendingHistoryLayerAdds: [] as string[],
  filePath: null as string | null,
  fileFormat: null as FileFormat | null,
  isDirty: false,
  layers: [] as Layer[],
  activeLayerId: null as string | null,
  selectedLayerIds: [] as string[],
  layerSelectionAnchorId: null as string | null,
  layerSwitchLockedLayerId: null as string | null,
};

export const useDocumentStore = create<DocumentState>()(
  immer((set, get) => ({
    ...initialState,

    initDocument: (config) => {
      guardCanvasMutation('init-document');
      resetCanvasDirtyTiles();
      bumpDocumentSessionEpoch();
      set((state) => {
        state.width = config.width;
        state.height = config.height;
        state.dpi = config.dpi;
        state.filePath = null;
        state.fileFormat = null;
        state.isDirty = false;
        state.metadata = {
          documentKind: config.metadata?.documentKind ?? 'canvas',
          sourceIccHex: config.metadata?.sourceIccHex,
        };

        state.pendingHistoryLayerAdds = [];
        state.layerSwitchLockedLayerId = null;

        const preset = config.background?.preset ?? 'white';
        if (preset === 'transparent') {
          const layer: Layer = {
            id: generateLayerId(),
            name: 'Layer 1',
            type: 'raster',
            visible: true,
            locked: false,
            opacity: 100,
            blendMode: 'normal',
            isBackground: false,
          };
          state.backgroundFillColor = '#ffffff';
          state.layers = [layer];
          state.activeLayerId = layer.id;
          state.selectedLayerIds = [layer.id];
          state.layerSelectionAnchorId = layer.id;
          return;
        }

        const fillColor = config.background?.fillColor ?? '#ffffff';
        state.backgroundFillColor = fillColor;

        const bgLayer: Layer = {
          id: generateLayerId(),
          name: 'Background',
          type: 'raster',
          visible: true,
          locked: false,
          opacity: 100,
          blendMode: 'normal',
          isBackground: true,
        };

        state.layers = [bgLayer];
        state.activeLayerId = bgLayer.id;
        state.selectedLayerIds = [bgLayer.id];
        state.layerSelectionAnchorId = bgLayer.id;
      });
    },

    reset: () => {
      guardCanvasMutation('reset-document');
      resetCanvasDirtyTiles();
      bumpDocumentSessionEpoch();
      set(initialState);
    },

    resizeCanvas: async (options) => {
      guardCanvasMutation('resize-canvas');
      const owner = surfaceActions.get();
      return !!owner && (await owner.resize(options)) !== false;
    },

    setDocumentKind: (documentKind) =>
      set((state) => {
        state.metadata.documentKind = documentKind;
      }),
    addLayer: (config) => {
      guardCanvasMutation('add-layer');
      set((state) => {
        const newLayer: Layer = {
          id: generateLayerId(),
          name: config.name,
          type: config.type,
          visible: true,
          locked: false,
          opacity: 100,
          blendMode: 'normal',
        };

        const insertIndex = resolveLayerInsertIndex(
          state.layers,
          state.activeLayerId,
          config.placement ?? 'above-active'
        );
        state.layers.splice(insertIndex, 0, newLayer);
        if (!state.layerSwitchLockedLayerId) {
          selectSingleLayer(state, newLayer.id);
        }
        state.pendingHistoryLayerAdds.push(newLayer.id);
        state.isDirty = true;
      });
    },

    removeLayer: (id) => {
      guardCanvasMutation('remove-layer');
      set((state) => {
        const index = state.layers.findIndex((l) => l.id === id);
        if (index === -1 || state.layerSwitchLockedLayerId === id) return;

        state.layers.splice(index, 1);

        // Update active layer if needed
        if (state.activeLayerId === id) {
          if (state.layers.length > 0) {
            // Select the layer above, or the last layer
            const newIndex = Math.min(index, state.layers.length - 1);
            state.activeLayerId = state.layers[newIndex]?.id ?? null;
          } else {
            state.activeLayerId = null;
          }
        }

        const nextSelected = state.selectedLayerIds.filter((layerId) =>
          state.layers.some((layer) => layer.id === layerId)
        );

        if (state.activeLayerId) {
          if (nextSelected.length === 0 || !nextSelected.includes(state.activeLayerId)) {
            state.selectedLayerIds = [state.activeLayerId];
          } else {
            state.selectedLayerIds = nextSelected;
          }
          if (
            !state.layerSelectionAnchorId ||
            !state.selectedLayerIds.includes(state.layerSelectionAnchorId)
          ) {
            state.layerSelectionAnchorId = state.activeLayerId;
          }
        } else {
          state.selectedLayerIds = [];
          state.layerSelectionAnchorId = null;
        }

        state.isDirty = true;
      });
    },

    duplicateLayer: (id) => {
      guardCanvasMutation('duplicate-layer');
      let newLayerId: string | null = null;
      set((state) => {
        const original = state.layers.find((layer) => layer.id === id);
        if (!original) return;

        newLayerId = generateLayerId();
        const duplicated: Layer = {
          ...original,
          id: newLayerId,
          name: `${original.name} copy`,
          isBackground: false, // Duplicated layer is never a background layer
          thumbnail: original.thumbnail,
        };

        const insertIndex = resolveLayerInsertIndex(
          state.layers,
          state.activeLayerId,
          'above-active'
        );
        state.layers.splice(insertIndex, 0, duplicated);
        if (!state.layerSwitchLockedLayerId) {
          selectSingleLayer(state, newLayerId);
        }
        state.pendingHistoryLayerAdds.push(newLayerId);
        state.isDirty = true;
      });
      return newLayerId;
    },

    setActiveLayer: (id) => {
      guardCanvasMutation('active-layer-changed');
      set((state) => {
        const exists = state.layers.some((layer) => layer.id === id);
        if (!exists || isLayerSwitchLocked(state.layerSwitchLockedLayerId, id)) return;
        selectSingleLayer(state, id);
      });
    },

    setLayerSelection: (ids, activeId, anchorId) => {
      guardCanvasMutation('layer-selection-changed');
      set((state) => {
        const existingIds = Array.from(
          new Set(ids.filter((id) => state.layers.some((layer) => layer.id === id)))
        );

        const lockedLayerId = state.layerSwitchLockedLayerId;
        if (lockedLayerId) {
          const lockedLayerExists = state.layers.some((layer) => layer.id === lockedLayerId);
          if (!lockedLayerExists) {
            state.layerSwitchLockedLayerId = null;
          } else if (existingIds.length !== 1 || existingIds[0] !== lockedLayerId) {
            return;
          }
        }

        if (existingIds.length === 0) {
          const fallbackActive =
            (activeId && state.layers.some((layer) => layer.id === activeId) && activeId) ||
            state.activeLayerId;
          state.selectedLayerIds = [];
          state.activeLayerId = fallbackActive ?? null;
          state.layerSelectionAnchorId =
            (anchorId && state.layers.some((layer) => layer.id === anchorId) && anchorId) ||
            fallbackActive ||
            null;
          return;
        }

        const resolvedActive =
          (activeId && existingIds.includes(activeId) && activeId) ||
          state.activeLayerId ||
          existingIds[existingIds.length - 1]!;
        const safeActive = existingIds.includes(resolvedActive)
          ? resolvedActive
          : existingIds[existingIds.length - 1]!;
        const safeAnchor =
          (anchorId && existingIds.includes(anchorId) && anchorId) ||
          (state.layerSelectionAnchorId &&
            existingIds.includes(state.layerSelectionAnchorId) &&
            state.layerSelectionAnchorId) ||
          safeActive;

        state.selectedLayerIds = existingIds;
        state.activeLayerId = safeActive;
        state.layerSelectionAnchorId = safeAnchor;
      });
    },

    clearLayerSelection: () => {
      guardCanvasMutation('layer-selection-cleared');
      set((state) => {
        if (state.layerSwitchLockedLayerId) return;
        state.selectedLayerIds = [];
        state.layerSelectionAnchorId = null;
      });
    },

    setLayerSwitchLockedLayerId: (id) => {
      guardCanvasMutation('layer-switch-lock-changed');
      set((state) => {
        if (id === null) {
          state.layerSwitchLockedLayerId = null;
          return;
        }
        const exists = state.layers.some((layer) => layer.id === id);
        if (!exists) return;
        state.layerSwitchLockedLayerId = id;
        selectSingleLayer(state, id);
      });
    },

    toggleLayerVisibility: (id) => {
      guardCanvasMutation('layer-visibility-changed');
      set((state) => {
        const layer = state.layers.find((l) => l.id === id);
        if (layer) {
          layer.visible = !layer.visible;
          state.isDirty = true;
        }
      });
    },

    toggleLayerLock: (id) => {
      guardCanvasMutation('layer-lock-changed');
      set((state) => {
        const layer = state.layers.find((l) => l.id === id);
        if (layer) {
          layer.locked = !layer.locked;
          state.isDirty = true;
        }
      });
    },

    setLayerOpacity: (id, opacity) => {
      guardCanvasMutation('layer-opacity-changed');
      set((state) => {
        const layer = state.layers.find((l) => l.id === id);
        if (layer) {
          layer.opacity = Math.max(0, Math.min(100, opacity));
          state.isDirty = true;
        }
      });
    },

    setLayerBlendMode: (id, blendMode) => {
      guardCanvasMutation('layer-blend-mode-changed');
      set((state) => {
        const layer = state.layers.find((l) => l.id === id);
        if (layer) {
          layer.blendMode = blendMode;
          state.isDirty = true;
        }
      });
    },

    renameLayer: (id, name) => {
      guardCanvasMutation('layer-renamed');
      set((state) => {
        const layer = state.layers.find((l) => l.id === id);
        if (layer) {
          layer.name = name;
          state.isDirty = true;
        }
      });
    },

    updateLayerThumbnail: (id, thumbnail) =>
      set((state) => {
        const layer = state.layers.find((l) => l.id === id);
        if (layer) {
          layer.thumbnail = thumbnail;
        }
      }),

    moveLayer: (id, toIndex) => {
      guardCanvasMutation('move-layer');
      set((state) => {
        const fromIndex = state.layers.findIndex((l) => l.id === id);
        if (fromIndex === -1 || fromIndex === toIndex) return;

        const [layer] = state.layers.splice(fromIndex, 1);
        if (layer) {
          state.layers.splice(toIndex, 0, layer);
          state.isDirty = true;
        }
      });
    },

    moveLayers: (ids, toIndex) => {
      guardCanvasMutation('move-layers');
      set((state) => {
        const uniqueIds = Array.from(
          new Set(ids.filter((id) => state.layers.some((layer) => layer.id === id)))
        );
        if (uniqueIds.length === 0) return;

        const movingIndexList = uniqueIds
          .map((id) => state.layers.findIndex((layer) => layer.id === id))
          .filter((index) => index >= 0)
          .sort((a, b) => a - b);
        if (movingIndexList.length === 0) return;

        const firstIndex = movingIndexList[0]!;
        const lastIndex = movingIndexList[movingIndexList.length - 1]!;
        const clampedOriginalIndex = Math.max(0, Math.min(toIndex, state.layers.length));
        if (clampedOriginalIndex >= firstIndex && clampedOriginalIndex <= lastIndex + 1) return;

        const movingIdSet = new Set(movingIndexList.map((index) => state.layers[index]!.id));
        const movingLayers = state.layers.filter((layer) => movingIdSet.has(layer.id));
        const remainingLayers = state.layers.filter((layer) => !movingIdSet.has(layer.id));

        const removedBeforeTarget = movingIndexList.filter(
          (index) => index < clampedOriginalIndex
        ).length;
        const insertIndex = Math.max(
          0,
          Math.min(clampedOriginalIndex - removedBeforeTarget, remainingLayers.length)
        );

        remainingLayers.splice(insertIndex, 0, ...movingLayers);
        state.layers = remainingLayers;
        state.isDirty = true;
      });
    },

    // File management actions
    setFilePath: (path, format) => {
      const current = get();
      if (current.filePath !== path || current.fileFormat !== format) {
        clearDesktopWorkspaceBaselineFingerprints();
      }
      set((state) => {
        state.filePath = path;
        state.fileFormat = format;
        if (path) {
          state.isDirty = false;
        }
      });
    },

    setDirty: (dirty) => {
      if (!dirty) {
        resetCanvasDirtyTiles();
      }
      set((state) => {
        state.isDirty = dirty;
      });
    },

    markDirty: () => {
      guardCanvasMutation('mark-dirty');
      set((state) => {
        state.isDirty = true;
      });
    },

    consumePendingHistoryLayerAdd: (id) => {
      const idx = get().pendingHistoryLayerAdds.indexOf(id);
      if (idx === -1) return false;
      set((state) => {
        state.pendingHistoryLayerAdds.splice(idx, 1);
      });
      return true;
    },
  }))
);
