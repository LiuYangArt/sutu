import { create } from 'zustand';

interface SelectionMovePreviewState {
  sessionId: string | null;
  offsetX: number;
  offsetY: number;
  beginPreview: (sessionId: string, baseOffsetX?: number, baseOffsetY?: number) => void;
  updatePreview: (sessionId: string, offsetX: number, offsetY: number) => void;
  clearPreview: (sessionId?: string) => void;
}

export const useSelectionMovePreviewStore = create<SelectionMovePreviewState>((set, get) => ({
  sessionId: null,
  offsetX: 0,
  offsetY: 0,

  beginPreview: (sessionId) => {
    const currentSessionId = get().sessionId;
    if (currentSessionId && currentSessionId !== sessionId) {
      throw new Error(
        `Selection move preview already has active session ${currentSessionId}; cannot begin ${sessionId}`
      );
    }
    set({ sessionId, offsetX: 0, offsetY: 0 });
  },

  updatePreview: (sessionId, offsetX, offsetY) => {
    if (get().sessionId !== sessionId) return;
    set({ offsetX, offsetY });
  },

  clearPreview: (sessionId) => {
    if (sessionId !== undefined && get().sessionId !== sessionId) return;
    set({ sessionId: null, offsetX: 0, offsetY: 0 });
  },
}));
