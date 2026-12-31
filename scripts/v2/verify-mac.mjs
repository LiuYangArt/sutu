import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, writeFileSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';

if (process.platform !== 'darwin') throw Error('macOS host required');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trimEnd();
const head = git('rev-parse', 'HEAD');
const root = path.resolve('artifacts/v2/macos', head.slice(0, 8));
mkdirSync(root, { recursive: true });
const dir = mkdtempSync(root + '/verify-');
console.log(dir);
function revision() {
  const names = git('ls-files', '-z', '--modified', '--others', '--exclude-standard')
    .split('\0')
    .filter(Boolean)
    .sort();
  const hash = createHash('sha256');
  hash.update(execFileSync('git', ['diff', '--binary', 'HEAD'], { maxBuffer: 64 * 1024 * 1024 }));
  for (const file of names) {
    hash.update(file);
    try {
      hash.update(readFileSync(file));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return {
    head: git('rev-parse', 'HEAD'),
    branch: git('branch', '--show-current'),
    status: git('status', '--short', '-uall'),
    changes: hash.digest('hex'),
  };
}
const report = {
  before: revision(),
  os: os.release(),
  architecture: os.arch(),
  node: process.version,
  hardwarePen: 'unmeasured',
  present: 'unmeasured',
  results: [],
};
const save = () => writeFileSync(dir + '/run.json', JSON.stringify(report, null, 2));
save();
const cargo = (action, manifest, extra = '') =>
  'cargo ' + action + ' --locked --manifest-path ' + manifest + '/Cargo.toml ' + extra;
const commands = [
  'pnpm --version',
  'cargo --version',
  'pnpm verify:v2',
  cargo('check', 'src-tauri', '--lib'),
  cargo('test', 'src-tauri', '--lib input::'),
  ...['crates/sutu-input', 'apps/desktop/native'].flatMap((dir) => [
    cargo('test', dir),
    cargo('clippy', dir, '--all-targets -- -D warnings'),
  ]),
  'cargo check --locked --workspace --all-targets',
  'cargo clippy --locked -p sutu-core-formats --all-targets --features parallel-import -- -D warnings',
  'pnpm v2:formats',
  'pnpm v2:abr',
  'pnpm test:e2e:nightly',
  'pnpm v2:tauri',
  'sh apps/desktop/build-mac.sh',
  'pnpm v2:electron --smoke',
  'pnpm verify:strict',
  'git diff --check',
];
for (const [i, command] of commands.entries()) {
  const [program, ...args] = command.trim().split(' ');
  const log =
    String(i + 1).padStart(2, '0') + '-' + args[0].replaceAll(/[^a-z0-9-]/gi, '-') + '.log';
  const fd = openSync(dir + '/' + log, 'wx');
  console.log(command);
  const started = new Date().toISOString();
  const run = spawnSync(program, args, { stdio: ['ignore', fd, fd] });
  closeSync(fd);
  report.results.push({
    command,
    log,
    started,
    exit: run.status,
    signal: run.signal,
    error: run.error?.message,
  });
  save();
  if (run.status !== 0) {
    process.exitCode = 1;
    console.error('Failed:', log);
    break;
  }
}
report.after = revision();
if (JSON.stringify(report.before) !== JSON.stringify(report.after)) {
  console.error('Working tree changed during validation');
  process.exitCode = 1;
}
save();
