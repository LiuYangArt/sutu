import { create } from 'zustand';

export type AppExitPhase = 'idle' | 'saving' | 'error';

interface AppExitState {
  phase: AppExitPhase;
  errorMessage: string | null;
  setSaving: () => void;
  setError: (message: string | null) => void;
  reset: () => void;
}

export const useAppExitStore = create<AppExitState>((set) => ({
  phase: 'idle',
  errorMessage: null,
  setSaving: () => set({ phase: 'saving', errorMessage: null }),
  setError: (message) => set({ phase: 'error', errorMessage: message }),
  reset: () => set({ phase: 'idle', errorMessage: null }),
}));

export function isAppExitBlockingInput(): boolean {
  return useAppExitStore.getState().phase !== 'idle';
}
