export type PointerGestureCancelReason = 'pointercancel' | 'lostpointercapture' | 'blur' | 'reset';

/**
 * Continuous-drag capability for a command bound as Click Drag. Registered
 * per command id by the owning surface (Canvas / Artboard); when no adapter
 * is registered the command runs once at threshold crossing instead.
 *
 * The adapter keeps using the surface's own pan / orbit / brush-adjust
 * implementation — this interface only standardizes the lifecycle.
 */
export interface PointerClickDragAdapter<E = PointerEvent> {
  /**
   * Called once when the gesture first crosses the Click Drag threshold.
   * `downEvent` is the original pointerdown (drag origin), `activationEvent`
   * the move that crossed the threshold. Returning false means the surface
   * cannot take over right now: the gesture ends and must NOT fall back to a
   * Click.
   */
  begin(downEvent: E, activationEvent: E): boolean;
  move(event: E): void;
  end(event: E): void;
  cancel(reason: PointerGestureCancelReason): void;
}

/** Minimal candidate shape; the runtime resolution is structurally compatible. */
export interface PointerGestureCandidate {
  commandId: string;
}

export interface PointerGestureCandidates<C extends PointerGestureCandidate> {
  click: C | null;
  clickDrag: C | null;
}

export interface PointerShortcutGestureSessionDeps<E, C extends PointerGestureCandidate> {
  resolveAdapter(commandId: string): PointerClickDragAdapter<E> | null;
  /** Runs an already-resolved one-shot command (Click on pointerup, or a
   * Click Drag command without an adapter at threshold crossing). */
  executeCommand(candidate: C, event: E): void;
}

interface PointerEventLike {
  pointerId: number;
  clientX: number;
  clientY: number;
}

type SessionPhase<E, C extends PointerGestureCandidate> =
  | {
      phase: 'pending';
      pointerId: number;
      downClientX: number;
      downClientY: number;
      downEvent: E;
      candidates: PointerGestureCandidates<C>;
      thresholdPx: number;
    }
  | { phase: 'adapter'; pointerId: number; commandId: string; adapter: PointerClickDragAdapter<E> }
  // The sequence is still owned (Click already voided or a one-shot drag
  // already fired) but nothing further will happen until up/cancel.
  | { phase: 'dead'; pointerId: number };

function augmentAdapterError(
  error: unknown,
  commandId: string,
  phase: 'begin' | 'move' | 'end' | 'cancel' | 'activate'
): Error {
  const message = error instanceof Error ? error.message : String(error);
  const wrapped = new Error(
    `[shortcuts] Click Drag adapter failed for ${commandId} during ${phase}: ${message}`
  );
  if (error instanceof Error) {
    (wrapped as Error & { cause?: unknown }).cause = error;
  }
  return wrapped;
}

/**
 * The single Click / Click Drag disambiguation seam for pointer shortcuts.
 *
 * Contract (docs/standards/unified-shortcuts.md):
 * - one pointerdown starts one session and locks both the Click and the
 *   Click Drag candidate resolved at that pointerdown; modifier or context
 *   changes mid-sequence never re-resolve;
 * - distance is `Math.hypot` from the pointerdown point in screen CSS px;
 *   `distance <= threshold` stays a Click candidate, the first
 *   `distance > threshold` activates Click Drag once and voids the Click for
 *   good (returning inside the threshold later does not restore it);
 * - pointerup while still a Click candidate executes the Click;
 * - pointercancel / unexpected lostpointercapture / blur cancel an active
 *   adapter and never execute the Click;
 * - a second pointer never takes over an active session and pointerleave
 *   never ends one;
 * - with only a Click binding, crossing the threshold voids the gesture;
 *   with only a Click Drag binding, a pointerup inside the threshold is a
 *   no-op;
 * - the session never synthesizes or replays pointer events for the
 *   underlying tool surface.
 */
export class PointerShortcutGestureSession<
  E extends PointerEventLike,
  C extends PointerGestureCandidate = PointerGestureCandidate,
> {
  private state: SessionPhase<E, C> | null = null;

  constructor(private readonly deps: PointerShortcutGestureSessionDeps<E, C>) {}

  hasActiveSession(): boolean {
    return this.state !== null;
  }

  ownsPointer(pointerId: number): boolean {
    return this.state?.pointerId === pointerId;
  }

  /**
   * Starts a session when at least one candidate exists. Returns false when
   * nothing is bound (the surface must let the pointer fall through) or when
   * another session is already active (a second pointer never takes over).
   */
  begin(downEvent: E, candidates: PointerGestureCandidates<C>, thresholdPx: number): boolean {
    if (this.state) return false;
    if (!candidates.click && !candidates.clickDrag) return false;
    this.state = {
      phase: 'pending',
      pointerId: downEvent.pointerId,
      downClientX: downEvent.clientX,
      downClientY: downEvent.clientY,
      downEvent,
      candidates,
      thresholdPx,
    };
    return true;
  }

  /** Returns true while this event belongs to the owned pointer sequence. */
  move(event: E): boolean {
    const state = this.state;
    if (!state || event.pointerId !== state.pointerId) return false;
    if (state.phase === 'adapter') {
      this.runAdapter(state, 'move', () => state.adapter.move(event));
      return true;
    }
    if (state.phase === 'dead') return true;

    const distance = Math.hypot(
      event.clientX - state.downClientX,
      event.clientY - state.downClientY
    );
    if (distance <= state.thresholdPx) return true;

    const clickDrag = state.candidates.clickDrag;
    if (!clickDrag) {
      // Only a Click was bound: crossing the threshold voids the gesture.
      this.state = { phase: 'dead', pointerId: state.pointerId };
      return true;
    }

    const adapter = this.deps.resolveAdapter(clickDrag.commandId);
    if (!adapter) {
      try {
        this.deps.executeCommand(clickDrag, event);
      } catch (error) {
        this.state = null;
        throw augmentAdapterError(error, clickDrag.commandId, 'activate');
      }
      this.state = { phase: 'dead', pointerId: state.pointerId };
      return true;
    }

    let began: boolean;
    try {
      began = adapter.begin(state.downEvent, event);
    } catch (error) {
      this.state = null;
      throw augmentAdapterError(error, clickDrag.commandId, 'begin');
    }
    this.state = began
      ? { phase: 'adapter', pointerId: state.pointerId, commandId: clickDrag.commandId, adapter }
      : { phase: 'dead', pointerId: state.pointerId };
    return true;
  }

  /**
   * Ends the owned sequence: executes the Click when the gesture never left
   * the threshold, otherwise drives the adapter end. Returns true when the
   * event belonged to this session.
   */
  end(event: E): boolean {
    const state = this.state;
    if (!state || event.pointerId !== state.pointerId) return false;
    this.state = null;
    if (state.phase === 'adapter') {
      this.runAdapter(state, 'end', () => state.adapter.end(event));
      return true;
    }
    if (state.phase === 'pending' && state.candidates.click) {
      this.deps.executeCommand(state.candidates.click, event);
    }
    return true;
  }

  /** Cancels the sequence for a specific pointer (pointercancel / lost capture). */
  cancel(pointerId: number, reason: PointerGestureCancelReason): boolean {
    const state = this.state;
    if (!state || state.pointerId !== pointerId) return false;
    this.state = null;
    if (state.phase === 'adapter') {
      this.runAdapter(state, 'cancel', () => state.adapter.cancel(reason));
    }
    return true;
  }

  /** Cancels whatever sequence is active (window blur / surface teardown). */
  cancelActive(reason: PointerGestureCancelReason): boolean {
    const state = this.state;
    if (!state) return false;
    return this.cancel(state.pointerId, reason);
  }

  private runAdapter(
    state: Extract<SessionPhase<E, C>, { phase: 'adapter' }>,
    phase: 'move' | 'end' | 'cancel',
    invoke: () => void
  ): void {
    try {
      invoke();
    } catch (error) {
      // Ownership is already released by the caller (state was taken out
      // before invoking end/cancel); for move the session is dropped here.
      if (phase === 'move') this.state = null;
      throw augmentAdapterError(error, state.commandId, phase);
    }
  }
}
