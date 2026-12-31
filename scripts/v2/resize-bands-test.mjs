import assert from 'node:assert/strict';
import { startFixture } from './patch-process.mjs';
const host = await startFixture(true, true);
try {
  const result = await host.call('resizeBands');
  assert.deepEqual(result, { strips: 9, checked: (1025 ** 2 + 513 ** 2) * 4 });
  console.log('RESIZE HISTORY PASS', result);
} finally {
  await host.close();
}
