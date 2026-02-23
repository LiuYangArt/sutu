import { create } from 'zustand';
import type { TransformBounds, TransformMode } from '@/types/transform';

interface TransformToolbarHandlers {
  onUndoLocal: () => void;
  onRedoLocal: () => void;
  onSetModeLock: (mode: TransformMode) => void;
  onSetLinkEnabled: (enabled: boolean) => void;
  onUpdateProperties: (next: {
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    angleDeg?: number;
  }) => void;
  onCommit: () => void;
  onCancel: () => void;
}

interface TransformToolbarSnapshot {
  isActive: boolean;
  modeLock: TransformMode;
  linkEnabled: boolean;
  displayBounds: TransformBounds | null;
  displayAngleDeg: number;
  canLocalUndo: boolean;
  canLocalRedo: boolean;
}

interface TransformToolbarState extends TransformToolbarSnapshot, TransformToolbarHandlers {
  setSnapshot: (snapshot: TransformToolbarSnapshot) => void;
  setHandlers: (handlers: TransformToolbarHandlers) => void;
  reset: () => void;
}

function noop(): void {}
function noopMode(_mode: TransformMode): void {}
function noopBool(_enabled: boolean): void {}
function noopUpdateProperties(_next: {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  angleDeg?: number;
}): void {}

const defaultSnapshot: TransformToolbarSnapshot = {
  isActive: false,
  modeLock: 'auto',
  linkEnabled: true,
  displayBounds: null,
  displayAngleDeg: 0,
  canLocalUndo: false,
  canLocalRedo: false,
};

const defaultHandlers: TransformToolbarHandlers = {
  onUndoLocal: noop,
  onRedoLocal: noop,
  onSetModeLock: noopMode,
  onSetLinkEnabled: noopBool,
  onUpdateProperties: noopUpdateProperties,
  onCommit: noop,
  onCancel: noop,
};

export const useTransformToolbarStore = create<TransformToolbarState>((set) => ({
  ...defaultSnapshot,
  ...defaultHandlers,
  setSnapshot: (snapshot) => set(snapshot),
  setHandlers: (handlers) => set(handlers),
  reset: () =>
    set({
      ...defaultSnapshot,
      ...defaultHandlers,
    }),
}));
