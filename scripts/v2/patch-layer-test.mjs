import { inflateSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { startFixture } from './patch-process.mjs';
let host = await startFixture(true, true);
try {
  const check = async (args = {}) => {
    const info = await host.call('verify', args);
    console.log(JSON.stringify(info));
    return info;
  };
  const base = await check({ full: true });
  const ui = await host.call('ui', { newLayer: true });
  const expected = [
    [0, 0, 0, 0],
    [255, 0, 0, 128],
    [255, 0, 0, 255],
  ];
  assert.deepEqual(ui.frames[1], expected.flat());
  const placed = await check();
  assert.equal(placed.depth, base.depth + 1);
  assert.deepEqual(placed.layerIds, [...base.layerIds, placed.activeId]);
  assert.deepEqual(placed.pixels.slice(1, 4), expected);
  assert.notEqual(placed.checkpoint, base.checkpoint);
  console.log('BATCH ROLLBACK PASS', await host.call('batchFault'));
  const mirror = await host.call('mirror');
  console.log('COMMITTED MIRROR', mirror);
  assert.equal(mirror.state, 'stroke');
  assert.equal(mirror.layer.boundsKnown, true);
  assert.deepEqual(mirror.layer.contentBounds, { x: 41, y: 73, width: 64, height: 32 });
  assert.deepEqual(mirror.pixels.slice(0, 4), [20, 100, 200, 255]);
  assert.deepEqual(mirror.pixels.slice(8), [255, 0, 0, 255]);
  assert.equal(mirror.pixels[7], 255);
  assert.ok(mirror.pixels[4] > 20 && mirror.pixels[4] < 255);
  const undo = await check({ direction: 'undo' });
  assert.deepEqual(undo.layerIds, base.layerIds);
  assert.equal(undo.activeId, base.activeId);
  assert.deepEqual(undo.pixels, base.pixels);
  const redo = await check({ direction: 'redo' });
  assert.deepEqual(redo.layerIds, placed.layerIds);
  assert.deepEqual(redo.pixels, placed.pixels);
  assert.equal(redo.activeId, placed.activeId);
  host = await host.interruptAndReopen();
  const reopened = await check({ layerId: placed.activeId });
  assert.deepEqual(reopened.layerIds, placed.layerIds);
  assert.deepEqual(reopened.pixels, placed.pixels);
  assert.equal(reopened.checkpoint, redo.checkpoint);
  assert.deepEqual((await check({ layerId: base.activeId })).pixels, base.pixels);
  console.log('LAYER RESTART PASS');
  const png = Buffer.from(await host.call('icc'));
  const pos = png.indexOf(Buffer.from('iCCP'));
  assert.ok(pos > 4);
  const sourceIccHex = inflateSync(
    png.subarray(png.indexOf(0, pos + 4) + 2, pos + 4 + png.readUInt32BE(pos - 4))
  ).toString('hex');
  assert.ok(sourceIccHex.length > 264);
  const saved = await host.call('roundtrip', { sourceIccHex });
  assert.deepEqual(saved, { layers: 2, bytes: 524288 });
  console.log('ORA PASS', saved);
} finally {
  await host.close();
}

host = await startFixture(true, true);
try {
  const base = await host.call('verify', { full: true });
  const checkpoints = await host.call('overflow');
  console.log({ checkpoints });
  assert.deepEqual(checkpoints.slice(0, 8), Array(8).fill(base.checkpoint));
  assert.notEqual(checkpoints[8], base.checkpoint);
  host = await host.interruptAndReopen();
  const reopened = await host.call('verify', { overflow: true });
  assert.equal(reopened.checkpoint, checkpoints[8]);
  assert.deepEqual(
    reopened.pixels,
    Array.from({ length: 9 }, (_, i) => [128 + i, 17, 18, 255])
  );
  console.log('BUDGET RESTART PASS', reopened);
} finally {
  await host.close();
}
