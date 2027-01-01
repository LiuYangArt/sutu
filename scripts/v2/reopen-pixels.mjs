// This is an intentional interruption in a separate fixture, never the portable exit test.
import assert from 'node:assert/strict';
import { startFixture } from './patch-process.mjs';
let host = await startFixture(true, true);
try {
  const base = await host.call('verify', { full: true });
  const checkpoints = await host.call('overflow');
  console.log({ checkpoints });
  assert.deepEqual(checkpoints.slice(0, 8), Array(8).fill(base.checkpoint));
  assert.notEqual(checkpoints[8], base.checkpoint);
  const profile = host.profile;
  const before = await host.call('verify', { overflow: true });
  assert.equal(before.comparedBytes, 256 * 256 * 4);
  host = await host.interruptAndReopen();
  assert.equal(host.profile, profile);
  const reopened = await host.call('verify', { overflow: true });
  assert.equal(reopened.comparedBytes, before.comparedBytes);
  assert.deepEqual(reopened.pixels, before.pixels);
  assert.equal(reopened.checkpoint, checkpoints[8]);
  assert.deepEqual(
    reopened.pixels,
    Array.from({ length: 9 }, (_, i) => [128 + i, 17, 18, 255])
  );
  console.log('BUDGET RESTART PASS', reopened);
} finally {
  await host.close();
}
