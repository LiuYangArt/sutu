import assert from 'node:assert/strict';
import { startFixture } from './patch-process.mjs';
let host = await startFixture(true, true);
try {
  await host.call('verify', { full: true });
  host = await host.interruptAndReopen();
  const result = await host.call('switch');
  console.log(result);
  assert.deepEqual(result, { sessions: 3, checked: 1048576, restored: true, colors: [20, 204] });
  console.log('TWO ORA SWITCH AND STALE SAVE PASS');
} finally {
  await host.close();
}
