import type { SelectionSnapshot } from '@/stores/selection';
import type { TransformBounds, TransformPoint, WarpState } from '@/types/transform';

export type FloatingEditMode = 'move' | 'transform';
export type FloatingEditPhase = 'preparing' | 'active' | 'closing';

export type FloatingEditIntent =
  | { kind: 'move'; layerId: string; selection: SelectionSnapshot }
  | { kind: 'transform'; layerId: string; selection: SelectionSnapshot };

export type FloatingEdit =
  | { kind: 'translate'; dx: number; dy: number }
  | { kind: 'projective'; quad: TransformPoint[] }
  | { kind: 'warp'; warp: WarpState };

export interface FloatingEditSessionHandle {
  readonly sessionId: string;
  readonly generation: number;
}

export interface FloatingEditSessionView {
  readonly handle: FloatingEditSessionHandle;
  readonly phase: FloatingEditPhase;
  readonly mode: FloatingEditMode;
  readonly layerId: string;
  readonly bounds: TransformBounds;
}

export type FloatingEditCloseOutcome = 'apply' | 'cancel' | 'flatten';

export interface FloatingEditCloseResult {
  readonly status: 'closed' | 'restored' | 'stale' | 'noop';
  readonly sessionId: string;
}

export interface FloatingEditSessionPort {
  open(intent: FloatingEditIntent): FloatingEditSessionView;
  preview(handle: FloatingEditSessionHandle, edit: FloatingEdit): FloatingEditSessionView;
  close(
    handle: FloatingEditSessionHandle,
    outcome: FloatingEditCloseOutcome
  ): Promise<FloatingEditCloseResult>;
}
