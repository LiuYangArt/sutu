import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MutableRefObject } from 'react';
import { useUiInteractionStore } from '@/stores/uiInteraction';
import { bindNonCanvasPointerLock } from './nonCanvasPointerLock';

function ref<T>(value: T): MutableRefObject<T> {
  return { current: value };
}

function dispatchPointerEvent(
  target: EventTarget,
  type: string,
  pointerId: number,
  options: { buttons?: number } = {}
): void {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'pointerId', { value: pointerId });
  Object.defineProperty(event, 'buttons', { value: options.buttons ?? 0 });
  target.dispatchEvent(event);
}

interface Harness {
  container: HTMLDivElement;
  outside: HTMLDivElement;
  pointerIds: Set<number>;
  markDomPointerActivity: ReturnType<typeof vi.fn>;
  discardBufferedNativePoints: ReturnType<typeof vi.fn>;
  dispose: () => void;
}

const disposers: Array<() => void> = [];

function createHarness(): Harness {
  const container = document.createElement('div');
  const outside = document.createElement('div');
  document.body.append(container, outside);

  const pointerIds = new Set<number>();
  const markDomPointerActivity = vi.fn();
  const discardBufferedNativePoints = vi.fn();
  const dispose = bindNonCanvasPointerLock({
    containerRef: ref(container),
    nonCanvasPointerIdsRef: ref(pointerIds),
    markDomPointerActivity,
    discardBufferedNativePoints,
  });
  disposers.push(dispose);

  return {
    container,
    outside,
    pointerIds,
    markDomPointerActivity,
    discardBufferedNativePoints,
    dispose,
  };
}

beforeEach(() => {
  useUiInteractionStore.getState().resetCanvasInputLock();
  document.body.replaceChildren();
});

afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) {
    dispose();
  }
  useUiInteractionStore.getState().resetCanvasInputLock();
  document.body.replaceChildren();
});

describe('bindNonCanvasPointerLock', () => {
  it('locks an outside pointerdown and releases it on pointerup', () => {
    const harness = createHarness();

    dispatchPointerEvent(harness.outside, 'pointerdown', 11);

    expect(harness.pointerIds).toEqual(new Set([11]));
    expect(useUiInteractionStore.getState()).toMatchObject({
      canvasInputLockCount: 1,
      isCanvasInputLocked: true,
    });
    expect(harness.markDomPointerActivity).toHaveBeenCalledTimes(1);
    expect(harness.discardBufferedNativePoints).toHaveBeenLastCalledWith(
      'global.pointerdown.discard'
    );

    dispatchPointerEvent(harness.outside, 'pointerup', 11);

    expect(harness.pointerIds).toEqual(new Set());
    expect(useUiInteractionStore.getState()).toMatchObject({
      canvasInputLockCount: 0,
      isCanvasInputLocked: false,
    });
    expect(harness.markDomPointerActivity).toHaveBeenCalledTimes(2);
    expect(harness.discardBufferedNativePoints).toHaveBeenLastCalledWith(
      'global.pointerend.discard'
    );

    dispatchPointerEvent(harness.outside, 'lostpointercapture', 11);
    expect(harness.markDomPointerActivity).toHaveBeenCalledTimes(2);
    expect(harness.discardBufferedNativePoints).toHaveBeenCalledTimes(2);
  });

  it('does not lock an ordinary descendant of the canvas container', () => {
    const harness = createHarness();
    const child = document.createElement('button');
    harness.container.append(child);

    dispatchPointerEvent(child, 'pointerdown', 21);

    expect(harness.pointerIds).toEqual(new Set());
    expect(useUiInteractionStore.getState()).toMatchObject({
      canvasInputLockCount: 0,
      isCanvasInputLocked: false,
    });
    dispatchPointerEvent(child, 'lostpointercapture', 21);
    expect(harness.markDomPointerActivity).not.toHaveBeenCalled();
    expect(harness.discardBufferedNativePoints).not.toHaveBeenCalled();
  });

  it('locks boundary elements and descendants before bubble propagation can be stopped', () => {
    const harness = createHarness();
    const boundary = document.createElement('div');
    boundary.dataset.canvasInputBoundary = 'true';
    const child = document.createElement('button');
    const stopPropagation = vi.fn((event: Event) => event.stopPropagation());
    child.addEventListener('pointerdown', stopPropagation);
    boundary.append(child);
    harness.container.append(boundary);

    dispatchPointerEvent(boundary, 'pointerdown', 31);
    dispatchPointerEvent(child, 'pointerdown', 32);

    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(harness.pointerIds).toEqual(new Set([31, 32]));
    expect(useUiInteractionStore.getState()).toMatchObject({
      canvasInputLockCount: 2,
      isCanvasInputLocked: true,
    });
    expect(harness.markDomPointerActivity).toHaveBeenCalledTimes(2);
    expect(harness.discardBufferedNativePoints).toHaveBeenCalledTimes(2);
    expect(harness.discardBufferedNativePoints).toHaveBeenNthCalledWith(
      1,
      'global.pointerdown.discard'
    );
    expect(harness.discardBufferedNativePoints).toHaveBeenNthCalledWith(
      2,
      'global.pointerdown.discard'
    );
  });

  it('releases only the matching pointer on pointerup, pointercancel, and lostpointercapture', () => {
    const harness = createHarness();

    dispatchPointerEvent(harness.outside, 'pointerdown', 41);
    dispatchPointerEvent(harness.outside, 'pointerdown', 42);
    dispatchPointerEvent(harness.outside, 'pointerdown', 43);
    expect(useUiInteractionStore.getState().canvasInputLockCount).toBe(3);

    dispatchPointerEvent(harness.outside, 'pointerup', 41);
    expect(harness.pointerIds).toEqual(new Set([42, 43]));
    expect(useUiInteractionStore.getState().canvasInputLockCount).toBe(2);

    dispatchPointerEvent(harness.outside, 'pointercancel', 42);
    expect(harness.pointerIds).toEqual(new Set([43]));
    expect(useUiInteractionStore.getState().canvasInputLockCount).toBe(1);

    dispatchPointerEvent(harness.outside, 'lostpointercapture', 43, { buttons: 1 });
    expect(harness.pointerIds).toEqual(new Set([43]));
    expect(useUiInteractionStore.getState().canvasInputLockCount).toBe(1);

    dispatchPointerEvent(harness.outside, 'lostpointercapture', 43);
    expect(harness.pointerIds).toEqual(new Set());
    expect(useUiInteractionStore.getState()).toMatchObject({
      canvasInputLockCount: 0,
      isCanvasInputLocked: false,
    });
    expect(harness.markDomPointerActivity).toHaveBeenCalledTimes(6);
    expect(harness.discardBufferedNativePoints).toHaveBeenCalledTimes(6);
    expect(harness.discardBufferedNativePoints).toHaveBeenLastCalledWith(
      'global.pointerend.discard'
    );
  });

  it('releases all pointer locks on blur and cleanup', () => {
    const harness = createHarness();

    dispatchPointerEvent(harness.outside, 'pointerdown', 51);
    dispatchPointerEvent(harness.outside, 'pointerdown', 52);
    window.dispatchEvent(new Event('blur'));

    expect(harness.pointerIds).toEqual(new Set());
    expect(useUiInteractionStore.getState()).toMatchObject({
      canvasInputLockCount: 0,
      isCanvasInputLocked: false,
    });
    expect(harness.markDomPointerActivity).toHaveBeenCalledTimes(3);
    expect(harness.discardBufferedNativePoints).toHaveBeenLastCalledWith('global.blur.discard');

    dispatchPointerEvent(harness.outside, 'pointerdown', 53);
    dispatchPointerEvent(harness.outside, 'pointerdown', 54);
    expect(useUiInteractionStore.getState().canvasInputLockCount).toBe(2);

    harness.dispose();

    expect(harness.pointerIds).toEqual(new Set());
    expect(useUiInteractionStore.getState()).toMatchObject({
      canvasInputLockCount: 0,
      isCanvasInputLocked: false,
    });

    dispatchPointerEvent(harness.outside, 'pointerdown', 55);
    expect(harness.pointerIds).toEqual(new Set());
    expect(useUiInteractionStore.getState().canvasInputLockCount).toBe(0);
  });
});
