import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { transport } from '../../apps/desktop/transport.cjs';

it('bounds in-flight packets, ignores duplicate ACKs and fences mapping changes', () => {
  const port = Object.assign(new EventEmitter(), {
    start: vi.fn(),
    close: vi.fn(),
    postMessage: vi.fn(),
  });
  const chunks = [1, 2, 3, 4].map((n) => Float64Array.of(n));
  const native = {
    read: () => chunks.shift() ?? new Float64Array(),
    reset: () => {
      chunks.length = 0;
      return 0;
    },
  };
  const link = transport(native, port, 9);
  const ack = (data) => port.emit('message', { data });
  link.pump();
  expect(port.postMessage).not.toHaveBeenCalled();
  ack('ready');
  link.pump();
  expect(port.postMessage).toHaveBeenCalledTimes(2);
  ack(1);
  ack(1);
  ack(42);
  expect(port.postMessage).toHaveBeenCalledTimes(3);
  link.invalidate('move');
  expect(port.postMessage).toHaveBeenCalledTimes(3);
  ack(2);
  expect(port.postMessage).toHaveBeenLastCalledWith({
    windowId: 9,
    generation: 2,
    id: 4,
    batch: null,
    reason: 'move',
  });
  chunks.push(Float64Array.of(5));
  ack(3);
  expect(port.postMessage).toHaveBeenLastCalledWith({
    windowId: 9,
    generation: 2,
    id: 5,
    batch: Float64Array.of(5),
  });
  link.close();
  ack(4);
  expect(port.close).toHaveBeenCalledOnce();
});
