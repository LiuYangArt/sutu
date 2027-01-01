import assert from 'node:assert/strict';
import { startFixture } from './patch-process.mjs';
const host = await startFixture(true, true);
try {
  const base = await host.call('verify', { full: true });
  const ui = await host.call('ui');
  console.log(JSON.stringify(ui));
  assert.deepEqual(ui.frames, [
    [20, 100, 200, 255, 20, 100, 200, 255, 20, 100, 200, 255],
    [20, 100, 200, 255, 138, 50, 100, 255, 255, 0, 0, 255],
  ]);
  const events = ui.events.map((row) => row.event);
  assert.equal(events.filter((e) => e === 'allow-once').length, 1);
  assert.ok(events.includes('deny') && events.includes('composite-ready'));
  const readOnly = ui.events.find((e) => e.event === 'allow-composite');
  assert.ok(readOnly.generation > 0);
  assert.ok(!ui.events.some((e) => e.jobId === readOnly.jobId && e.event === 'allow-once'));
  assert.ok(events.includes('revoke') && events.includes('committed'));
  const result = await host.call('verify');
  const undo = await host.call('verify', { direction: 'undo' });
  const redo = await host.call('verify', { direction: 'redo' });
  console.log(JSON.stringify({ base, result, undo, redo }));
  assert.deepEqual(result.pixels.slice(1, 4).flat(), ui.frames[1]);
  assert.deepEqual(undo.pixels, base.pixels);
  assert.deepEqual(redo.pixels, result.pixels);
  assert.equal(redo.checkpoint, base.checkpoint);
} finally {
  await host.close();
}
console.log('PASS');
