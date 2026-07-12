import { create } from 'zustand';

interface SelectionMovePreviewState {
  sessionId: string | null;
  offsetX: number;
  offsetY: number;
  baseOffsetX: number;
  baseOffsetY: number;
  beginPreview: (sessionId: string, baseOffsetX?: number, baseOffsetY?: number) => void;
  updatePreview: (sessionId: string, offsetX: number, offsetY: number) => void;
  clearPreview: (sessionId?: string) => void;
}

export const useSelectionMovePreviewStore = create<SelectionMovePreviewState>((set, get) => ({
  sessionId: null,
  offsetX: 0,
  offsetY: 0,
  baseOffsetX: 0,
  baseOffsetY: 0,

  beginPreview: (sessionId, baseOffsetX = 0, baseOffsetY = 0) =>
    set({ sessionId, offsetX: baseOffsetX, offsetY: baseOffsetY, baseOffsetX, baseOffsetY }),

  updatePreview: (sessionId, offsetX, offsetY) => {
    const state = get();
    if (state.sessionId !== sessionId) return;
    set({ offsetX: state.baseOffsetX + offsetX, offsetY: state.baseOffsetY + offsetY });
  },

  clearPreview: (sessionId) => {
    if (sessionId !== undefined && get().sessionId !== sessionId) return;
    set({ sessionId: null, offsetX: 0, offsetY: 0, baseOffsetX: 0, baseOffsetY: 0 });
  },
}));
