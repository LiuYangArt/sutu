import { beforeEach, describe, expect, it } from 'vitest';
import {
  hasPendingCapture,
  resetReturnRuntimeForTests,
  runCaptureExclusive,
  waitForPendingCapture,
} from '@/artboard/returnRuntime';

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (e: Error) => void } {
  let resolve: () => void = () => undefined;
  let reject: (e: Error) => void = () => undefined;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('returnRuntime capture tracking', () => {
  beforeEach(() => resetReturnRuntimeForTests());

  it('runs captures one after another', async () => {
    const order: string[] = [];
    const first = deferred();
    const a = runCaptureExclusive(async () => {
      order.push('a:start');
      await first.promise;
      order.push('a:end');
    });
    const b = runCaptureExclusive(async () => {
      order.push('b:start');
    });
    await Promise.resolve();
    expect(order).toEqual(['a:start']);
    first.resolve();
    await Promise.all([a, b]);
    expect(order).toEqual(['a:start', 'a:end', 'b:start']);
  });

  it('lets waiters through once the last capture settles, failed or not', async () => {
    const gate = deferred();
    const failing = runCaptureExclusive(async () => {
      await gate.promise;
      throw new Error('readback failed');
    });
    expect(hasPendingCapture()).toBe(true);
    let waited = false;
    const waiter = waitForPendingCapture().then(() => {
      waited = true;
    });
    await Promise.resolve();
    expect(waited).toBe(false);

    gate.resolve();
    await expect(failing).rejects.toThrow('readback failed');
    await waiter;
    expect(waited).toBe(true);
    expect(hasPendingCapture()).toBe(false);
  });
});
