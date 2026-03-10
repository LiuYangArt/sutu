import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { immer } from 'zustand/middleware/immer';
import { appHyphenStorageKey } from '@/constants/appMeta';

// Restore PanelGeometry definition
export interface PanelGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PanelAlignment {
  horizontal: 'left' | 'right';
  vertical: 'top' | 'bottom';
  offsetX: number; // Distance from horizontal edge
  offsetY: number; // Distance from vertical edge
}

export interface PanelState extends PanelGeometry {
  id: string;
  isOpen: boolean;
  isCollapsed: boolean;
  zIndex: number;
  alignment?: PanelAlignment;
  // Dynamic overrides or copies from config
  minWidth?: number;
  minHeight?: number;
  resizable?: boolean;
  autoHeight?: boolean;
  closable?: boolean;
  minimizable?: boolean;
  maxWidth?: number;
  maxHeight?: number;
}

export interface PanelConfig {
  id: string;
  title: string;
  defaultGeometry: PanelGeometry;
  defaultAlignment?: PanelAlignment;
  minWidth?: number;
  minHeight?: number;
  maxWidth?: number;
  maxHeight?: number;
  resizable?: boolean;
  autoHeight?: boolean;
  closable?: boolean;
  minimizable?: boolean;
}

const MIN_VISIBLE_TITLEBAR_WIDTH = 160;
const MIN_VISIBLE_TITLEBAR_HEIGHT = 48;

interface PanelStoreState {
  // Configs are static registry
  configs: Record<string, PanelConfig>;
  // States are dynamic and persisted
  panels: Record<string, PanelState>;
  activeId: string | null;
  maxZIndex: number;

  registerPanel: (config: PanelConfig) => void;
  openPanel: (id: string) => void;
  closePanel: (id: string) => void;
  togglePanel: (id: string) => void;
  minimizePanel: (id: string, isCollapsed?: boolean) => void;
  updateGeometry: (id: string, geometry: Partial<PanelGeometry>) => void;
  updateAlignment: (id: string, alignment: PanelAlignment | undefined) => void;
  bringToFront: (id: string) => void;
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

function getFiniteNumber(value: number, fallback: number): number {
  return Number.isFinite(value) ? Math.round(value) : fallback;
}

function getViewportSize(): { width: number; height: number } | null {
  if (typeof window === 'undefined') return null;
  const width = Number.isFinite(window.innerWidth) ? window.innerWidth : 0;
  const height = Number.isFinite(window.innerHeight) ? window.innerHeight : 0;
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

function sanitizePanelGeometry(geometry: PanelGeometry): PanelGeometry {
  const width = Math.max(1, getFiniteNumber(geometry.width, 320));
  const height = Math.max(1, getFiniteNumber(geometry.height, 240));
  const x = getFiniteNumber(geometry.x, 0);
  const y = getFiniteNumber(geometry.y, 0);
  const viewport = getViewportSize();

  if (!viewport) {
    return { x, y, width, height };
  }

  const visibleWidth = Math.min(MIN_VISIBLE_TITLEBAR_WIDTH, viewport.width);
  const visibleHeight = Math.min(MIN_VISIBLE_TITLEBAR_HEIGHT, viewport.height);

  return {
    width,
    height,
    x: clamp(x, visibleWidth - width, viewport.width - visibleWidth),
    y: clamp(y, 0, Math.max(0, viewport.height - visibleHeight)),
  };
}

function sanitizePanelStateGeometry(panel: PanelState): void {
  Object.assign(panel, sanitizePanelGeometry(panel));
}

// Helper to extract code-driven capabilities from config
function extractCapabilities(config: PanelConfig) {
  return {
    alignment: config.defaultAlignment,
    resizable: config.resizable ?? true,
    autoHeight: config.autoHeight ?? false,
    closable: config.closable ?? true,
    minimizable: config.minimizable ?? false,
    minWidth: config.minWidth,
    minHeight: config.minHeight,
    maxWidth: config.maxWidth,
    maxHeight: config.maxHeight,
  };
}

export const usePanelStore = create<PanelStoreState>()(
  persist(
    immer((set) => ({
      configs: {},
      panels: {},
      activeId: null,
      maxZIndex: 100,

      registerPanel: (config) =>
        set((state) => {
          state.configs[config.id] = config;

          // Helper to extract capabilities
          const capabilities = extractCapabilities(config);

          // If state doesn't exist, initialize it
          if (!state.panels[config.id]) {
            const geometry = sanitizePanelGeometry(config.defaultGeometry);
            state.panels[config.id] = {
              id: config.id,
              ...geometry,
              isOpen: true,
              isCollapsed: false,
              zIndex: state.maxZIndex + 1,
              ...capabilities,
            };
            state.maxZIndex += 1;
          } else {
            // Panel exists, but we MUST update capabilities that are code-defined rules
            const existingPanel = state.panels[config.id];
            if (existingPanel) {
              Object.assign(existingPanel, capabilities);

              if (capabilities.minimizable === false) {
                existingPanel.isCollapsed = false;
              }

              // Force reset dimensions if not resizable (fix for stale persisted state)
              if (capabilities.resizable === false) {
                existingPanel.width = config.defaultGeometry.width;
                existingPanel.height = config.defaultGeometry.height;
              }

              sanitizePanelStateGeometry(existingPanel);
            }
          }
        }),

      openPanel: (id) =>
        set((state) => {
          if (state.panels[id]) {
            sanitizePanelStateGeometry(state.panels[id]);
            state.panels[id].isOpen = true;
            state.panels[id].zIndex = state.maxZIndex + 1;
            state.maxZIndex += 1;
            state.activeId = id;
          }
        }),

      closePanel: (id) =>
        set((state) => {
          if (state.panels[id]) {
            state.panels[id].isOpen = false;
          }
        }),

      togglePanel: (id) =>
        set((state) => {
          if (state.panels[id]) {
            const nextOpen = !state.panels[id].isOpen;
            state.panels[id].isOpen = nextOpen;
            if (nextOpen) {
              sanitizePanelStateGeometry(state.panels[id]);
              state.panels[id].zIndex = state.maxZIndex + 1;
              state.maxZIndex += 1;
              state.activeId = id;
            }
          }
        }),

      minimizePanel: (id, isCollapsed) =>
        set((state) => {
          if (state.panels[id]) {
            state.panels[id].isCollapsed = isCollapsed ?? !state.panels[id].isCollapsed;
          }
        }),

      updateGeometry: (id, geometry) =>
        set((state) => {
          if (state.panels[id]) {
            const currentPanel = state.panels[id];
            const nextGeometry = sanitizePanelGeometry({
              x: geometry.x ?? currentPanel.x,
              y: geometry.y ?? currentPanel.y,
              width: geometry.width ?? currentPanel.width,
              height: geometry.height ?? currentPanel.height,
            });
            Object.assign(currentPanel, nextGeometry);
          }
        }),

      updateAlignment: (id, alignment) =>
        set((state) => {
          if (state.panels[id]) {
            state.panels[id].alignment = alignment;
          }
        }),

      bringToFront: (id) =>
        set((state) => {
          if (state.panels[id]) {
            state.panels[id].zIndex = state.maxZIndex + 1;
            state.maxZIndex += 1;
            state.activeId = id;
          }
        }),
    })),
    {
      name: appHyphenStorageKey('panels'),
      // Only persist the panels state, not configs (which are code-defined)
      partialize: (state) => ({
        panels: state.panels,
        maxZIndex: state.maxZIndex,
      }),
    }
  )
);
