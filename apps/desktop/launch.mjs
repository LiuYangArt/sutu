import { capturePlugin } from '../../scripts/v2/capture-plugin.mjs';
import { createServer } from 'vite';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import electron from 'electron';
const root = fileURLToPath(new URL('../../', import.meta.url));
const dir = root + 'artifacts/v2/electron/';
mkdirSync(dir, { recursive: true });
const profile = mkdtempSync(dir + 'session-');
const firstTile = process.argv.includes('--first-tile');
const server = await createServer({
  root,
  cacheDir: dir + '/vite',
  plugins: [
    capturePlugin(
      profile,
      'electron',
      firstTile || process.argv.includes('--smoke') || process.argv.includes('--workload'),
      firstTile
    ),
  ],
  server: { host: '127.0.0.1', port: 0, hmr: false },
});
try {
  await server.listen();
  await server.transformRequest('/src/main.tsx');
  await server.waitForRequestsIdle();
  const child = spawn(electron, [root + 'apps/desktop'], {
    stdio: 'inherit',
    env: {
      ...process.env,
      SUTU_POC_URL: 'http://127.0.0.1:' + server.httpServer.address().port + '/app',
      SUTU_POC_PROFILE: profile,
      SUTU_TILE_STEP: firstTile && process.argv.includes('--step') ? '1' : '0',
      SUTU_TILE_BURST: firstTile && process.argv.includes('--burst') ? '1' : '0',
      SUTU_FIRST_TILE: firstTile ? '1' : '0',
      SUTU_POC_WORKLOAD: firstTile || process.argv.includes('--workload') ? '1' : '0',
      SUTU_POC_SMOKE: process.argv.includes('--smoke') ? '1' : '0',
    },
  });
  if (process.argv.includes('--manual'))
    console.log(
      'Isolated host PID',
      child.pid,
      'profile',
      profile,
      '(verify actual compositor PID before recording)'
    );
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill());
  process.exitCode = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => resolve(code ?? 1));
  });
} finally {
  await server.close();
}
