import { it, expect } from 'vitest';
import {
  documentWriteState,
  inputBlocked,
  observeInteraction,
  prepareWrite,
  documentTarget,
  documentReadBlocked,
} from './transactions';
import { notePaintStrokeActive } from '@/stores/canvasContentActivity';
it.each(['transform', 'curves', 'move', 'selection', 'stroke-end'] as const)(
  'rechecks %s during prepare and publish',
  (mode) => {
    const target = {
      ...documentTarget(),
      selectionGeneration: 1,
      expectedSelectionRevision: null,
      layerId: 'a',
    };
    let active = false;
    const release = observeInteraction(mode, () => active);
    const old = prepareWrite(target, () => true);
    try {
      active = true;
      expect(old?.commit(() => true)).toBe(false);
      old?.abort();
      expect(documentWriteState()).toBe(mode === 'stroke-end' ? 'stroke' : mode);
      expect(inputBlocked()).toBe(true);
      expect(documentReadBlocked()).toBe(true);
      expect(prepareWrite(target, () => true)).toBeNull();
      expect(inputBlocked(mode)).toBe(false);
      const owned = prepareWrite(target, () => true, mode);
      expect(owned).toBeTruthy();
      owned?.abort();
      notePaintStrokeActive(true);
      if (mode !== 'stroke-end') expect(inputBlocked(mode)).toBe(true);
    } finally {
      old?.abort();
      notePaintStrokeActive(false);
      release();
    }
    expect(inputBlocked()).toBe(false);
  }
);
