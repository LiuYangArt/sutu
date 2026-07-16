import type { SelectionSnapshot } from '@/stores/selection';
import type { TransformBounds } from '@/types/transform';
import type { FloatingEdit, FloatingEditMode } from './types';

export interface CanonicalFloatingSnapshot {
  readonly sessionId: string;
  readonly layerId: string;
  readonly sourceBounds: TransformBounds;
  readonly currentBounds: TransformBounds;
  readonly localMask: ImageData;
  readonly floatingCanvas: HTMLCanvasElement;
  readonly baseCanvas: HTMLCanvasElement;
  readonly sourceId: string | null;
  readonly selectionBefore?: SelectionSnapshot;
  readonly selectionAtEntry: SelectionSnapshot;
}

export interface FloatingEditPresentation {
  readonly sessionId: string;
  readonly generation: number;
  readonly mode: FloatingEditMode;
  readonly edit: FloatingEdit;
}

export interface FloatingEditRenderAdapter {
  prepare(snapshot: CanonicalFloatingSnapshot): void;
  present(command: FloatingEditPresentation): boolean;
  commit(command: FloatingEditPresentation): Promise<boolean>;
  release(sessionId: string): void;
}

export interface FloatingEditHistoryAdapter {
  begin(sessionId: string): void;
  finalize(sessionId: string): void;
  rollback(sessionId: string): void;
}

export type FloatingEditRenderBackend = 'gpu' | 'cpu';

export interface FloatingEditBackendSelection {
  readonly gpuAvailable: boolean;
  readonly gpu: FloatingEditRenderAdapter;
  readonly cpu: FloatingEditRenderAdapter;
}

export function selectFloatingEditRenderAdapter(
  selection: FloatingEditBackendSelection
): FloatingEditRenderAdapter {
  return selection.gpuAvailable ? selection.gpu : selection.cpu;
}
