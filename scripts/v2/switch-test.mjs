import assert from 'node:assert/strict';
import { startFixture } from './patch-process.mjs';
let host = await startFixture(true, true);
try {
  await host.call('verify', { full: true });
  const saved = await host.call('draftRestart');
  host = await host.interruptAndReopen();
  const size = await host.call('draftRestart', { saved });
  assert.equal(size, saved.bytes.length);
  console.log('DRAFT REOPEN PASS', size);
  const result = await host.call('switch');
  console.log(result);
  assert.deepEqual(result, {
    drafts: { limit: true, saved: 4, red: [17, 51], cancel: true, alpha: true },
    sessions: 3,
    checked: 1048576,
    restored: true,
    colors: [20, 204],
  });
  console.log('TWO ORA SWITCH AND STALE SAVE PASS');
} finally {
  await host.close();
}
