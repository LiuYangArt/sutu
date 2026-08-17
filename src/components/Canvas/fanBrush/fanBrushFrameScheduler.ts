export interface FanBrushFrameScheduler<T> {
  schedule(value: T): void;
  flush(): boolean;
  reset(): void;
  setRender(render: (value: T) => void): void;
}

export function createFanBrushFrameScheduler<T>(
  render: (value: T) => void
): FanBrushFrameScheduler<T> {
  let pending: T | null = null;
  let renderPending = render;
  return {
    schedule(value) {
      pending = value;
    },
    flush() {
      if (pending === null) return false;
      const value = pending;
      pending = null;
      renderPending(value);
      return true;
    },
    reset() {
      pending = null;
    },
    setRender(nextRender: (value: T) => void) {
      renderPending = nextRender;
    },
  };
}
