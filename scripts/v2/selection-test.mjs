import { startFixture } from './patch-process.mjs';
import assert from 'node:assert/strict';
const host = await startFixture(true, true);
try {
  const result = await host.call('selection');
  assert.deepEqual(result, { depth: 5, bytes: 524288 });
  console.log('SELECTION HISTORY PASS', result);
} finally {
  await host.close();
}
