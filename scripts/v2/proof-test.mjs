import { startFixture } from './patch-process.mjs';
import assert from 'node:assert/strict';
const host = await startFixture(true, true);
try {
  const before = await host.call('verify', { full: true });
  const original = await host.call('composite');
  const samples = await host.call('proof');
  console.log(JSON.stringify(samples));
  assert.equal(samples.length, 15);
  const expected = [127, 220, 76, 64, 0];
  for (const [index, { output }] of samples.entries()) {
    assert.ok(output.slice(0, 3).every((c) => Math.abs(c - expected[index % 5]) <= 1));
    assert.equal(output[3], [255, 255, 255, 128, 0][index % 5]);
  }
  const current = await host.call('composite');
  assert.equal(current.png, original.png);
  const after = await host.call('verify', { full: true });
  assert.deepEqual(after.pixels, before.pixels);
  assert.equal(after.depth, before.depth);
  console.log('PROOF PASS', JSON.stringify({ before, after }));
} finally {
  await host.close();
}
