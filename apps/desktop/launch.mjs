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
const server = await createServer({
  root,
  cacheDir: dir + '/vite',
  plugins: [
    capturePlugin(
      profile,
      'electron',
      process.argv.includes('--smoke') || process.argv.includes('--workload')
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
      SUTU_POC_WORKLOAD: process.argv.includes('--workload') ? '1' : '0',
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
