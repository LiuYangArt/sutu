/**
 * Tracks GPU captures. Only one capture runs at a time; anything that needs the captured
 * content (entering a canvas, explicit save, app exit, board loads) waits for it with
 * {@link waitForPendingCapture}.
 */
let pendingCapture: Promise<void> | null = null;

/** Run `task` after any capture in flight and track it as the pending capture. */
export function runCaptureExclusive<T>(task: () => Promise<T>): Promise<T> {
  const previous = pendingCapture;
  const run = (async () => {
    if (previous) await previous;
    return await task();
  })();
  const tracked: Promise<void> = run.then(
    () => undefined,
    () => undefined
  );
  pendingCapture = tracked;
  void tracked.then(() => {
    if (pendingCapture === tracked) pendingCapture = null;
  });
  return run;
}

/** Resolve once no capture is in flight (failed captures included). */
export async function waitForPendingCapture(): Promise<void> {
  while (pendingCapture) {
    await pendingCapture;
  }
}

export function hasPendingCapture(): boolean {
  return pendingCapture !== null;
}

export function resetReturnRuntimeForTests(): void {
  pendingCapture = null;
}
