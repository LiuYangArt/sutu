import { build } from 'vite';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { copyFileSync, readFileSync, renameSync } from 'node:fs';
const restart = process.argv.includes('--restart');
const root = path.resolve('artifacts/v2/tauri');
const output = restart ? 'restart-host' : 'patch-host';
const outDir = path.join(root, 'patch-dist');
await build({
  logLevel: 'error',
  define: { 'import.meta.env.SUTU_RESTART_ONLY': JSON.stringify(restart) },
  build: { outDir, emptyOutDir: true },
  plugins: [
    {
      name: 'isolated-patch',
      transformIndexHtml: {
        order: 'pre',
        handler: (html) =>
          html.replace(
            '</body>',
            '<script type="module" src="/scripts/v2/patch-host.mjs"></script></body>'
          ),
      },
    },
  ],
});
const config = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8'));
const windows = [
  {
    ...config.app.windows[0],
    title: 'Sutu isolated test fixture',
    visible: process.platform === 'win32' && process.env.RUNNER_ENVIRONMENT === 'github-hosted',
    ...(process.platform === 'darwin' ? { backgroundThrottling: 'disabled' } : {}),
  },
];
// A Windows drive prefix is parsed as a URL by Tauri's untagged frontendDist.
// A relative path selects the embedded assets variant on both platforms.
const frontendDist = path.relative('src-tauri', outDir).split(path.sep).join('/');
if (frontendDist !== '../artifacts/v2/tauri/patch-dist') throw Error('Unexpected fixture path');
const override = {
  identifier: 'com.sutu.phase0.patch.' + randomUUID(),
  build: { frontendDist },
  app: { windows },
};
execFileSync(
  'cargo',
  [
    'build',
    '--locked',
    '--manifest-path',
    'src-tauri/Cargo.toml',
    '--bin',
    'sutu',
    '--features',
    'phase0-probe',
    '--target-dir',
    root + '/target',
  ],
  { stdio: 'inherit', env: { ...process.env, TAURI_CONFIG: JSON.stringify(override) } }
);
const ext = process.platform === 'win32' ? '.exe' : '';
// Replace the executable inode atomically to avoid stale macOS code-signature caches.
const temporary = root + '/patch-' + randomUUID() + ext;
copyFileSync(root + '/target/debug/sutu' + ext, temporary);
renameSync(temporary, path.join(root, output + ext));
