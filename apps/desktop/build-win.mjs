import { execFileSync } from 'node:child_process';
import { copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
if (process.platform !== 'win32' || process.arch !== 'x64')
  throw Error('Win64 MSVC build host required');
const cwd = fileURLToPath(new URL('native/', import.meta.url));
execFileSync(
  'cargo',
  [
    'build',
    '--target-dir',
    'target',
    '--locked',
    '--release',
    '--target',
    'x86_64-pc-windows-msvc',
  ],
  {
    cwd,
    stdio: 'inherit',
  }
);
copyFileSync(
  cwd + 'target/x86_64-pc-windows-msvc/release/sutu_desktop_input.dll',
  cwd + 'target/monitor.node'
);
