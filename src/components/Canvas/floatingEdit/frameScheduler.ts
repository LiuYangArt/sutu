import type { FloatingEditMode } from './types';

export interface FloatingEditFrame {
  readonly sessionId: string;
  readonly generation: number;
  readonly mode: FloatingEditMode;
}

type FrameRequest = {
  frame: FloatingEditFrame;
  callback: (frame: FloatingEditFrame) => void;
};

export interface AnimationFrameHost {
  request(callback: FrameRequestCallback): number;
  cancel(id: number): void;
}

function createBrowserAnimationFrameHost(): AnimationFrameHost {
  return {
    request: (callback) => window.requestAnimationFrame(callback),
    cancel: (id) => window.cancelAnimationFrame(id),
  };
}

export class FloatingEditFrameScheduler {
  private generation = 0;
  private rafId: number | null = null;
  private pending: FrameRequest | null = null;

  constructor(private readonly host: AnimationFrameHost = createBrowserAnimationFrameHost()) {}

  request(
    sessionId: string,
    mode: FloatingEditMode,
    callback: (frame: FloatingEditFrame) => void
  ): FloatingEditFrame {
    const frame = { sessionId, generation: ++this.generation, mode } as const;
    this.pending = { frame, callback };
    if (this.rafId !== null) this.host.cancel(this.rafId);
    this.rafId = this.host.request(() => {
      this.rafId = null;
      const pending = this.pending;
      this.pending = null;
      if (!pending || pending.frame.generation !== this.generation) return;
      pending.callback(pending.frame);
    });
    return frame;
  }

  invalidate(): number {
    this.generation += 1;
    this.pending = null;
    if (this.rafId !== null) {
      this.host.cancel(this.rafId);
      this.rafId = null;
    }
    return this.generation;
  }

  isCurrent(frame: FloatingEditFrame): boolean {
    return frame.generation === this.generation;
  }

  currentGeneration(): number {
    return this.generation;
  }
}

export const floatingEditFrameScheduler = new FloatingEditFrameScheduler();
