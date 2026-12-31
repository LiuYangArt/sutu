import { it, expect, vi } from 'vitest';
import { registerCanvasHistory, runCanvasHistory } from './canvasHistory';

it('does not let stale cleanup detach the next document', () => {
  const first = { undo: vi.fn(), redo: vi.fn() };
  const second = { undo: vi.fn(), redo: vi.fn() };
  const stale = registerCanvasHistory(first);
  const dispose = registerCanvasHistory(second);
  stale();
  runCanvasHistory('undo');
  runCanvasHistory('redo');
  dispose();
  runCanvasHistory('undo');
  expect(first.undo).not.toHaveBeenCalled();
  expect(second.undo).toHaveBeenCalledTimes(1);
  expect(second.redo).toHaveBeenCalledTimes(1);
});
