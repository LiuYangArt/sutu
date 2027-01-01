import { startFixture } from './patch-process.mjs';
const host = await startFixture(true, true);
try {
  await host.call('verify', { full: true });
  console.log('BATCH AND REBUILD PASS', await host.call('rebuild'));
} finally {
  await host.close();
}
