import { describe, expect, it, vi } from 'vitest';
import { createFanBrushFrameScheduler } from './fanBrushFrameScheduler';

describe('fan brush frame scheduler', () => {
  it('renders only the latest state accumulated in a frame', () => {
    const render = vi.fn();
    const scheduler = createFanBrushFrameScheduler(render);
    scheduler.schedule([1]);
    scheduler.schedule([1, 2]);
    scheduler.schedule([1, 2, 3]);
    expect(scheduler.flush()).toBe(true);
    expect(render).toHaveBeenCalledOnce();
    expect(render).toHaveBeenCalledWith([1, 2, 3]);
  });

  it('does not redraw without new input and can discard pending state', () => {
    const render = vi.fn();
    const scheduler = createFanBrushFrameScheduler(render);
    expect(scheduler.flush()).toBe(false);
    scheduler.schedule([1]);
    scheduler.reset();
    expect(scheduler.flush()).toBe(false);
    expect(render).not.toHaveBeenCalled();
  });
});
