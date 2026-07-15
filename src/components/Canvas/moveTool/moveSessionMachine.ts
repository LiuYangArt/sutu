import type { SelectionSnapshot } from '@/stores/selection';
import type { TransformBounds } from '@/types/transform';

export type MoveSessionPhase =
  | 'idle'
  | 'preparing'
  | 'floating'
  | 'dragging'
  | 'transferred'
  | 'anchoring';
export type MoveSessionHistorySnapshotMode = 'gpu' | 'cpu';
export type MoveSessionProjectionStatus = 'active' | 'finalizing' | 'closed';

export interface MoveSessionOffset {
  dx: number;
  dy: number;
}

export interface MoveSessionResources {
  sessionId: string;
  layerId: string;
  sourceBounds: TransformBounds;
  localMask: ImageData;
  floatingCanvas: HTMLCanvasElement;
  baseCanvas: HTMLCanvasElement;
  gpuSourceId: string | null;
  historyEntryId: string | null;
  historySnapshotMode: MoveSessionHistorySnapshotMode;
  cpuBeforeImage: ImageData | null;
  selectionBefore?: SelectionSnapshot;
  accumulatedOffset: MoveSessionOffset;
  canvasWidth: number;
  canvasHeight: number;
  revision: number;
}

export interface MoveSessionProjection extends MoveSessionResources {
  readonly ownerTool: 'move';
  readonly sourceId: string | null;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly status: MoveSessionProjectionStatus;
}

export interface BeginMoveSessionPrepareArgs {
  sessionId: string;
  layerId: string;
}

export interface MoveSessionReleaseHooks {
  discardHistoryEntry?: (entryId: string) => void;
  releaseGpuSource?: (sourceId: string) => void;
}

type MoveSessionState =
  | { phase: 'idle' }
  | { phase: 'preparing'; token: symbol; sessionId: string; layerId: string }
  | { phase: 'floating'; resources: MoveSessionResources }
  | { phase: 'dragging'; resources: MoveSessionResources }
  | { phase: 'transferred'; resources: MoveSessionResources; token: string }
  | { phase: 'anchoring'; resources: MoveSessionResources; reason: string };

function cloneOffset(offset: MoveSessionOffset): MoveSessionOffset {
  return { dx: offset.dx, dy: offset.dy };
}

function toProjection(
  resources: MoveSessionResources,
  status: MoveSessionProjectionStatus
): MoveSessionProjection {
  const offset = cloneOffset(resources.accumulatedOffset);
  return {
    ...resources,
    accumulatedOffset: offset,
    ownerTool: 'move',
    sourceId: resources.gpuSourceId,
    offsetX: offset.dx,
    offsetY: offset.dy,
    status,
  };
}

function assertFiniteOffset(offset: MoveSessionOffset): void {
  if (!Number.isFinite(offset.dx) || !Number.isFinite(offset.dy)) {
    throw new Error(`Move session offset must be finite; got ${offset.dx}, ${offset.dy}`);
  }
}

function validateResources(resources: MoveSessionResources): void {
  const width = Math.ceil(resources.sourceBounds.width);
  const height = Math.ceil(resources.sourceBounds.height);
  if (width <= 0 || height <= 0) {
    throw new Error('Move session source bounds must be non-empty');
  }
  if (resources.localMask.width !== width || resources.localMask.height !== height) {
    throw new Error('Move session local mask must match source bounds');
  }
  if (resources.floatingCanvas.width !== width || resources.floatingCanvas.height !== height) {
    throw new Error('Move session floating canvas must match source bounds');
  }
  assertFiniteOffset(resources.accumulatedOffset);
}

export class MoveSessionMachine {
  private state: MoveSessionState = { phase: 'idle' };

  getPhase(): MoveSessionPhase {
    return this.state.phase;
  }

  beginPreparing(args: BeginMoveSessionPrepareArgs): symbol {
    if (this.state.phase !== 'idle') {
      throw new Error(
        `Cannot begin move session ${args.sessionId} while machine is ${this.state.phase}`
      );
    }
    const token = Symbol(args.sessionId);
    this.state = { phase: 'preparing', token, sessionId: args.sessionId, layerId: args.layerId };
    return token;
  }

  completePreparing(token: symbol, resources: MoveSessionResources): MoveSessionProjection {
    if (this.state.phase !== 'preparing' || this.state.token !== token) {
      throw new Error('Cannot complete stale move session prepare token');
    }
    if (this.state.sessionId !== resources.sessionId || this.state.layerId !== resources.layerId) {
      throw new Error('Move session prepare token does not match completed resources');
    }
    return this.upsertFloating(resources);
  }

  upsertFloating(resources: MoveSessionResources): MoveSessionProjection {
    validateResources(resources);
    if (this.state.phase === 'anchoring') {
      throw new Error(`Cannot upsert move session ${resources.sessionId} while anchoring`);
    }

    const phase: MoveSessionPhase = this.state.phase === 'dragging' ? 'dragging' : 'floating';
    this.state = {
      phase,
      resources: { ...resources, accumulatedOffset: cloneOffset(resources.accumulatedOffset) },
    } as
      | { phase: 'floating'; resources: MoveSessionResources }
      | { phase: 'dragging'; resources: MoveSessionResources };
    return this.getProjectionOrThrow();
  }

  beginGesture(sessionId: string): void {
    const resources = this.getMutableActiveResources(sessionId);
    if (this.state.phase !== 'floating') {
      throw new Error(`Cannot begin move gesture while machine is ${this.state.phase}`);
    }
    this.state = { phase: 'dragging', resources };
  }

  updateOffset(sessionId: string, offset: MoveSessionOffset): MoveSessionProjection | null {
    const resources = this.getMutableActiveResources(sessionId, true);
    if (!resources) return null;
    assertFiniteOffset(offset);
    resources.accumulatedOffset = cloneOffset(offset);
    return this.getProjection();
  }

  endGesture(sessionId: string, offset: MoveSessionOffset): MoveSessionProjection | null {
    const resources = this.getMutableActiveResources(sessionId, true);
    if (!resources) return null;
    if (this.state.phase !== 'dragging') {
      throw new Error(`Cannot end move gesture while machine is ${this.state.phase}`);
    }
    assertFiniteOffset(offset);
    resources.accumulatedOffset = cloneOffset(offset);
    this.state = { phase: 'floating', resources };
    return this.getProjection();
  }

  anchorIfActive(reason: string): MoveSessionProjection | null {
    return this.beginAnchoring(reason);
  }

  beginAnchoring(reason: string): MoveSessionProjection | null {
    if (this.state.phase === 'idle') return null;
    if (this.state.phase === 'preparing') {
      throw new Error(`Cannot anchor move session while preparing (${reason})`);
    }
    if (this.state.phase === 'transferred') return null;
    if (this.state.phase === 'anchoring') {
      return toProjection(this.state.resources, 'finalizing');
    }
    this.state = { phase: 'anchoring', resources: this.state.resources, reason };
    return toProjection(this.state.resources, 'finalizing');
  }

  closeAnchored(sessionId: string): boolean {
    if (this.state.phase !== 'anchoring' || this.state.resources.sessionId !== sessionId) {
      return false;
    }
    this.state = { phase: 'idle' };
    return true;
  }

  closeFloating(sessionId: string): boolean {
    const resources = this.getResources();
    if (!resources || !this.hasActiveFloating() || resources.sessionId !== sessionId) {
      return false;
    }
    this.state = { phase: 'idle' };
    return true;
  }

  transferToTransform(sessionId: string, token: string): MoveSessionProjection | null {
    if (this.state.phase !== 'floating' && this.state.phase !== 'dragging') return null;
    if (this.state.resources.sessionId !== sessionId) return null;
    this.state = { phase: 'transferred', resources: this.state.resources, token };
    return toProjection(this.state.resources, 'active');
  }

  restoreTransferred(sessionId: string, token: string): boolean {
    if (
      this.state.phase !== 'transferred' ||
      this.state.resources.sessionId !== sessionId ||
      this.state.token !== token
    ) {
      return false;
    }
    this.state = { phase: 'floating', resources: this.state.resources };
    return true;
  }

  closeTransferred(sessionId: string, token: string): boolean {
    if (
      this.state.phase !== 'transferred' ||
      this.state.resources.sessionId !== sessionId ||
      this.state.token !== token
    ) {
      return false;
    }
    this.state = { phase: 'idle' };
    return true;
  }

  invalidate(reason: string): MoveSessionProjection | null {
    if (this.state.phase === 'idle') return null;
    if (this.state.phase === 'preparing') {
      this.state = { phase: 'idle' };
      return null;
    }
    const closed = toProjection(this.state.resources, 'closed');
    void reason;
    this.state = { phase: 'idle' };
    return closed;
  }

  clear(_reason: string, hooks: MoveSessionReleaseHooks = {}): void {
    const resources = this.getResources();
    this.state = { phase: 'idle' };
    if (!resources) return;
    if (resources.historyEntryId) {
      hooks.discardHistoryEntry?.(resources.historyEntryId);
      resources.historyEntryId = null;
    }
    if (resources.gpuSourceId) {
      hooks.releaseGpuSource?.(resources.gpuSourceId);
      resources.gpuSourceId = null;
    }
  }

  getProjection(): MoveSessionProjection | null {
    if (this.state.phase === 'floating' || this.state.phase === 'dragging') {
      return toProjection(this.state.resources, 'active');
    }
    if (this.state.phase === 'anchoring') {
      return toProjection(this.state.resources, 'finalizing');
    }
    if (this.state.phase === 'transferred') {
      return toProjection(this.state.resources, 'active');
    }
    return null;
  }

  hasActiveFloating(): boolean {
    return this.state.phase === 'floating' || this.state.phase === 'dragging';
  }

  isTransferred(sessionId?: string): boolean {
    return (
      this.state.phase === 'transferred' &&
      (sessionId === undefined || this.state.resources.sessionId === sessionId)
    );
  }

  resetForTests(): void {
    this.state = { phase: 'idle' };
  }

  private getProjectionOrThrow(): MoveSessionProjection {
    const projection = this.getProjection();
    if (!projection) throw new Error('Move session projection unavailable');
    return projection;
  }

  private getResources(): MoveSessionResources | null {
    if (
      this.state.phase === 'floating' ||
      this.state.phase === 'dragging' ||
      this.state.phase === 'anchoring' ||
      this.state.phase === 'transferred'
    ) {
      return this.state.resources;
    }
    return null;
  }

  private getMutableActiveResources(
    sessionId: string,
    allowFloating: true
  ): MoveSessionResources | null;
  private getMutableActiveResources(sessionId: string, allowFloating?: false): MoveSessionResources;
  private getMutableActiveResources(
    sessionId: string,
    allowMissing = false
  ): MoveSessionResources | null {
    if (this.state.phase !== 'floating' && this.state.phase !== 'dragging') {
      if (allowMissing) return null;
      throw new Error(`Move session ${sessionId} is not active; phase=${this.state.phase}`);
    }
    if (this.state.resources.sessionId !== sessionId) {
      throw new Error(`Move session ${this.state.resources.sessionId} is active; got ${sessionId}`);
    }
    return this.state.resources;
  }
}

export const moveSessionMachine = new MoveSessionMachine();
