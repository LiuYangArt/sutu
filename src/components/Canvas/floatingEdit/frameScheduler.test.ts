import { describe, expect, it, vi } from 'vitest';
import { FloatingEditFrameScheduler, type AnimationFrameHost } from './frameScheduler';

function createHost() {
  const callbacks = new Map<number, FrameRequestCallback>();
  let nextId = 1;
  const host: AnimationFrameHost = {
    request: vi.fn((callback) => {
      const id = nextId++;
      callbacks.set(id, callback);
      return id;
    }),
    cancel: vi.fn((id) => callbacks.delete(id)),
  };
  return {
    host,
    flush(id: number) {
      callbacks.get(id)?.(0);
      callbacks.delete(id);
    },
    peek(id: number) {
      return callbacks.get(id);
    },
  };
}

describe('FloatingEditFrameScheduler', () => {
  it('makes the latest mode generation the only presentation owner', () => {
    const controlled = createHost();
    const scheduler = new FloatingEditFrameScheduler(controlled.host);
    const presented: string[] = [];

    const move = scheduler.request('session-1', 'move', () => presented.push('move'));
    const transform = scheduler.request('session-1', 'transform', () =>
      presented.push('transform')
    );

    controlled.flush(1);
    controlled.flush(2);

    expect(presented).toEqual(['transform']);
    expect(scheduler.isCurrent(move)).toBe(false);
    expect(scheduler.isCurrent(transform)).toBe(true);
  });

  it('rejects an old callback even when the host cannot cancel it', () => {
    const controlled = createHost();
    const scheduler = new FloatingEditFrameScheduler(controlled.host);
    const presented: string[] = [];

    scheduler.request('session-1', 'move', () => presented.push('move'));
    const staleMoveCallback = controlled.peek(1);
    scheduler.request('session-1', 'transform', () => presented.push('transform'));

    staleMoveCallback?.(0);
    controlled.flush(2);

    expect(presented).toEqual(['transform']);
  });

  it('rejects a queued presentation after session close', () => {
    const controlled = createHost();
    const scheduler = new FloatingEditFrameScheduler(controlled.host);
    const presented = vi.fn();

    scheduler.request('session-1', 'move', presented);
    scheduler.invalidate();
    controlled.flush(1);

    expect(presented).not.toHaveBeenCalled();
  });
});
