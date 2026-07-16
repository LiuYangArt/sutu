import type { TransformBounds } from '@/types/transform';
import type {
  CanonicalFloatingSnapshot,
  FloatingEditHistoryAdapter,
  FloatingEditRenderAdapter,
} from './adapters';
import { FloatingEditFrameScheduler } from './frameScheduler';
import type {
  FloatingEdit,
  FloatingEditCloseOutcome,
  FloatingEditCloseResult,
  FloatingEditSessionHandle,
  FloatingEditSessionView,
} from './types';
import type { FloatingEditTraceEventName, FloatingEditTraceSink } from './trace';

interface ActiveSession {
  readonly snapshot: CanonicalFloatingSnapshot;
  mode: 'move' | 'transform';
  bounds: TransformBounds;
  generation: number;
  transformCheckpoint: TransformBounds | null;
  closing: Promise<FloatingEditCloseResult> | null;
  latestEdit: FloatingEdit;
}

export interface FloatingEditSessionDependencies {
  readonly render: FloatingEditRenderAdapter;
  readonly history: FloatingEditHistoryAdapter;
  readonly scheduler?: FloatingEditFrameScheduler;
  readonly trace?: FloatingEditTraceSink;
}

export class FloatingEditSession {
  private readonly scheduler: FloatingEditFrameScheduler;
  private active: ActiveSession | null = null;

  constructor(private readonly dependencies: FloatingEditSessionDependencies) {
    this.scheduler = dependencies.scheduler ?? new FloatingEditFrameScheduler();
  }

  open(snapshot: CanonicalFloatingSnapshot, mode: 'move' | 'transform'): FloatingEditSessionView {
    if (!this.active) {
      this.dependencies.render.prepare(snapshot);
      this.dependencies.history.begin(snapshot.sessionId);
      this.active = {
        snapshot,
        mode,
        bounds: snapshot.currentBounds,
        generation: this.scheduler.currentGeneration(),
        transformCheckpoint: mode === 'transform' ? snapshot.currentBounds : null,
        closing: null,
        latestEdit: { kind: 'translate', dx: 0, dy: 0 },
      };
      this.trace('open', this.active, 'active', 'active', mode);
      return this.view(this.active);
    }
    if (
      this.active.snapshot.sessionId !== snapshot.sessionId ||
      this.active.snapshot.layerId !== snapshot.layerId
    ) {
      throw new Error('A different floating edit session is already active');
    }
    if (this.active.closing) throw new Error('Cannot change mode while floating edit is closing');
    if (mode === 'transform' && this.active.mode !== 'transform') {
      this.active.transformCheckpoint = this.active.bounds;
    }
    this.active.mode = mode;
    this.active.generation = this.scheduler.invalidate();
    this.trace('mode-transition', this.active, 'active', 'active', mode);
    return this.view(this.active);
  }

  preview(handle: FloatingEditSessionHandle, edit: FloatingEdit): FloatingEditSessionView {
    const active = this.requireActive(handle.sessionId);
    if (handle.generation !== active.generation) {
      throw new Error(`Floating edit handle ${handle.sessionId} is stale`);
    }
    if (active.closing) throw new Error('Cannot preview a closing floating edit');
    const frame = this.scheduler.request(active.snapshot.sessionId, active.mode, (current) => {
      this.dependencies.render.present({ ...current, edit });
      this.trace('preview-presented', active, 'active', 'active', current.mode);
    });
    active.generation = frame.generation;
    active.latestEdit = edit;
    this.trace('preview-scheduled', active, 'active', 'active', active.mode);
    if (edit.kind === 'translate') {
      active.bounds = {
        ...active.snapshot.sourceBounds,
        x: active.snapshot.sourceBounds.x + edit.dx,
        y: active.snapshot.sourceBounds.y + edit.dy,
      };
    }
    return this.view(active);
  }

  close(
    handle: FloatingEditSessionHandle,
    outcome: FloatingEditCloseOutcome
  ): Promise<FloatingEditCloseResult> {
    const active = this.active;
    if (!active || active.snapshot.sessionId !== handle.sessionId) {
      return Promise.resolve({ status: 'stale', sessionId: handle.sessionId });
    }
    if (handle.generation !== active.generation) {
      return Promise.resolve({ status: 'stale', sessionId: handle.sessionId });
    }
    if (active.closing) return active.closing;
    active.closing = this.closeActive(active, outcome);
    return active.closing;
  }

  current(): FloatingEditSessionView | null {
    return this.active ? this.view(this.active) : null;
  }

  private async closeActive(
    active: ActiveSession,
    outcome: FloatingEditCloseOutcome
  ): Promise<FloatingEditCloseResult> {
    this.scheduler.invalidate();
    this.trace('close-started', active, 'active', 'active', active.mode);
    if (outcome === 'cancel' && active.mode === 'transform' && active.transformCheckpoint) {
      active.bounds = active.transformCheckpoint;
      active.mode = 'move';
      active.transformCheckpoint = null;
      active.closing = null;
      this.trace('close-finished', active, 'active', 'active', 'move');
      return { status: 'restored', sessionId: active.snapshot.sessionId };
    }
    const identity = {
      sessionId: active.snapshot.sessionId,
      generation: active.generation,
      mode: active.mode,
      edit: active.latestEdit,
    };
    if (outcome !== 'cancel') {
      const committed = await this.dependencies.render.commit(identity);
      if (!committed) {
        this.dependencies.history.rollback(active.snapshot.sessionId);
        active.closing = null;
        this.trace('close-failed', active, 'rolled-back', 'active', active.mode);
        throw new Error(`Failed to commit floating edit ${active.snapshot.sessionId}`);
      }
      this.dependencies.history.finalize(active.snapshot.sessionId);
    } else {
      this.dependencies.history.rollback(active.snapshot.sessionId);
    }
    this.dependencies.render.release(active.snapshot.sessionId);
    this.trace(
      'close-finished',
      active,
      outcome === 'cancel' ? 'rolled-back' : 'finalized',
      'released',
      null
    );
    this.active = null;
    return { status: 'closed', sessionId: active.snapshot.sessionId };
  }

  private requireActive(sessionId: string): ActiveSession {
    if (!this.active || this.active.snapshot.sessionId !== sessionId) {
      throw new Error(`Floating edit session ${sessionId} is not active`);
    }
    return this.active;
  }

  private view(active: ActiveSession): FloatingEditSessionView {
    return {
      handle: { sessionId: active.snapshot.sessionId, generation: active.generation },
      phase: active.closing ? 'closing' : 'active',
      mode: active.mode,
      layerId: active.snapshot.layerId,
      bounds: active.bounds,
    };
  }

  private trace(
    event: FloatingEditTraceEventName,
    active: ActiveSession,
    historyTransaction: 'active' | 'finalized' | 'rolled-back',
    resourceLease: 'active' | 'released',
    presentationOwner: 'move' | 'transform' | null
  ): void {
    this.dependencies.trace?.record({
      event,
      sessionId: active.snapshot.sessionId,
      generation: active.generation,
      mode: active.mode,
      phase: active.closing ? 'closing' : 'active',
      presentationOwner,
      historyTransaction,
      resourceLease,
    });
  }
}
