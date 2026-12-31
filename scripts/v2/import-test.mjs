import assert from 'node:assert/strict';
import { startFixture } from './patch-process.mjs';
let host = await startFixture(true, true);
const check = async (args = {}) => {
  await host.call('drain');
  const result = await host.call('verify', args);
  console.log(result);
  return result;
};
try {
  const base = await check({ full: true });
  const imported = await host.call('imageStack');
  console.log(imported);
  assert.equal(imported.bytes, 128 * 128 * 4);
  const placed = await check();
  assert.equal(placed.depth, base.depth + 1);
  assert.equal(placed.layerIds.length, 2);
  assert.deepEqual(placed.pixels[0], [0, 0, 0, 0]);
  assert.deepEqual(placed.pixels[4], [236, 55, 36, 255]);
  assert.equal((await host.call('imageStack', { merge: true })).type, 'mergeLayers');
  const merged = await check();
  assert.deepEqual(merged.layerIds, [placed.activeId]);
  assert.equal(merged.depth, placed.depth + 1);
  assert.deepEqual(merged.pixels[0], base.pixels[0]);
  assert.deepEqual(merged.pixels[4], placed.pixels[4]);
  for (const [direction, expected] of [
    ['undo', placed],
    ['undo', base],
    ['redo', placed],
    ['redo', merged],
  ]) {
    const result = await check({ direction });
    assert.deepEqual(result.layerIds, expected.layerIds);
    assert.deepEqual(result.pixels, expected.pixels);
    assert.equal(result.depth, expected.depth);
  }
  host = await host.interruptAndReopen();
  const restored = await check();
  assert.deepEqual(restored.pixels, merged.pixels);
  assert.equal(restored.depth, 0);
  console.log('DROP MERGE REPLAY REOPEN PASS');
} finally {
  await host.close();
}
const bands = await startFixture(true, true);
try {
  const result = await bands.call('bands');
  console.log(result);
  assert.equal(result.checked, 1025 * 1025 * 16);
  console.log('BANDED MERGE UI REPLAY PASS');
} finally {
  await bands.close();
}
