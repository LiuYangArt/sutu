import assert from 'node:assert/strict';
import { startFixture } from './patch-process.mjs';
let host = await startFixture(true, true);
try {
  const base = await host.call('verify', { full: true });
  const trace = await host.call('stack');
  console.log(JSON.stringify(trace));
  const [a, b, c] = trace[1].ids;
  assert.equal(a, base.activeId);
  assert.equal(new Set([a, b, c]).size, 3);
  const states = [
    [a, b],
    [a, b, c],
    [a, c, b],
    [a, b],
  ];
  assert.deepEqual(
    trace.map((t) => t.ids),
    [...states, states[2], states[1], states[0], [a], ...states]
  );
  const final = await host.call('verify', { layerId: b });
  assert.deepEqual(final.pixels, base.pixels);
  host = await host.interruptAndReopen();
  const restored = await host.call('verify', { layerId: b });
  assert.deepEqual(restored.layerIds, [a, b]);
  assert.deepEqual(restored.pixels, base.pixels);
  assert.equal(restored.depth, 0);
  console.log('STACK RESTART PASS', restored);
} finally {
  await host.close();
}
