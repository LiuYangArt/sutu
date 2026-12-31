import { capturePlugin } from './capture-plugin.mjs';
import { createServer } from 'vite';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
if (!['win32', 'darwin'].includes(process.platform)) throw Error('Unsupported host');
const root = process.cwd();
const output = path.resolve('artifacts/v2/tauri');
mkdirSync(output, { recursive: true });
const profile = mkdtempSync(output + '/session-');
const endpoint = '/v2-report-' + randomUUID();
const firstTile = process.argv.includes('--first-tile');
const workload = firstTile || process.argv.includes('--workload');
const manual = process.argv.includes('--manual');
const api = process.argv.includes('--api');
const recovery = process.argv.includes('--recovery');
if ([manual, workload, recovery, api].filter(Boolean).length > 1) throw Error('Incompatible modes');
let report;
const server = await createServer({
  root,
  cacheDir: output + '/vite',
  server: { host: '127.0.0.1', port: 0, hmr: false },
  plugins: [
    ...(manual || workload ? [capturePlugin(profile, 'tauri', workload, firstTile)] : []),
    {
      name: 'isolated-input-probe',
      transformIndexHtml() {
        return [
          {
            tag: 'script',
            attrs: { type: 'module' },
            children: `import {probe} from '/scripts/v2/host-probe.mjs';
 probe('tauri')${api ? ".then(async host=>(await import('/scripts/v2/api-exercise.mjs')).exercise(host))" : recovery ? ".then(async host=>(await import('/scripts/v2/recovery-exercise.mjs')).exercise(host))" : workload ? `.then(async host=>(await import('/scripts/v2/tauri-exercise.mjs')).exercise(host,${firstTile},${firstTile && process.argv.includes('--step')}))` : ''}.then(result=>fetch('${endpoint}',{method:'POST',body:JSON.stringify(result)}));`,
          },
        ];
      },
      configureServer(vite) {
        vite.middlewares.use(endpoint, (req, res) => {
          if (
            req.method !== 'POST' ||
            req.headers.origin !== 'http://127.0.0.1:' + vite.httpServer.address().port
          ) {
            res.writeHead(403).end();
            return;
          }
          let data = '';
          req.on('data', (chunk) => {
            if (data.length < 16384) data += chunk;
          });
          req.on('end', () => {
            try {
              report = JSON.parse(data);
            } catch {
              res.writeHead(400).end();
              return;
            }
            writeFileSync(profile + '/report.json', data);
            console.log(profile, report);
            res.end('ok');
            if (!manual) child?.kill();
          });
        });
      },
    },
  ],
});
let child;
try {
  await server.listen();
  await server.transformRequest('/src/main.tsx');
  await server.waitForRequestsIdle();
  const devUrl = 'http://127.0.0.1:' + server.httpServer.address().port;
  const config = { identifier: 'com.sutu.phase0.' + randomUUID(), build: { devUrl } };
  execFileSync(
    'cargo',
    [
      'build',
      '--locked',
      '--target-dir',
      output + '/target',
      '--manifest-path',
      'src-tauri/Cargo.toml',
      '--bin',
      'sutu',
      '--no-default-features',
      '--features',
      'desktop-crate,parallel-import,phase0-probe',
    ],
    { stdio: 'inherit', env: { ...process.env, TAURI_CONFIG: JSON.stringify(config) } }
  );
  child = spawn(output + '/target/debug/sutu' + (process.platform === 'win32' ? '.exe' : ''), [], {
    stdio: 'inherit',
    env: {
      ...process.env,
      HOME: profile,
      CFFIXED_USER_HOME: profile,
      SUTU_TEST_DATA_DIR: profile,
      SUTU_WORKSPACE_DB_PATH: profile + '/workspace.sqlite',
      WEBVIEW2_USER_DATA_FOLDER: profile + '/webview2',
      SUTU_OPEN_DEVTOOLS: '0',
    },
  });
  const timeout = manual ? null : setTimeout(() => child.kill(), workload ? 300000 : 45000);
  if (process.argv.includes('--manual'))
    console.log(
      'Isolated host PID',
      child.pid,
      'profile',
      profile,
      '(verify actual compositor PID before recording)'
    );
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill());
  await new Promise((resolve, reject) => {
    child.on('exit', resolve);
    child.on('error', reject);
  });
  clearTimeout(timeout);
  if (!report?.ok) throw Error('Missing or failed host probe');
} finally {
  await server.close();
}
