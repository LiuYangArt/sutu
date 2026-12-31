import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const pnpm = process.env.npm_execpath;
if (!pnpm) throw new Error('Run via pnpm v2:abr');
const run = (...args) => execFileSync(process.execPath, [pnpm, ...args], { stdio: 'inherit' });
if (!existsSync('dist/index.html')) run('build:dev');
if (!existsSync('dist/index.html')) throw new Error('Missing dist/index.html');
delete process.env.SKIP_DESKTOP_WEB_PARITY;
process.env.FORCE_DESKTOP_WEB_PARITY = '1';
run(
  'exec',
  'vitest',
  'run',
  '--config',
  'vitest.node.config.ts',
  '--project',
  'unit-node',
  '--maxWorkers=1',
  '--minWorkers=1',
  '--testTimeout=900000',
  'src/stores/__tests__/abrDesktopWebParity.test.ts'
);
