import assert from 'node:assert/strict';
import { startFixture } from './patch-process.mjs';
for (const kind of ['clear', 'resize', 'cpu', 'default']) {
  let host = await startFixture(true, true);
  try {
    const base = await host.call('verify', { full: true });
    const result = await host.call('surface', { kind });
    console.log(result);
    if (kind === 'clear') {
      const durable = await host.call('verify');
      assert.deepEqual(durable.pixels[0], result.pixel);
      assert.equal(durable.checkpoint, base.checkpoint);
      host = await host.interruptAndReopen();
      const restored = await host.call('verify');
      assert.deepEqual(restored.pixels, durable.pixels);
      assert.equal(restored.depth, 1);
      const undone = await host.call('verify', { direction: 'undo', full: true });
      assert.deepEqual(undone.pixels, base.pixels);
      assert.equal(undone.depth, 0);
      const replayed = await host.call('verify', { direction: 'redo', full: true });
      assert.deepEqual(replayed.pixels, durable.pixels);
      assert.equal(replayed.depth, 1);
      console.log('CLEAR REOPEN PASS');
    }
  } finally {
    await host.close();
  }
}
